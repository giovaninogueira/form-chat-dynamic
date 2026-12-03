import { escapeRe, norm } from '../validators/types';
import type { Intent } from './schemas';
import type { AnswerRequest, CatalogEntry, FieldBrief, InterpretRequest, ItemSpec, LLMProvider, RenderRequest } from './types';

/**
 * Deterministic, offline stand-in for the LLM. It only maps Portuguese phrasing to the same
 * Interpretation JSON a real model would produce; every decision stays in the orchestrator.
 * Markers for tests: "#badjson" → first answer is broken JSON; "#badjson-sempre" → always broken.
 */
export class MockProvider implements LLMProvider {
  readonly name = 'mock';

  async interpretTurn(req: InterpretRequest): Promise<string> {
    const always = /#badjson-sempre/.test(req.message);
    if (always || (/#badjson\b/.test(req.message) && !req.previous_error)) return '{"intent": "answer", "ops": [ {"op": "set", ';
    const message = req.message.replace(/#badjson(-sempre)?/g, '').trim().normalize('NFC');
    return JSON.stringify(interpret({ ...req, message }));
  }

  async renderQuestion(req: RenderRequest) {
    return [...(req.notes ?? []), req.draft].filter(Boolean).join('\n');
  }

  async answerQuestion(req: AnswerRequest) {
    return req.sources.map((s) => s.text).join(' ');
  }
}

type Obj = Record<string, unknown>;
interface Out {
  intent: Intent;
  ops?: Obj[];
  target_path?: string | null;
  question_topic?: string;
  candidates?: { path: string; label: string }[];
}
type IndexEntry = InterpretRequest['index'][number];

// norm() without trim keeps indexes aligned with NFC input.
const nk = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
const wordRe = (w: string, flags = '') => new RegExp(`(^|[^a-z0-9@])(${escapeRe(nk(w))})(?=$|[^a-z0-9])`, flags);
const has = (t: string, w: string) => !!w && wordRe(w).test(t);
const STOP = new Set(['o', 'a', 'os', 'as', 'de', 'do', 'da', 'dos', 'das', 'um', 'uma', 'e', 'para', 'pra', 'com', 'no', 'na', 'em', 'que', 'por', 'ao', 'meu', 'minha', 'esse', 'essa']);
const YES = /^(sim|s|isso|claro|pode|ok|confirmo|confirma|confirmar|positivo|correto|tem sim|tem|mais um|mais uma|quero|bora)\b/;
const NO = /^(nao|n|negativo|nenhum|nenhuma|so isso|e so isso|acabou|chega|mais nada|nao tem mais|nao quero)\b/;
const URL_RE = /(?:https?:\/\/)?(?:www\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}(?:\/[^\s,;()]*)?/i;
const templateOf = (p: string) => p.replace(/\[\d+\]/g, '[]');
const isUnder = (p: string, base: string) => p === base || p.startsWith(`${base}.`) || p.startsWith(`${base}[`);
const namesOf = (x: { label: string; aliases: string[]; id: string; item_name?: string }) =>
  [x.label, ...x.aliases, x.id.replace(/_/g, ' '), ...(x.item_name ? [x.item_name] : [])].filter((s) => s.length > 1 || s === '%');

function interpret(req: InterpretRequest, restrictTo?: string): Out {
  const text = req.message;
  const t = nk(text).trim();
  const exp = req.expecting;

  if (exp.type === 'confirm') {
    if (YES.test(t)) return { intent: 'confirm' };
    if (NO.test(t)) return { intent: 'deny' };
  }
  if (exp.type === 'clarify') {
    const c = pickCandidate(exp.candidates, t);
    if (c) return interpret({ ...req, message: exp.original, expecting: { type: 'none' } }, c.path);
    if (NO.test(t) || /\bcancela/.test(t)) return { intent: 'cancel' };
  }
  if (req.phase === 'reviewing' && /^(confirmo|confirmar|pode enviar|envia|enviar|tudo certo|esta tudo certo|correto|sim|ok|pode)\b/.test(t)) {
    return { intent: 'confirm' };
  }
  if (/\b(desfaz|desfazer|desfaca|volta atras|voltar atras|undo)\b/.test(t)) return { intent: 'undo' };
  if (/\b(recomecar|recomeca|comecar de novo|zerar|reiniciar)\b/.test(t)) {
    const sec = findSection(req, t);
    return sec ? { intent: 'restart_section', target_path: `@${sec}` } : { intent: 'restart' };
  }
  if (/^(cancela|cancelar|esquece|deixa pra la)\b/.test(t)) return { intent: 'cancel' };
  if (/\b(resumo|revisar|revisao|o que (eu )?(ja )?preenchi|mostra tudo)\b/.test(t)) return { intent: 'review' };
  const go = t.match(/^(?:volta|voltar|vamos|ir|vai|bora|quero ir|quero voltar)\s+(?:pro|pra|para|ao|a)?\s*(?:o|a)?\s*(?:bloco|secao|parte|etapa)?\s*(?:de|dos|das|do|da)?\s+(.+)$/);
  if (go) {
    const target = findGotoTarget(req, go[1]);
    if (target) return { intent: 'goto', target_path: target };
  }
  if (/\b(por que|porque|pra que|para que|qual a finalidade|por qual motivo)\b/.test(t) && (t.includes('?') || /^(por que|pra que|para que)/.test(t))) {
    return { intent: 'ask_why', target_path: mentionField(req, t)?.path ?? null };
  }
  if (/\bexemplo\b/.test(t)) return { intent: 'ask_example', target_path: mentionField(req, t)?.path ?? null };
  if (/^(remove|remover|exclui|excluir|apaga|apagar|tira|tirar|deleta|deletar)\b/.test(t)) return handleRemove(req, t, restrictTo);
  if (/^(adiciona|adicionar|inclui|incluir|acrescenta|acrescentar|cadastra|cadastrar|coloca|bota)\b/.test(t)) return handleAdd(req, text, t, restrictTo);
  if (/^(na verdade,?\s*)?(troca|trocar|muda|mudar|altera|alterar|corrige|corrigir|atualiza|atualizar|edita|editar)\b/.test(t)) return handleEdit(req, text, restrictTo);
  if (/\bnao sei\b/.test(t)) return { intent: 'dont_know' };
  if (/^(pula|pular|depois eu vejo|deixa pra depois|prefiro nao responder)\b/.test(t)) return { intent: 'skip' };
  if (/^(o que|oq|como assim|nao entendi|explica)/.test(t) && req.expecting.type !== 'confirm') return { intent: 'ask_other', question_topic: text };
  if (t.endsWith('?')) return { intent: 'ask_other', question_topic: text, target_path: mentionField(req, t)?.path ?? null };
  if (/^(oi|ola|bom dia|boa tarde|boa noite|obrigad[oa]|valeu)\b/.test(t) && t.split(/\s+/).length <= 4) return { intent: 'smalltalk' };
  return handleAnswer(req, text, t);
}

// ---------- answers ----------

function handleAnswer(req: InterpretRequest, text: string, t: string): Out {
  const exp = req.expecting;
  const pairs = extractPairs(req, text);
  if (pairs.length) return { intent: 'answer', ops: pairs };
  switch (exp.type) {
    case 'fields':
      return { intent: 'answer', ops: answerFields(exp.fields, text) };
    case 'new_item':
      return { intent: 'answer', ops: parseItems(text, exp).map((values) => ({ op: 'add_item', path: exp.group_path, values })) };
    case 'gate': {
      if (NO.test(t)) return { intent: 'answer', ops: [{ op: 'close', path: exp.group_path }] };
      const yes = t.match(YES);
      const rest = yes ? text.slice(yes[0].length).replace(/^[\s,.:;!-]+/, '') : text;
      const items = rest.trim() ? parseItems(rest, exp) : [{}];
      return { intent: 'answer', ops: items.map((values) => ({ op: 'add_item', path: exp.group_path, values })) };
    }
    case 'review':
      return NO.test(t) ? { intent: 'deny' } : { intent: 'smalltalk' };
    default:
      return { intent: 'smalltalk' };
  }
}

function cleanValue(s: string) {
  return s.trim().replace(/^(e|é|eh|sera|será|são|sao|seria)\s+/i, '').replace(/[.!]+$/, '').trim();
}

function answerFields(fields: FieldBrief[], text: string): Obj[] {
  if (fields.length === 1) return [{ op: 'set', path: fields[0].path, value: cleanValue(text) }];
  const segs = text.split(/\s*[;\n]\s*/).filter(Boolean);
  const labeled: Obj[] = [];
  for (const seg of segs) {
    const m = seg.match(/^([^:=]+?)\s*[:=]\s*(.+)$/);
    const f = m && fields.find((x) => namesOf(x).some((n) => nk(n).trim() === nk(m[1]).trim()));
    if (m && f) labeled.push({ op: 'set', path: f.path, value: cleanValue(m[2]) });
  }
  if (labeled.length) return labeled;
  for (const sep of [/\s*;\s*/, /\s*,\s*/]) {
    const parts = text.split(sep).filter(Boolean);
    if (parts.length === fields.length) return parts.map((p, i) => ({ op: 'set', path: fields[i].path, value: cleanValue(p) }));
  }
  const attrs = parseAttrs(text, fields);
  if (Object.keys(attrs).length) return fields.filter((f) => f.id in attrs).map((f) => ({ op: 'set', path: f.path, value: attrs[f.id] }));
  return [{ op: 'set', path: fields[0].path, value: cleanValue(text) }];
}

/** "o orçamento é 300 mil", "cpf: 123...", "a participação do João é 60" → set ops on addressable fields. */
function extractPairs(req: InterpretRequest, text: string): Obj[] {
  const t = nk(text);
  const ops: Obj[] = [];
  const taken: [number, number][] = [];
  const addressable: { path: string; names: string[]; scoped: boolean; id: string }[] = [
    ...expectedFields(req).map((f) => ({ path: f.path, names: namesOf(f), scoped: false, id: f.id })),
    ...req.catalog.filter((c) => c.kind === 'field' && !c.path.includes('[]')).map((c) => ({ path: c.path, names: namesOf(c), scoped: false, id: c.id })),
    ...req.catalog.filter((c) => c.kind === 'field' && c.path.includes('[]')).map((c) => ({ path: c.path, names: namesOf(c), scoped: true, id: c.id })),
  ];
  const valueRe = String.raw`(.+?)(?=$|[,;]|\.\s|\s+e\s+(?:o|a|os|as)\s)`;
  for (const a of addressable) {
    for (const n of [...a.names].sort((x, y) => y.length - x.length)) {
      const alias = escapeRe(nk(n));
      if (!a.scoped) {
        const re = new RegExp(String.raw`(?:^|\s)(?:o|a|os|as)\s+${alias}\s+(?:e|eh|sera|vai ser|fica)\s+${valueRe}|(?:^|\s)${alias}\s*[:=]\s*${valueRe}`, 'g');
        for (const m of t.matchAll(re)) {
          const start = m.index!;
          if (taken.some(([s, e]) => start < e && start + m[0].length > s)) continue;
          const v = m[1] ?? m[2];
          const vStart = m.index! + m[0].lastIndexOf(v);
          taken.push([start, start + m[0].length]);
          ops.push({ op: 'set', path: a.path, value: text.slice(vStart, vStart + v.length).trim() });
        }
      } else {
        const re = new RegExp(String.raw`(?:^|\s)(?:o|a)?\s*${alias}\s+(?:do|da|de)\s+(\S+)\s+(?:e|eh|para|pra|=|:|fica)\s+${valueRe}`, 'g');
        for (const m of t.matchAll(re)) {
          const entry = req.index.find((e) => has(nk(e.name), m[1]) && templateOf(e.path) + '.' + a.id === a.path);
          if (!entry) continue;
          const vStart = m.index! + m[0].lastIndexOf(m[2]);
          taken.push([m.index!, m.index! + m[0].length]);
          ops.push({ op: 'set', path: `${entry.path}.${a.id}`, value: text.slice(vStart, vStart + m[2].length).trim() });
        }
      }
    }
  }
  // De-duplicate by path, keeping the first.
  return ops.filter((o, i) => ops.findIndex((x) => x.path === o.path) === i);
}

function expectedFields(req: InterpretRequest): FieldBrief[] {
  return req.expecting.type === 'fields' ? req.expecting.fields : [];
}

// ---------- items ----------

function parseItems(text: string, spec: Pick<ItemSpec, 'fields' | 'nested'>): Obj[] {
  const chunks = text.split(/\s*;\s*|\s*\n\s*|,\s+e\s+(?=\p{Lu})|\s+e\s+(?=\p{Lu})/u).filter((c) => c.trim());
  return chunks.map((c) => parseItemChunk(c.trim(), spec));
}

function parseItemChunk(chunk: string, spec: Pick<ItemSpec, 'fields' | 'nested'>): Obj {
  const nameField = spec.fields.find((f) => f.type === 'string' && f.required);
  const others = spec.fields.filter((f) => f !== nameField);
  const values: Obj = {};
  if (!nameField) return parseAttrs(chunk, spec.fields);
  const m = chunk.match(/^(.*?)\s+(?:com|s[oó]|apenas|somente)\s+(.*)$/i);
  let head = m ? m[1] : chunk;
  const rest = m ? m[2] : '';
  const paren = head.match(/\(([^)]*)\)/);
  head = head.replace(/\([^)]*\)/g, '');
  const [name, ...headAttrs] = head.split(',');
  const cleanName = name.trim().replace(/^(o|a|um|uma|e)\s+/i, '').replace(/[.,]$/, '');
  if (cleanName) values[nameField.id] = cleanName;
  Object.assign(values, parseAttrs([paren?.[1] ?? '', ...headAttrs].join(' , '), others));
  if (rest) {
    const ns = spec.nested[0];
    if (ns) {
      const subs = splitByOptions(rest, ns.fields.find((f) => f.type === 'enum' && f.required));
      const parsed = subs.map((s) => parseAttrs(s, ns.fields)).filter((o) => Object.keys(o).length);
      if (parsed.length) values[ns.id] = parsed;
    } else Object.assign(values, parseAttrs(rest, others));
  }
  return values;
}

function optionNames(f: FieldBrief) {
  return (f.options ?? []).map((o) => ({ value: o.value, names: [o.value, o.label, ...o.aliases] }));
}

function splitByOptions(text: string, f?: FieldBrief): string[] {
  if (!f) return [text];
  const t = nk(text);
  const starts: number[] = [];
  for (const o of optionNames(f)) {
    for (const n of o.names) {
      for (const m of t.matchAll(wordRe(n, 'g'))) {
        // Skip option words that are part of a URL host (instagram.com/...).
        const idx = m.index! + m[1].length;
        if (t[idx + m[2].length] === '.') continue;
        starts.push(idx);
      }
    }
  }
  const sorted = [...new Set(starts)].sort((a, b) => a - b);
  if (!sorted.length) return [text];
  return sorted.map((s, i) => text.slice(s, sorted[i + 1] ?? text.length));
}

function parseAttrs(text: string, fields: FieldBrief[]): Obj {
  const out: Obj = {};
  const urlM = text.match(URL_RE);
  const noUrl = urlM ? text.replace(urlM[0], ' ') : text;
  const t = nk(noUrl);
  for (const f of fields) {
    const names = namesOf(f);
    if (f.type === 'url' && urlM) out[f.id] = urlM[0];
    else if (f.type === 'enum') {
      let best: { idx: number; value: string } | null = null;
      for (const o of optionNames(f)) {
        for (const n of o.names) {
          const m = t.match(wordRe(n));
          if (m && (!best || m.index! < best.idx)) best = { idx: m.index!, value: o.value };
        }
      }
      if (best) out[f.id] = best.value;
    } else if (f.type === 'array' && f.item_type === 'enum') {
      const found = optionNames(f).filter((o) => o.names.some((n) => has(t, n))).map((o) => o.value);
      if (found.length) out[f.id] = found;
    } else if (f.type === 'number' || f.type === 'money') {
      const num = String.raw`(\d[\d.,]*(?:\s*(?:k|mil|mi|milhoes|milhao)\b)?)`;
      for (const n of names) {
        const a = escapeRe(nk(n));
        const m = t.match(new RegExp(String.raw`(?:^|[^a-z0-9])${a}\s*(?:de|:|=|e)?\s*(?:r\$\s*)?${num}`)) ?? t.match(new RegExp(String.raw`${num}\s*(?:de\s+)?${a}(?=$|[^a-z0-9])`));
        if (m) {
          out[f.id] = m[1].trim();
          break;
        }
      }
    } else if (f.type === 'boolean') {
      const n = names.find((x) => has(t, x));
      if (n) out[f.id] = !new RegExp(String.raw`(nao|sem)\s+(?:\S+\s+)?${escapeRe(nk(n))}`).test(t);
    } else if (f.type === 'date') {
      const m = noUrl.match(/\b\d{1,2}\/\d{1,2}\/\d{4}\b/);
      if (m) out[f.id] = m[0];
    } else if (f.type === 'email') {
      const m = text.match(/[^\s@,;]+@[^\s@,;]+\.[a-z]{2,}/i);
      if (m) out[f.id] = m[0];
    } else if (f.type === 'phone_br') {
      const m = noUrl.match(/(?:\+?55\s*)?\(?\d{2}\)?\s*9?\d{4}[-\s]?\d{4}\b/);
      if (m) out[f.id] = m[0];
    } else if (f.type === 'cep') {
      const m = noUrl.match(/\b\d{5}-?\d{3}\b/);
      if (m) out[f.id] = m[0];
    } else if (f.type === 'cpf' || f.type === 'cnpj') {
      const m = noUrl.match(f.type === 'cpf' ? /\b\d{3}\.?\d{3}\.?\d{3}-?\d{2}\b/ : /\b\d{2}\.?\d{3}\.?\d{3}\/?\d{4}-?\d{2}\b/);
      if (m) out[f.id] = m[0];
    } else if (f.type === 'string') {
      for (const n of names) {
        const m = noUrl.match(new RegExp(String.raw`${escapeRe(n)}\s*[:=]\s*([^,;]+)`, 'i'));
        if (m) {
          out[f.id] = m[1].trim();
          break;
        }
      }
    }
  }
  return out;
}

// ---------- references (edit/remove/add) ----------

function firstToken(name: string) {
  return nk(name).split(/\s+/).find((w) => w.length >= 2 && !STOP.has(w)) ?? '';
}

function namedEntries(req: InterpretRequest, t: string): IndexEntry[] {
  return req.index.filter((e) => {
    const tok = firstToken(e.name);
    return (tok && has(t, tok)) || has(t, e.name);
  });
}

function mostSpecific(entries: IndexEntry[]): IndexEntry[] {
  const parents = entries.filter((p) => entries.some((e) => e !== p && isUnder(e.path, p.path)));
  if (!parents.length) return entries;
  return entries.filter((e) => !parents.includes(e) && parents.some((p) => isUnder(e.path, p.path)));
}

function restrict(entries: IndexEntry[], restrictTo?: string) {
  return restrictTo ? entries.filter((e) => isUnder(e.path, restrictTo) || isUnder(restrictTo, e.path)) : entries;
}

function itemFields(req: InterpretRequest, itemPath: string): CatalogEntry[] {
  const tpl = templateOf(itemPath);
  return req.catalog.filter((c) => c.kind === 'field' && c.path.startsWith(`${tpl}.`) && !c.path.slice(tpl.length + 1).includes('.'));
}

function fieldForValue(req: InterpretRequest, itemPath: string, value: string): CatalogEntry | undefined {
  const fields = itemFields(req, itemPath).filter((f) => f.type !== undefined);
  const v = nk(value);
  if (URL_RE.test(value) && !/^\d/.test(value)) return fields.find((f) => f.type === 'url');
  const en = fields.find((f) => f.options?.some((o) => [o.value, o.label, ...o.aliases].some((n) => has(v, n))));
  if (en) return en;
  if (/^\d/.test(v)) return fields.find((f) => f.type === 'number' || f.type === 'money');
  return undefined;
}

function handleEdit(req: InterpretRequest, text: string, restrictTo?: string): Out {
  const m = text.match(/^(.*?)\s(?:para|pra|por)\s+(.+)$/i);
  const value = m ? m[2].trim().replace(/[.!]+$/, '') : undefined;
  const target = nk(m ? m[1] : text)
    .replace(/^(na verdade,?\s*)?(troca|trocar|muda|mudar|altera|alterar|corrige|corrigir|atualiza|atualizar|edita|editar)\s+/, '')
    .trim();
  const field = mentionCatalogField(req, target);
  const named = mostSpecific(namedEntries(req, target));

  const result = (path: string): Out => (value !== undefined ? { intent: 'edit', ops: [{ op: 'set', path, value }] } : { intent: 'edit', ops: [], target_path: path });
  const ask = (cands: IndexEntry[], suffix = ''): Out => ({ intent: 'edit', ops: [], candidates: cands.map((c) => ({ path: c.path + suffix, label: c.label })) });

  if (field && !field.path.includes('[]')) return result(field.path);
  if (field) {
    const itemTpl = field.path.slice(0, field.path.lastIndexOf('[]') + 2);
    let items = req.index.filter((e) => templateOf(e.path) === itemTpl);
    if (restrictTo) items = items.filter((e) => isUnder(e.path, restrictTo) || isUnder(restrictTo, e.path));
    else if (named.length) {
      const scoped = items.filter((e) => named.some((n) => isUnder(e.path, n.path) || isUnder(n.path, e.path)));
      if (scoped.length) items = scoped;
    }
    if (items.length === 1) return result(`${items[0].path}.${field.id}`);
    if (items.length > 1) return ask(items);
    return { intent: 'edit', ops: [] };
  }
  const cands = restrict(named, restrictTo);
  if (cands.length > 1) return ask(cands);
  if (cands.length === 1) {
    const f = value !== undefined ? fieldForValue(req, cands[0].path, value) : undefined;
    if (f) return result(`${cands[0].path}.${f.id}`);
  }
  return { intent: 'edit', ops: [] };
}

function handleRemove(req: InterpretRequest, t: string, restrictTo?: string): Out {
  const target = t.replace(/^\S+\s+/, '');
  const cands = restrict(mostSpecific(namedEntries(req, target)), restrictTo);
  if (cands.length === 1) return { intent: 'remove', ops: [{ op: 'remove_item', path: cands[0].path }] };
  if (cands.length > 1) return { intent: 'remove', ops: [], candidates: cands.map((c) => ({ path: c.path, label: c.label })) };
  return { intent: 'remove', ops: [] };
}

function handleAdd(req: InterpretRequest, text: string, t: string, restrictTo?: string): Out {
  const group = [...req.catalog]
    .filter((c) => c.kind === 'repeatable_group')
    .map((c) => ({ c, len: Math.max(0, ...namesOf(c).filter((n) => has(t, n)).map((n) => n.length)) }))
    .filter((x) => x.len > 0)
    .sort((a, b) => b.len - a.len)[0]?.c;
  if (!group) return handleAnswer(req, text, t);
  let groupPath = group.path;
  if (group.path.includes('[]')) {
    const parentTpl = group.path.slice(0, group.path.lastIndexOf('[]') + 2);
    const suffix = group.path.slice(parentTpl.length);
    let parents = req.index.filter((e) => templateOf(e.path) === parentTpl);
    if (restrictTo) parents = parents.filter((p) => p.path === restrictTo);
    else {
      const named = parents.filter((p) => has(t, firstToken(p.name)) || has(t, p.name));
      if (named.length) parents = named;
    }
    if (parents.length !== 1) {
      return parents.length
        ? { intent: 'answer', ops: [], candidates: parents.map((p) => ({ path: p.path, label: p.label })) }
        : { intent: 'answer', ops: [] };
    }
    groupPath = parents[0].path + suffix;
  }
  const spec = specFromCatalog(req, group.path);
  const colon = text.indexOf(':');
  let values: Obj;
  if (colon >= 0) values = parseItems(text.slice(colon + 1), spec)[0] ?? {};
  else {
    // Without ":" the sentence itself carries attributes ("adiciona uma rede tiktok https://... pra Maria").
    const fieldsNoName = spec.fields.filter((f) => !(f.type === 'string' && f.required));
    values = parseAttrs(text, fieldsNoName);
  }
  return { intent: 'answer', ops: [{ op: 'reopen', path: groupPath }, { op: 'add_item', path: groupPath, values }] };
}

function specFromCatalog(req: InterpretRequest, groupTpl: string): Pick<ItemSpec, 'fields' | 'nested'> {
  const brief = (c: CatalogEntry): FieldBrief => ({
    path: c.id, id: c.id, label: c.label, type: c.type ?? 'string', options: c.options, aliases: c.aliases, required: true,
  });
  const base = `${groupTpl}[]`;
  const direct = (prefix: string) => req.catalog.filter((c) => c.path.startsWith(`${prefix}.`) && !c.path.slice(prefix.length + 1).includes('.') && !c.path.slice(prefix.length + 1).includes('['));
  const fields = direct(base).filter((c) => c.kind === 'field').map(brief);
  const nested = req.catalog
    .filter((c) => c.kind === 'repeatable_group' && c.path.startsWith(`${base}.`) && !c.path.slice(base.length + 1).includes('.'))
    .map((c) => ({ id: c.id, item_name: c.item_name ?? c.id, fields: direct(`${c.path}[]`).filter((x) => x.kind === 'field').map(brief) }));
  return { fields, nested };
}

function pickCandidate(cands: { path: string; label: string }[], t: string) {
  const ord: [RegExp, number][] = [[/\b(primeiro|primeira|1)\b/, 0], [/\b(segundo|segunda|2)\b/, 1], [/\b(terceiro|terceira|3)\b/, 2]];
  for (const [re, i] of ord) if (re.test(t) && cands[i]) return cands[i];
  if (/\b(ultimo|ultima)\b/.test(t)) return cands[cands.length - 1];
  const exact = cands.find((c) => nk(c.label).trim() === t);
  if (exact) return exact;
  const tokens = t.split(/[^a-z0-9@]+/).filter((w) => w.length >= 3 && !STOP.has(w));
  const scored = cands.map((c) => ({ c, score: tokens.filter((w) => has(nk(c.label), w)).length })).sort((a, b) => b.score - a.score);
  return scored[0]?.score && scored[0].score > (scored[1]?.score ?? 0) ? scored[0].c : undefined;
}

// ---------- mentions ----------

function mentionCatalogField(req: InterpretRequest, t: string): CatalogEntry | undefined {
  let best: { c: CatalogEntry; len: number } | undefined;
  for (const c of req.catalog) {
    if (c.kind !== 'field') continue;
    for (const n of namesOf(c)) {
      if (n.length > (best?.len ?? 0) && has(t, n)) best = { c, len: n.length };
    }
  }
  return best?.c;
}

/** Prefers what the bot is currently asking about, then any catalog field. */
function mentionField(req: InterpretRequest, t: string): { path: string } | undefined {
  const exp = req.expecting;
  const local: { path: string; names: string[] }[] =
    exp.type === 'fields' ? exp.fields.map((f) => ({ path: f.path, names: namesOf(f) }))
      : exp.type === 'new_item' || exp.type === 'gate' ? [...exp.fields, ...exp.nested.flatMap((n) => n.fields)].map((f) => ({ path: `${exp.group_path}[].${f.id}`, names: namesOf(f) }))
        : [];
  for (const l of local) if (l.names.some((n) => has(t, n))) return { path: l.path };
  const c = mentionCatalogField(req, t);
  return c ? { path: c.path } : undefined;
}

function findSection(req: InterpretRequest, t: string): string | undefined {
  return req.sections.find((s) => [s.label, ...s.aliases].some((n) => has(t, n)))?.id;
}

function findGotoTarget(req: InterpretRequest, rest: string): string | undefined {
  const sec = findSection(req, rest);
  if (sec) return `@${sec}`;
  const g = req.catalog.find((c) => c.kind !== 'field' && !c.path.includes('[]') && namesOf(c).some((n) => has(rest, n)));
  return g?.path;
}
