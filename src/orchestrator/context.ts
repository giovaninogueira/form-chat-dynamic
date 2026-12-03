import type { CatalogEntry, Expecting, FieldBrief, InterpretRequest, ItemSpec } from '../llm/types';
import type { LoadedSchema } from '../schema/loader';
import type { FieldNode, RepeatableGroupNode } from '../schema/types';
import { collectPending, type Pending } from '../state/evaluate';
import { formatPath, parsePath, toReadable, type Item } from '../state/paths';
import { describePath, itemLabel, itemTrail, walk } from '../state/tree';
import type { SessionState } from '../state/types';
import { inFrame, type Ask } from './nav';

const catalogCache = new WeakMap<LoadedSchema, CatalogEntry[]>();

/** Schema-only catalog (no values): template paths with "[]" for repeatable segments. */
export function catalog(schema: LoadedSchema): CatalogEntry[] {
  const cached = catalogCache.get(schema);
  if (cached) return cached;
  const out: CatalogEntry[] = [];
  for (const info of schema.nodes.values()) {
    const n = info.node;
    if (n.kind === 'field' && n.computed) continue;
    const parts = info.path.split('.');
    const tpl = parts.map((_, i) => {
      const p = parts.slice(0, i + 1).join('.');
      return schema.nodes.get(p)?.node.kind === 'repeatable_group' && i < parts.length - 1 ? `${parts[i]}[]` : parts[i];
    }).join('.');
    out.push({
      path: tpl,
      id: n.id,
      label: n.label,
      kind: n.kind,
      type: n.kind === 'field' ? n.type : undefined,
      aliases: n.aliases ?? [],
      options: n.kind === 'field' ? n.options : undefined,
      item_name: n.kind === 'repeatable_group' ? n.item_name : undefined,
    });
  }
  catalogCache.set(schema, out);
  return out;
}

export function itemIndex(schema: LoadedSchema, state: SessionState): InterpretRequest['index'] {
  const out: InterpretRequest['index'] = [];
  walk(schema, state.values, (v) => {
    if (!v.visible) return false;
    if (v.node.kind !== 'repeatable_group') return;
    for (const it of (v.container[v.node.id] as Item[] | undefined) ?? []) {
      const segs = [...v.segs, { id: it._id }];
      out.push({ path: toReadable(state.values, segs)!, label: itemTrail(schema, state.values, segs), name: itemLabel(schema, state.values, segs) });
    }
  });
  return out;
}

export function fieldBrief(node: FieldNode, path: string): FieldBrief {
  return {
    path, id: node.id, label: node.label, type: node.type, item_type: node.item_type,
    options: node.options, aliases: node.aliases ?? [], required: node.required === true,
  };
}

export function itemSpec(schema: LoadedSchema, state: SessionState, p: Extract<Pending, { node: RepeatableGroupNode }>): ItemSpec {
  const node = p.node;
  const fields = node.fields.filter((f): f is FieldNode => f.kind === 'field' && !f.computed);
  const count = (collectGroupItems(state, p.path) ?? []).length;
  return {
    group_path: toReadable(state.values, p.path) ?? p.path,
    item_name: node.item_name,
    count,
    fields: fields.map((f) => fieldBrief(f, f.id)),
    nested: node.fields
      .filter((f): f is RepeatableGroupNode => f.kind === 'repeatable_group')
      .map((g) => ({ id: g.id, item_name: g.item_name, fields: g.fields.filter((f): f is FieldNode => f.kind === 'field' && !f.computed).map((f) => fieldBrief(f, f.id)) })),
  };
}

function collectGroupItems(state: SessionState, path: string): Item[] | undefined {
  const segs = parsePath(path);
  if (!segs) return undefined;
  let cur: unknown = state.values;
  for (const s of segs) {
    if ('key' in s) cur = (cur as Record<string, unknown>)?.[s.key];
    else cur = (cur as Item[] | undefined)?.find((it) => 'id' in s && it._id === s.id);
  }
  return Array.isArray(cur) ? (cur as Item[]) : undefined;
}

export function buildExpecting(schema: LoadedSchema, state: SessionState, ask: Ask): Expecting {
  const pend = state.pending;
  if (pend?.kind === 'confirm_ops') return { type: 'confirm', summary: pend.summary };
  if (pend?.kind === 'restart') return { type: 'confirm', summary: pend.section ? `recomeçar a seção ${pend.section}` : 'recomeçar tudo' };
  if (pend?.kind === 'clarify') return { type: 'clarify', candidates: pend.candidates, original: pend.original };
  if (state.phase === 'reviewing') return { type: 'review' };
  switch (ask.type) {
    case 'fields':
      return { type: 'fields', fields: ask.items.map((p) => fieldBrief(p.node, toReadable(state.values, p.path) ?? p.path)) };
    case 'new_item':
      return { type: 'new_item', ...itemSpec(schema, state, ask.pending as never) };
    case 'gate':
      return { type: 'gate', question: ask.pending.node.ask_more, ...itemSpec(schema, state, ask.pending as never) };
    case 'violation':
      return { type: 'violation', group_path: toReadable(state.values, ask.pending.path) ?? '', message: (ask.pending as Extract<Pending, { type: 'violation' }>).violations.map((v) => v.message).join(' ') };
    default:
      return { type: 'none' };
  }
}

export function buildRequest(schema: LoadedSchema, state: SessionState, ask: Ask, message: string): InterpretRequest {
  const frame = state.stack[state.stack.length - 1];
  const pending = collectPending(schema, state)
    .filter((p) => inFrame(schema, frame, p.path))
    .slice(0, 10)
    .map((p) => ({ path: toReadable(state.values, p.path) ?? p.path, label: describePath(schema, state.values, parsePath(p.path)!), reason: p.type === 'field' ? p.reason : p.type }));
  return {
    message,
    phase: state.phase,
    frame: { path: frame.path.startsWith('@') ? frame.path : toReadable(state.values, frame.path) ?? frame.path, kind: frame.kind },
    expecting: buildExpecting(schema, state, ask),
    pending,
    index: itemIndex(schema, state),
    catalog: catalog(schema),
    sections: schema.def.sections.map((s) => ({ id: s.id, label: s.label, aliases: s.aliases ?? [] })),
    recent: (state.transcript ?? []).slice(-8),
    today: new Date().toISOString().slice(0, 10),
  };
}

export const readableFrame = (state: SessionState) => {
  const f = state.stack[state.stack.length - 1];
  return f.path.startsWith('@') ? f.path : toReadable(state.values, f.path) ?? formatPath(parsePath(f.path) ?? []);
};
