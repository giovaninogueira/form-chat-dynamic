import type { Faq } from '../knowledge/faq';
import type { Interpretation } from '../llm/schemas';
import type { LLMProvider } from '../llm/types';
import type { LoadedSchema } from '../schema/loader';
import type { SchemaNode } from '../schema/types';
import { applyOps, previewOps, snapshot, undo } from '../state/apply';
import { collectPending, reconcile } from '../state/evaluate';
import { formatPath, getAt, parsePath, startsWithPath, toInternal, toReadable } from '../state/paths';
import { createSession } from '../state/session';
import type { SessionStore } from '../state/store';
import { canSubmit } from '../state/submit';
import { describePath, formatValue, itemTrail, renderTemplate } from '../state/tree';
import type { Frame, Op, SessionState } from '../state/types';
import { norm } from '../validators/types';
import { buildRequest, itemIndex, readableFrame } from './context';
import { interpretWithRetry } from './interpret';
import { nextAsk, pruneStack, type Ask } from './nav';
import { acceptRendered, draftQuestion, summarize, YES_NO, type BotReply, type QuickReply, type ReplyKind } from './reply';

export interface OrchestratorDeps {
  schemas: Map<string, LoadedSchema>;
  provider: LLMProvider;
  store: SessionStore;
  faq: Faq;
  tone?: string;
  log?: (entry: Record<string, unknown>) => void;
}

interface Turn {
  schema: LoadedSchema;
  state: SessionState;
  notes: string[];
  errors: string[];
  actions: string[];
  kind?: ReplyKind;
  options?: QuickReply[];
  /** When set, replaces the next question (confirmation, clarification, submission...). */
  final?: string;
  intent?: string;
  ops?: Op[];
  askBefore: Ask;
  userText?: string;
}

const MUTATING = new Set(['answer', 'edit', 'remove', 'restart', 'restart_section', 'undo', 'skip', 'goto']);
const UNKNOWN = 'Não tenho essa informação com segurança. Se quiser, posso te encaminhar para um atendente humano.';

export class NotFoundError extends Error {}

export class Orchestrator {
  constructor(private deps: OrchestratorDeps) {}

  private schemaOf(id: string): LoadedSchema {
    const s = this.deps.schemas.get(id);
    if (!s) throw new NotFoundError(`schema desconhecido: ${id}`);
    return s;
  }

  async start(schemaId: string, sessionId?: string): Promise<BotReply> {
    const schema = this.schemaOf(schemaId);
    const state = createSession(schema, sessionId);
    const t: Turn = { schema, state, notes: schema.def.welcome ? [schema.def.welcome] : [], errors: [], actions: ['start'], askBefore: nextAsk(schema, state) };
    return this.finish(t);
  }

  async getState(sessionId: string): Promise<SessionState> {
    const s = await this.deps.store.get(sessionId);
    if (!s) throw new NotFoundError(`sessão não encontrada: ${sessionId}`);
    return s;
  }

  async handle(sessionId: string, text: string): Promise<BotReply> {
    const state = await this.getState(sessionId);
    const schema = this.schemaOf(state.schemaId);
    state.turn++;
    for (const f of state.stack) delete f.hold;
    const askBefore = nextAsk(schema, state);
    const t: Turn = { schema, state, notes: [], errors: [], actions: [], askBefore, userText: text };
    if (!text.trim()) return this.finish(t);

    const req = buildRequest(schema, state, askBefore, text);
    const { value, attempts, errors } = await interpretWithRetry(this.deps.provider, schema, req);
    if (attempts > 1) t.actions.push(`llm_retry:${errors[0]}`);
    if (!value) {
      t.errors.push(...errors);
      t.notes.push('Desculpe, não entendi. Pode reformular?');
      t.kind = 'fallback';
      return this.finish(t);
    }
    // Closing a list is a user decision: drop "close" ops unless the message explicitly says there is no more.
    const explicitEnd = /\b(nao|nenhum|nenhuma|so isso|so esse|so essa|so esses|so essas|apenas|acabou|mais nada|e isso|chega|fechou|somente|nao tem mais|sem mais)\b/.test(norm(text));
    if (!explicitEnd && value.ops.some((o) => o.op === 'close')) {
      value.ops = value.ops.filter((o) => o.op !== 'close');
      t.actions.push('implicit_close_dropped');
    }
    // A bare value ("video") may only land on what is being asked or on the same item. Writing into
    // another item requires the message to mention it (name, network, @handle); otherwise the model guessed.
    const unreferenced = this.unreferencedOps(t, value.ops as Op[], text);
    if (unreferenced.length) {
      value.ops = value.ops.filter((o) => !unreferenced.includes(o as Op));
      t.actions.push(`unreferenced_dropped:${unreferenced.map((o) => o.path).join(',')}`);
      if (!value.ops.length && ['answer', 'edit'].includes(value.intent)) {
        t.intent = value.intent;
        t.notes.push(`Não ficou claro a quem se refere "${text.trim()}". Pode dizer de quem é?`);
        t.kind = 'clarify';
        return this.finish(t);
      }
    }
    t.intent = value.intent;
    t.ops = value.ops as Op[];
    await this.dispatch(t, value, text);
    return this.finish(t);
  }

  // ---------- intents ----------

  private async dispatch(t: Turn, interp: Interpretation, text: string) {
    let it = interp;
    const { state, schema } = t;
    const pend = state.pending;
    const resolvesClarify = pend?.kind === 'clarify' && (it.ops.length > 0 || !!it.candidates?.length || !!it.target_path);
    if (pend && !['confirm', 'deny'].includes(it.intent) && !resolvesClarify) {
      state.pending = undefined;
      if (pend.kind !== 'clarify') t.notes.push('Ok, deixei de lado a alteração que aguardava confirmação.');
      reconcile(schema, state);
    } else if (resolvesClarify) state.pending = undefined;

    if (state.phase === 'submitted' && (MUTATING.has(it.intent) || it.intent === 'confirm')) {
      t.final = schema.def.messages?.after_submit ?? 'Este formulário já foi enviado e não pode mais ser alterado.';
      t.kind = 'refusal';
      t.actions.push('refused_after_submit');
      return;
    }

    // "o que falta?" is a request for the pending list, whatever the model labelled it.
    if (['ask_other', 'smalltalk', 'ask_why'].includes(it.intent) && /\b(o que|oq|que) (mais )?(falta|ta faltando|esta faltando)|\bfalta (algo|alguma coisa|mais alguma|muito)|\bquanto falta/.test(norm(text))) {
      it = { ...it, intent: 'review' };
      t.intent = 'review';
    }

    // Models sometimes classify a plain "sim/não" to a yes/no question as confirm/deny.
    // With nothing awaiting confirmation, that is an answer to the current question.
    if ((it.intent === 'confirm' || it.intent === 'deny') && !it.ops.length && (!pend || pend.kind === 'clarify') && state.phase === 'collecting') {
      const a = t.askBefore;
      const yes = it.intent === 'confirm';
      if (a.type === 'fields' && a.items.length === 1 && a.items[0].node.type === 'boolean') {
        t.actions.push('yes_no_as_answer');
        return this.ops(t, [{ op: 'set', path: a.items[0].path, value: yes }], 'answer');
      }
      if (a.type === 'gate') {
        t.actions.push('yes_no_as_answer');
        return this.ops(t, [yes ? { op: 'add_item', path: a.pending.path, values: {} } : { op: 'close', path: a.pending.path }], 'answer');
      }
    }

    switch (it.intent) {
      case 'confirm':
        if (pend?.kind === 'confirm_ops') {
          state.pending = undefined;
          return this.apply(t, pend.ops, 'edit', pend.reason);
        }
        if (pend?.kind === 'restart') {
          state.pending = undefined;
          return this.restart(t, pend.section);
        }
        if (state.phase === 'reviewing') return this.submit(t);
        if (it.ops.length) return this.ops(t, it.ops as Op[], 'answer');
        t.notes.push('Certo!');
        return;
      case 'deny':
        if (pend && pend.kind !== 'clarify') {
          state.pending = undefined;
          reconcile(schema, state);
          t.notes.push('Ok, não alterei nada.');
          return;
        }
        if (state.phase === 'reviewing') {
          t.final = 'Sem problemas. O que você quer alterar?';
          t.kind = 'info';
          return;
        }
        if (it.ops.length) return this.ops(t, it.ops as Op[], 'answer');
        t.notes.push('Tudo bem.');
        return;
      case 'answer':
      case 'edit':
      case 'remove': {
        if (it.candidates?.length) return this.clarify(t, it.candidates, text);
        if (it.intent === 'edit' && !it.ops.length && it.target_path) return this.editFrame(t, it.target_path);
        if (!it.ops.length) {
          t.notes.push(it.intent === 'remove'
            ? 'Não identifiquei qual item remover. Pode dizer o nome dele?'
            : it.intent === 'edit' ? 'Não identifiquei o que alterar. Pode dizer o campo e o novo valor?' : 'Não consegui entender essa resposta.');
          t.kind = 'fallback';
          return;
        }
        return this.ops(t, it.ops as Op[], it.intent);
      }
      case 'restart':
        state.pending = { kind: 'restart' };
        t.final = 'Isso vai apagar todas as respostas (você pode desfazer depois). Confirma o recomeço?';
        t.kind = 'confirm';
        t.options = YES_NO;
        return;
      case 'restart_section': {
        const id = it.target_path?.replace(/^@/, '');
        const sec = id ? schema.section(id) : undefined;
        if (!sec) {
          t.notes.push('Não identifiquei qual seção recomeçar.');
          return;
        }
        state.pending = { kind: 'restart', section: sec.id };
        t.final = `Isso vai apagar as respostas da seção "${sec.label}" (você pode desfazer depois). Confirma?`;
        t.kind = 'confirm';
        t.options = YES_NO;
        return;
      }
      case 'undo': {
        const reason = undo(schema, state);
        pruneStack(schema, state);
        t.notes.push(!reason ? 'Não há nada para desfazer.'
          : reason.startsWith('remoção de ') ? `Desfiz a remoção: ${reason.slice(11)} voltou ao formulário, como estava antes.`
            : reason.startsWith('inclusão de ') ? `Desfiz a inclusão: ${reason.slice(12)} saiu do formulário.`
              : `Desfiz a última alteração (${reason}); voltou ao valor anterior.`);
        t.actions.push('undo');
        return;
      }
      case 'review': {
        const missing = collectPending(schema, state).map((p) =>
          p.type === 'field' ? describePath(schema, state.values, parsePath(p.path)!)
            : p.type === 'gate' ? `confirmar se há mais ${p.node.item_name}s em ${describePath(schema, state.values, parsePath(p.path)!)}`
              : p.type === 'new_item' ? `cadastrar ${p.node.label.toLowerCase()}` : `corrigir: ${p.violations[0].message}`);
        const shown = missing.slice(0, 12);
        t.notes.push(`Resumo até agora:\n${summarize(schema, state)}${missing.length ? `\n\nAinda falta (${missing.length}):\n${shown.map((m) => `• ${m}`).join('\n')}${missing.length > shown.length ? '\n• …' : ''}` : ''}`);
        t.kind = 'info';
        return;
      }
      case 'dont_know': {
        // "não sei agora" = answer later: defer the current fields and move on, like a person would.
        const a = t.askBefore;
        const tip = a.type === 'fields' ? a.items.map((i) => i.node.help?.where_to_find).find(Boolean) : undefined;
        if (a.type === 'fields') state.skipped.push(...a.items.map((i) => i.path));
        t.notes.push(`Sem problema, deixo isso para depois e volto a perguntar no final.${tip ? ` Dica: ${tip}` : ''}`);
        return;
      }
      case 'ask_why':
      case 'ask_example':
      case 'ask_other':
        t.notes.push(await this.help(t, it, text));
        t.kind = 'help';
        return;
      case 'goto':
        return this.goto(t, it.target_path ?? '');
      case 'skip': {
        const a = t.askBefore;
        if (a.type === 'fields') {
          state.skipped.push(...a.items.map((i) => i.path));
          t.notes.push('Sem problema, volto nisso mais tarde.');
        } else t.notes.push('Ok.');
        return;
      }
      case 'cancel':
        state.stack = state.stack.filter((f) => f.kind === 'root');
        t.notes.push('Ok, cancelado.');
        return;
      case 'smalltalk': {
        const n = norm(text);
        t.notes.push(/^(obrigad|valeu)/.test(n) ? 'Por nada!' : /^(oi|ola|bom dia|boa tarde|boa noite|e ai)/.test(n) ? 'Oi! Tudo bem?' : 'Certo!');
        return;
      }
    }
  }

  private clarify(t: Turn, candidates: { path: string; label: string }[], original: string) {
    t.state.pending = { kind: 'clarify', candidates, original };
    t.final = `Encontrei mais de uma opção. Qual delas?\n${candidates.map((c, i) => `${i + 1}. ${c.label}`).join('\n')}`;
    t.kind = 'clarify';
    t.options = candidates.map((c) => ({ label: c.label, value: c.label }));
  }

  private editFrame(t: Turn, target: string) {
    const segs = toInternal(t.state.values, target);
    const node = segs && t.schema.nodes.get(segs.filter((s) => 'key' in s).map((s) => (s as { key: string }).key).join('.'))?.node;
    if (!segs || node?.kind !== 'field') {
      t.notes.push('Não identifiquei qual campo alterar.');
      return;
    }
    if (node.locked) {
      t.notes.push(`🔒 ${node.label} é preenchido pelo sistema e não pode ser alterado.`);
      t.kind = 'refusal';
      return;
    }
    t.state.stack.push({ path: formatPath(segs), kind: 'edit' });
  }

  private goto(t: Turn, target: string) {
    const { schema, state } = t;
    let frame: Frame | undefined;
    let label = '';
    if (target.startsWith('@') && schema.section(target.slice(1))) {
      frame = { path: target, kind: 'goto', hold: true };
      label = schema.section(target.slice(1))!.label;
    } else {
      const segs = toInternal(state.values, target);
      if (segs?.length) {
        frame = { path: formatPath(segs), kind: 'goto', hold: true };
        label = describePath(schema, state.values, segs);
      }
    }
    if (!frame) {
      t.notes.push('Não encontrei esse bloco no formulário.');
      return;
    }
    state.stack.push(frame);
    t.notes.push(`Certo, vamos para "${label}".`);
  }

  private async ops(t: Turn, ops: Op[], intent: string) {
    const { schema, state } = t;
    const prev = previewOps(schema, state, ops);
    if (prev.discarded.length || prev.removed.length) {
      const index = itemIndex(schema, state);
      const subItems = (op: Op) => {
        const base = toReadable(state.values, op.path) ?? op.path;
        const subs = index.filter((e) => e.path.startsWith(`${base}.`)).map((e) => e.name);
        return subs.length ? ` — junto: ${subs.join(', ')}` : '';
      };
      const lines = [
        ...ops.filter((o) => o.op === 'remove_item').map((o) => `• ${describePath(schema, state.values, toInternal(state.values, o.path) ?? [])}${subItems(o)}`),
        ...prev.discarded.map((d) => `• ${d.label}: ${d.display}`),
      ];
      const created = prev.created.length ? `\nDepois vou precisar de: ${prev.created.join(', ')}.` : '';
      const summary = `Atenção: essa alteração vai remover:\n${lines.join('\n')}${created}\nConfirma? (dá para desfazer depois)`;
      const reason = prev.removed.length ? `remoção de ${prev.removed.join(', ')}` : `alteração de ${prev.results.filter((r) => r.ok && r.label).map((r) => r.label).join(', ')}`;
      state.pending = { kind: 'confirm_ops', ops, summary, reason };
      reconcile(schema, state);
      t.final = summary;
      t.kind = 'confirm';
      t.options = YES_NO;
      t.actions.push('confirmation_requested');
      return;
    }
    this.apply(t, ops, intent);
  }

  private apply(t: Turn, ops: Op[], intent: string, reason?: string) {
    const { schema, state } = t;
    const expected = new Set(t.askBefore.type === 'fields' ? t.askBefore.items.map((i) => i.path) : []);
    // Previous values, so an overwrite is always said out loud ("de 9.000 para 85.000").
    const before = new Map<string, unknown>();
    for (const o of ops) {
      if (o.op !== 'set') continue;
      const segs = toInternal(state.values, o.path);
      if (segs) before.set(formatPath(segs), getAt(state.values, segs));
    }
    const res = applyOps(schema, state, ops, { reason });
    const setPaths = new Set<string>();
    t.actions.push(`apply:${res.results.filter((r) => r.ok).length}/${res.results.length}`);
    for (const r of res.results) {
      if (!r.ok && r.code === 'not_visible' && r.op.op === 'set') {
        // Keep it silently: it will be applied once the field applies (e.g. carência after a valid amount).
        const segs = toInternal(state.values, r.op.path);
        state.parked = [...(state.parked ?? []).filter((o) => o.path !== r.op.path), { ...r.op, path: segs ? formatPath(segs) : r.op.path }];
        t.actions.push(`parked:${r.op.path}`);
        continue;
      }
      if (!r.ok) {
        t.errors.push(`${r.path ?? r.op.path}: ${r.error}`);
        if (r.code === 'locked') {
          t.notes.push(`🔒 ${r.error}.`);
          t.kind = 'refusal';
        } else if (r.code === 'invalid_path') t.notes.push(`Não encontrei "${r.op.path}" no formulário.`);
        else {
          // Say explicitly when a rejected correction left the previous value in place.
          const segs = r.path ? parsePath(r.path) : null;
          const node = segs ? schema.nodes.get(segs.filter((x) => 'key' in x).map((x) => (x as { key: string }).key).join('.'))?.node : undefined;
          const prev = segs && node?.kind === 'field' ? getAt(state.values, segs) : undefined;
          const kept = prev !== undefined && node?.kind === 'field' ? ` Mantive o valor anterior: ${formatValue(node, prev)}.` : '';
          t.notes.push(`${r.label ?? r.op.path}: ${r.error}.${kept}`);
        }
        continue;
      }
      const segs = r.path ? parsePath(r.path) : null;
      if (r.op.op === 'set' && segs) {
        setPaths.add(r.path!);
        const node = schema.nodes.get(segs.filter((s) => 'key' in s).map((s) => (s as { key: string }).key).join('.'))?.node;
        const display = node?.kind === 'field' ? formatValue(node, getAt(state.values, segs)) : '';
        const old = before.get(r.path!);
        const replaced = node?.kind === 'field' && old !== undefined && old !== null && JSON.stringify(old) !== JSON.stringify(getAt(state.values, segs));
        if (replaced) t.notes.push(`Atualizei ${r.label}: de ${formatValue(node, old)} para ${display}.`);
        else if (intent === 'edit') t.notes.push(`Pronto: ${r.label} → ${display}.`);
        else if (!expected.has(r.path!)) t.notes.push(`Anotado: ${r.label} = ${display}.`);
      } else if (r.op.op === 'add_item') {
        if (Object.keys(r.op.values ?? {}).length) t.notes.push(`Cadastrei ${r.label}.`);
      } else if (r.op.op === 'reopen' && r.path) {
        const top = state.stack[state.stack.length - 1];
        if (top.path !== r.path) state.stack.push({ path: r.path, kind: 'reopen' });
      }
    }
    // Many acks read like a log; collapse them into one line per section.
    const acks = t.notes.filter((n) => n.startsWith('Anotado: ') || n.startsWith('Cadastrei '));
    if (acks.length > 4) {
      const sections = new Set<string>();
      for (const r of res.results) {
        if (!r.ok || !r.path) continue;
        const first = parsePath(r.path)?.[0];
        const sec = first && 'key' in first ? schema.nodes.get(first.key)?.section : undefined;
        if (sec) sections.add(schema.section(sec)!.label.toLowerCase());
      }
      t.notes = t.notes.filter((n) => !acks.includes(n));
      t.notes.unshift(`Anotei ${acks.length} informações de uma vez (${[...sections].join(', ')}).`);
    }
    if (res.removed.length) t.notes.push(`Removido: ${res.removed.join(', ')}.`);
    if (res.changed && state.parked?.length) this.applyParked(t);
    if (res.discarded.length) t.notes.push(`Removi também: ${res.discarded.map((d) => d.label).join(', ')}.`);
    for (const v of res.newViolations) t.notes.push(`⚠️ ${v.message}`);
    t.notes.push(...res.notices);
    state.stack = state.stack.filter((f) => !(f.kind === 'edit' && setPaths.has(f.path)));
    state.skipped = state.skipped.filter((p) => state.status[p] !== 'filled');
  }

  private unreferencedOps(t: Turn, ops: Op[], text: string): Op[] {
    const { schema, state, askBefore: a } = t;
    const asked = a.type === 'fields' ? a.items.map((i) => i.path) : a.type === 'gate' || a.type === 'new_item' || a.type === 'violation' ? [a.pending.path] : [];
    // Deepest item each asked path lives in (e.g. "influenciadores[#a]" for a field of that influencer).
    const itemOf = (p: string) => p.match(/^(.*\[#[^\]]+\])/)?.[1] ?? '';
    const askedItems = asked.map(itemOf).filter(Boolean);
    const said = ` ${norm(text).replace(/[^a-z0-9@._ ]+/g, ' ')} `;
    return ops.filter((op) => {
      if (op.op !== 'set') return false;
      const segs = toInternal(state.values, op.path);
      if (!segs) return false;
      const internal = formatPath(segs);
      if (!internal.includes('[#') || asked.includes(internal)) return false;
      if (askedItems.some((it) => internal.startsWith(it))) return false;
      const tokens = itemTrail(schema, state.values, segs).split(/[\s›]+/).map((w) => norm(w)).filter((w) => w.length >= 3);
      return !tokens.some((w) => said.includes(` ${w} `) || said.includes(` ${w.replace(/^@/, '')} `));
    });
  }

  /** Re-applies parked values whose fields now apply; still-hidden ones stay parked. */
  private applyParked(t: Turn) {
    const { schema, state } = t;
    const parked = state.parked ?? [];
    state.parked = [];
    const res = applyOps(schema, state, parked, { reason: 'dados informados antes', source: 'user' });
    for (const r of res.results) {
      if (!r.ok && r.code === 'not_visible') state.parked.push(r.op);
      else if (!r.ok) t.notes.push(`${r.label ?? r.op.path}: ${r.error}.`);
      else if (r.op.op === 'set' && r.path) {
        const segs = parsePath(r.path)!;
        const node = schema.nodes.get(segs.filter((x) => 'key' in x).map((x) => (x as { key: string }).key).join('.'))?.node;
        if (node?.kind === 'field') t.notes.push(`Anotado: ${r.label} = ${formatValue(node, getAt(state.values, segs))} (você já tinha informado).`);
      }
    }
  }

  private restart(t: Turn, sectionId?: string) {
    const { schema, state } = t;
    snapshot(state, sectionId ? `recomeço da seção ${sectionId}` : 'recomeço');
    if (sectionId) {
      const ids = new Set(schema.section(sectionId)!.children.map((n) => n.id));
      for (const id of ids) {
        if (schema.nodes.get(id)?.node.kind === 'field' && (schema.nodes.get(id)!.node as { locked?: boolean }).locked) continue;
        delete state.values[id];
      }
      for (const k of Object.keys(state.groups)) if ([...ids].some((id) => startsWithPath(k, id))) delete state.groups[k];
      state.stack = [{ path: '', kind: 'root' }, { path: `@${sectionId}`, kind: 'goto' }];
    } else {
      const fresh = createSession(schema, state.sessionId);
      state.values = fresh.values;
      state.groups = {};
      state.stack = [{ path: '', kind: 'root' }];
      state.skipped = [];
    }
    state.phase = 'collecting';
    reconcile(schema, state);
    t.notes.push(sectionId ? `Recomecei a seção "${schema.section(sectionId)!.label}".` : 'Recomeçamos do zero.');
    t.actions.push('restart');
  }

  private submit(t: Turn) {
    const { schema, state } = t;
    if (!canSubmit(schema, state)) {
      t.notes.push('Ainda há pendências antes de enviar.');
      return;
    }
    state.phase = 'submitted';
    t.final = renderTemplate(schema.def.messages?.submitted ?? 'Formulário enviado!', state.values, state.values);
    t.kind = 'submitted';
    t.actions.push('submitted');
  }

  private helpNode(t: Turn, target?: string | null): SchemaNode | undefined {
    if (target && !target.startsWith('@')) {
      const n = t.schema.nodes.get(target.replace(/\[[^\]]*\]/g, ''))?.node;
      if (n) return n;
    }
    const a = t.askBefore;
    if (a.type === 'fields') return a.items[0].node;
    if (a.type === 'new_item' || a.type === 'gate' || a.type === 'violation') return a.pending.node;
    return undefined;
  }

  /** Answers come only from schema `help` or the FAQ; no source → say so and offer a human. */
  private async help(t: Turn, it: Interpretation, text: string): Promise<string> {
    const node = this.helpNode(t, it.target_path);
    const help = node?.help;
    const fromFaq = async (q: string) => {
      const hit = this.deps.faq.lookup(q);
      if (!hit) return undefined;
      try {
        return await this.deps.provider.answerQuestion({ question: q, sources: [{ title: hit.question, text: hit.answer }] });
      } catch {
        return hit.answer;
      }
    };
    switch (it.intent) {
      case 'ask_why':
        if (help?.why) return [help.why, help.privacy].filter(Boolean).join(' ');
        return (await fromFaq(text)) ?? UNKNOWN;
      case 'ask_example':
        if (help?.example) return `Exemplo de ${node!.label}: ${help.example}.${help.format ? ` Formato: ${help.format}.` : ''}`;
        return `Não tenho um exemplo cadastrado para ${node?.label ?? 'esse campo'}.${help?.format ? ` O formato esperado é: ${help.format}.` : ''}`;
      case 'dont_know': {
        const tip = help?.where_to_find ? `Dica: ${help.where_to_find}` : this.explainAsk(t);
        return `${tip ? `${tip}\n` : ''}Se não tiver isso agora, diga "pular" e voltamos nisso depois.`;
      }
      default: {
        const q = it.question_topic ?? text;
        const explained = node?.kind === 'field' ? help?.options_explained : undefined;
        if (explained && node?.kind === 'field') {
          const nq = norm(q);
          const opt = node.options?.find((o) => [o.value, o.label, ...o.aliases].some((n) => nq.includes(norm(n))) && explained[o.value]);
          if (opt) return `${opt.label}: ${explained[opt.value]}`;
          if (/\b(opcoes|diferenca|significa|qual escolher)\b/.test(nq)) {
            return node.options!.filter((o) => explained[o.value]).map((o) => `• ${o.label}: ${explained[o.value]}`).join('\n');
          }
        }
        const faq = await fromFaq(q);
        if (faq) return faq;
        const aboutCurrent = !!it.target_path || /\b(o que|oq|que) (devo|eu devo|tenho que|preciso|posso)?\s*(responder|colocar|escrever|preencher|mandar|informar|dizer)|\bcomo (assim|responder|preencho|funciona)|\bnao entendi|\bo que (e|significa) isso|\bexplica|\bpra que serve/.test(norm(q));
        return aboutCurrent ? this.explainAsk(t) ?? UNKNOWN : UNKNOWN;
      }
    }
  }

  /** What the bot is asking right now, explained only with schema help (never invented). */
  private explainAsk(t: Turn): string | undefined {
    const a = t.askBefore;
    const describe = (n: SchemaNode) => {
      const h = n.help ?? {};
      const opts = n.kind === 'field' && n.options ? ` Opções: ${n.options.map((o) => o.label).join(', ')}.` : '';
      return [`${n.label}${h.why ? `: ${h.why}` : '.'}`, h.example ? `Exemplo: ${h.example}.` : '', h.format ? `Formato: ${h.format}.` : '', opts.trim()].filter(Boolean).join(' ');
    };
    if (a.type === 'fields') return `Estou pedindo ${a.items.length > 1 ? 'estes dados' : 'este dado'}:\n${a.items.map((i) => `• ${describe(i.node)}`).join('\n')}`;
    if (a.type === 'new_item') return `Estou pedindo os dados de cada ${a.pending.node.item_name}: ${a.pending.node.fields.filter((f) => f.kind === 'field' && !(f as { computed?: boolean }).computed).map((f) => f.label.toLowerCase()).join(', ')}. Pode mandar vários de uma vez.`;
    if (a.type === 'gate') return `Quero saber se há mais algum ${a.pending.node.item_name} para cadastrar. Responda sim ou não.`;
    return undefined;
  }

  // ---------- reply ----------

  private async finish(t: Turn): Promise<BotReply> {
    const { schema, state } = t;
    const parts = [...t.notes];
    let kind = t.kind;
    let options = t.options;
    if (t.final) parts.push(t.final);
    else if (state.phase === 'submitted') {
      kind ??= 'info';
    } else {
      const popped: Frame[] = [];
      const ask = nextAsk(schema, state, popped);
      if (popped.length && !['undo', 'cancel', 'restart'].includes(t.intent ?? '')) parts.push('Pronto! Voltando para onde estávamos.');
      if (ask.type === 'done') {
        state.phase = 'reviewing';
        parts.push(`Tudo preenchido! Confira o resumo:\n${summarize(schema, state)}\n\nEstá tudo certo? Posso enviar?`);
        kind = kind === 'help' || kind === 'refusal' ? kind : 'review';
        options = [{ label: 'Confirmar envio', value: 'confirmo' }, { label: 'Quero alterar', value: 'não, quero alterar' }];
      } else if (ask.type === 'frame_done') {
        state.phase = 'collecting';
        const label = ask.frame.path.startsWith('@') ? schema.section(ask.frame.path.slice(1))!.label : describePath(schema, state.values, parsePath(ask.frame.path)!);
        parts.push(`O bloco "${label}" já está completo:\n${summarize(schema, state, ask.frame.path)}\nO que você quer alterar?`);
        kind ??= 'info';
      } else {
        state.phase = 'collecting';
        if (ask.type === 'violation') {
          // The violation itself becomes the question; drop the duplicate note.
          const msgs = new Set((ask.pending as { violations: { message: string }[] }).violations.map((v) => `⚠️ ${v.message}`));
          for (let i = parts.length - 1; i >= 0; i--) if (msgs.has(parts[i])) parts.splice(i, 1);
        }
        const d = draftQuestion(schema, state, ask);
        // The model writes the whole message (facts + question) in a natural voice; the guard
        // falls back to the deterministic text if anything was dropped or invented.
        const notes = parts.splice(0, parts.length);
        const deterministic = [...notes, d.draft].filter(Boolean).join('\n');
        let text = deterministic;
        try {
          const rendered = await this.deps.provider.renderQuestion({
            draft: d.draft, notes, user_message: t.userText, kind: ask.type, tone: this.deps.tone ?? 'simpático, natural e objetivo',
            fields: d.fields.map((f) => ({ label: f.label, type: f.type, options: f.options?.map((o) => o.label), format: f.help?.format })),
          });
          if (acceptRendered(deterministic, rendered, d.mustKeep, t.userText)) text = rendered.trim();
          else t.actions.push('render_rejected');
        } catch {
          // Rendering is cosmetic; the deterministic text is always valid.
        }
        parts.push(text);
        options ??= d.options;
        kind ??= 'question';
      }
    }
    const reply: BotReply = {
      sessionId: state.sessionId,
      text: parts.filter(Boolean).join('\n'),
      kind: kind ?? 'question',
      options,
      phase: state.phase,
      frame: readableFrame(state),
      intent: t.intent,
      errors: t.errors,
      done: state.phase === 'submitted',
    };
    state.transcript = [...(state.transcript ?? []), ...(t.userText ? [{ role: 'user' as const, text: t.userText }] : []), { role: 'bot' as const, text: reply.text }].slice(-12);
    const log = this.deps.log ?? (process.env.DEBUG_TURNS === '1' ? (e: Record<string, unknown>) => console.error(JSON.stringify(e)) : undefined);
    log?.({
      ts: new Date().toISOString(), session: state.sessionId, turn: state.turn, intent: t.intent ?? null, ops: t.ops ?? [],
      errors: t.errors, frame: reply.frame, stack: state.stack.map((f) => `${f.kind}:${f.path}`), actions: t.actions, phase: state.phase, kind: reply.kind,
    });
    await this.deps.store.save(state);
    return reply;
  }
}
