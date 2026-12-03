import type { LoadedSchema } from '../schema/loader';
import type { FieldNode, SchemaNode } from '../schema/types';
import type { Pending } from '../state/evaluate';
import { getAt, isEmptyValue, isObj, parsePath, toReadable, type Item, type Obj } from '../state/paths';
import { formatValue, itemLabel, itemTrail, renderTemplate } from '../state/tree';
import type { SessionState } from '../state/types';
import type { Ask, FieldPending } from './nav';
import { norm } from '../validators/types';

export type ReplyKind = 'question' | 'clarify' | 'confirm' | 'help' | 'review' | 'submitted' | 'refusal' | 'fallback' | 'info';
export interface QuickReply { label: string; value: string }

/** Channel-agnostic bot output. Adapters (CLI, HTTP, Slack, web) decide how to render it. */
export interface BotReply {
  sessionId: string;
  text: string;
  kind: ReplyKind;
  options?: QuickReply[];
  phase: SessionState['phase'];
  frame: string;
  intent?: string;
  errors: string[];
  done: boolean;
}

export const YES_NO: QuickReply[] = [{ label: 'Sim', value: 'sim' }, { label: 'Não', value: 'não' }];

const ctxOf = (schema: LoadedSchema, state: SessionState, path: string) => {
  const trail = itemTrail(schema, state.values, parsePath(path)!);
  return trail ? ` (${trail})` : '';
};

function hint(node: FieldNode): string {
  const parts: string[] = [];
  if (node.type === 'enum') parts.push(`Opções: ${node.options!.map((o) => o.label).join(', ')}.`);
  if (node.type === 'array' && node.item_type === 'enum') parts.push(`Opções (pode escolher várias): ${node.options!.map((o) => o.label).join(', ')}.`);
  if (node.help?.format) parts.push(`Formato: ${node.help.format}.`);
  return parts.length ? ` ${parts.join(' ')}` : '';
}

function fieldQuestion(schema: LoadedSchema, state: SessionState, p: FieldPending, editing: boolean): string {
  const ctx = ctxOf(schema, state, p.path);
  const label = p.node.label;
  if (p.reason === 'invalid') {
    return `${label}${ctx}: o valor informado não vale mais (${p.error}). Pode informar novamente?${hint(p.node)}`;
  }
  if (editing) {
    const cur = getAt(state.values, parsePath(p.path)!);
    return `Qual o novo valor para ${label}${ctx}?${isEmptyValue(cur) ? '' : ` (atual: ${formatValue(p.node, cur)})`}${hint(p.node)}`;
  }
  const q = label.endsWith('?') ? `${label.slice(0, -1)}${ctx}?` : `Por favor, informe: ${label}${ctx}.`;
  return q + hint(p.node);
}

function containerOf(state: SessionState, groupPath: string): Obj {
  const segs = parsePath(groupPath)!;
  const c = segs.length > 1 ? getAt(state.values, segs.slice(0, -1)) : state.values;
  return isObj(c) ? c : state.values;
}

/**
 * The LLM may only rephrase. Reject its text when it drops an option, a name from the item
 * context or a format hint, or adds greetings/examples that are not in the draft.
 */
export function acceptRendered(draft: string, out: string | undefined, mustKeep: string[], userText = ''): boolean {
  if (!out?.trim()) return false;
  const n = (s: string) => norm(s).replace(/\s+/g, ' ');
  const o = n(out);
  const d = n(draft);
  if (mustKeep.some((k) => !o.includes(n(k)))) return false;
  for (const w of ['ex:', 'ex.', 'exemplo', 'ola', 'oi,', 'bom dia', 'boa tarde', 'boa noite']) {
    if (o.includes(w) && !d.includes(w)) return false;
  }
  // Numbers are facts: none may be invented and none may disappear.
  const nums = (x: string) => new Set((x.match(/\d+(?:[.,]\d+)*/g) ?? []).map((m) => m.replace(/[.,]/g, '')));
  const no = nums(out);
  const nd = nums(draft);
  const nu = nums(userText);
  if ([...no].some((x) => !nd.has(x) && !nu.has(x)) || [...nd].some((x) => !no.has(x))) return false;
  return out.length <= draft.length * 1.6 + 120;
}

/** Tokens the rewritten question must keep: option labels, names in the item trail, format hints. */
function mustKeepOf(schema: LoadedSchema, state: SessionState, ask: Ask): string[] {
  const keep: string[] = [];
  if (ask.type === 'fields') {
    for (const i of ask.items) {
      keep.push(...(i.node.options?.map((o) => o.label) ?? []));
      const trail = itemTrail(schema, state.values, parsePath(i.path)!);
      keep.push(...trail.split(/[\s›]+/).filter((w) => w.length >= 3));
    }
  }
  return [...new Set(keep)];
}

export function draftQuestion(schema: LoadedSchema, state: SessionState, ask: Ask): { draft: string; options?: QuickReply[]; fields: FieldNode[]; mustKeep: string[] } {
  const r = draftCore(schema, state, ask);
  return { ...r, mustKeep: mustKeepOf(schema, state, ask) };
}

function draftCore(schema: LoadedSchema, state: SessionState, ask: Ask): { draft: string; options?: QuickReply[]; fields: FieldNode[] } {
  if (ask.type === 'fields') {
    const editing = ask.frame.kind === 'edit';
    const fields = ask.items.map((i) => i.node);
    if (ask.items.length === 1) {
      const n = ask.items[0].node;
      const options = n.type === 'boolean' ? YES_NO : n.type === 'enum' && n.options!.length <= 8 ? n.options!.map((o) => ({ label: o.label, value: o.label })) : undefined;
      return { draft: fieldQuestion(schema, state, ask.items[0], editing), options, fields };
    }
    const labels = ask.items.map((i) => i.node.label);
    const list = `${labels.slice(0, -1).join(', ')} e ${labels[labels.length - 1]}`;
    return { draft: `Agora preciso de: ${list}${ctxOf(schema, state, ask.items[0].path)}. Pode mandar tudo numa mensagem só.`, fields };
  }
  if (ask.type === 'new_item' || ask.type === 'gate') {
    const p = ask.pending as Extract<Pending, { type: 'new_item' | 'gate' }>;
    const container = containerOf(state, p.path);
    const count = ((getAt(state.values, parsePath(p.path)!) as Item[] | undefined) ?? []).length;
    if (ask.type === 'new_item') {
      const tpl = count === 0 && p.node.ask_first ? p.node.ask_first : `Precisamos de pelo menos ${p.node.min_items} ${p.node.item_name}(s). Qual o próximo?`;
      return { draft: renderTemplate(tpl, container, state.values), fields: [] };
    }
    const tpl = count === 0 && p.node.ask_first ? p.node.ask_first : p.node.ask_more;
    return { draft: renderTemplate(tpl, container, state.values), options: YES_NO, fields: [] };
  }
  if (ask.type === 'violation') {
    const p = ask.pending as Extract<Pending, { type: 'violation' }>;
    return { draft: `⚠️ ${p.violations.map((v) => v.message).join(' ')} Como você quer corrigir?`, fields: [] };
  }
  return { draft: '', fields: [] };
}

/** Deterministic summary of every visible answer (optionally limited to a subtree/section). */
export function summarize(schema: LoadedSchema, state: SessionState, scope?: string): string {
  const lines: string[] = [];
  const values = state.values;
  const rec = (nodes: SchemaNode[], container: Obj, containerPath: string, depth: number) => {
    const pad = '  '.repeat(depth);
    for (const node of nodes) {
      const v = container[node.id];
      if (v === undefined) continue;
      const path = containerPath ? `${containerPath}.${node.id}` : node.id;
      if (node.kind === 'field') {
        if (node.computed || isEmptyValue(v)) continue;
        lines.push(`${pad}• ${node.label}: ${formatValue(node, v)}`);
      } else if (node.kind === 'group' && isObj(v)) {
        lines.push(`${pad}• ${node.label}:`);
        rec(node.children, v, path, depth + 1);
      } else if (node.kind === 'repeatable_group' && Array.isArray(v)) {
        lines.push(`${pad}• ${node.label} (${v.length}):`);
        (v as Item[]).forEach((it, i) => {
          const itemPath = `${path}[#${it._id}]`;
          lines.push(`${pad}  ${i + 1}. ${itemLabel(schema, values, parsePath(itemPath)!)}`);
          rec(node.fields, it, itemPath, depth + 2);
        });
      }
    }
  };
  for (const s of schema.def.sections) {
    if (scope?.startsWith('@') && scope !== `@${s.id}`) continue;
    let nodes = s.children;
    if (scope && !scope.startsWith('@')) {
      const root = parsePath(scope)?.[0];
      nodes = nodes.filter((n) => root && 'key' in root && n.id === root.key);
      if (!nodes.length) continue;
    }
    const before = lines.length;
    rec(nodes, values, '', 0);
    if (lines.length > before) lines.splice(before, 0, `*${s.label}*`);
  }
  return lines.join('\n') || '(nada preenchido ainda)';
}

export function readable(state: SessionState, path: string) {
  return toReadable(state.values, path) ?? path;
}
