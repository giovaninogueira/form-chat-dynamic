import { nanoid } from 'nanoid';
import type { LoadedSchema } from '../schema/loader';
import type { SchemaNode } from '../schema/types';
import { validateField } from '../validators/field';
import { collectPending, reconcile, type Discarded, type Pending } from './evaluate';
import { formatPath, isObj, locate, schemaPathOf, startsWithPath, toInternal, toReadable, type Item, type Obj, type Seg } from './paths';
import { describePath, isPathVisible, itemTrail } from './tree';
import type { Op, SessionState, Violation } from './types';

export type OpErrorCode = 'invalid_path' | 'not_visible' | 'locked' | 'computed' | 'invalid_value' | 'limit' | 'min_items' | 'wrong_kind';

export interface OpResult {
  op: Op;
  ok: boolean;
  /** Internal path the result refers to (for nested add_item values, the field path). */
  path?: string;
  label?: string;
  code?: OpErrorCode;
  error?: string;
}

export interface ApplyResult {
  results: OpResult[];
  discarded: Discarded[];
  removed: string[];
  notices: string[];
  changed: boolean;
  newViolations: Violation[];
  pending: Pending[];
}

const MAX_SNAPSHOTS = 30;
const now = () => new Date().toISOString();

export function snapshot(state: SessionState, reason: string) {
  state.snapshots.push({ id: nanoid(6), ts: now(), reason, values: structuredClone(state.values), groups: structuredClone(state.groups) });
  if (state.snapshots.length > MAX_SNAPSHOTS) state.snapshots.shift();
}

/**
 * The single entry point for mutating form values. Validates each op, records history,
 * re-evaluates the whole tree (dropping values that stopped applying) and returns what is
 * still pending. Invalid ops are rejected individually; valid ones are kept (partial apply).
 */
export function applyOps(
  schema: LoadedSchema,
  state: SessionState,
  ops: Op[],
  opts: { source?: 'user' | 'system'; reason?: string } = {},
): ApplyResult {
  const source = opts.source ?? 'user';
  const before = { values: structuredClone(state.values), groups: structuredClone(state.groups) };
  const violationKeys = new Set(state.violations.filter((v) => v.effective).map((v) => `${v.group}|${v.rule}`));
  const results: OpResult[] = [];
  const removed: string[] = [];
  const ctx: Ctx = { schema, state, source, results, removed };

  // Ops may arrive in any order ("percentual 10 e contrato comissão"): retry ones that were
  // blocked only because a sibling decision had not been applied yet.
  let queue = ops;
  for (let pass = 0; pass < 2 && queue.length; pass++) {
    const retry: Op[] = [];
    for (const op of queue) {
      const r = applyOne(ctx, op);
      if (r && r.code === 'not_visible' && pass === 0 && ops.length > 1) retry.push(op);
      else if (r) results.push(r);
    }
    queue = retry;
  }

  const changed = JSON.stringify(before) !== JSON.stringify({ values: state.values, groups: state.groups });
  const { discarded, notices } = reconcile(schema, state);
  for (const d of discarded) {
    state.history.push({ path: d.path, old: d.display, new: null, ts: now(), source: 'system' });
  }
  if (changed) {
    state.snapshots.push({ id: nanoid(6), ts: now(), reason: opts.reason ?? humanReason(results, removed) ?? describeOps(ops), values: before.values, groups: before.groups });
    if (state.snapshots.length > MAX_SNAPSHOTS) state.snapshots.shift();
  }
  const newViolations = state.violations.filter((v) => v.effective && !violationKeys.has(`${v.group}|${v.rule}`));
  return { results, discarded, removed, notices, changed, newViolations, pending: collectPending(schema, state) };
}

interface Ctx { schema: LoadedSchema; state: SessionState; source: 'user' | 'system'; results: OpResult[]; removed: string[] }

const fail = (op: Op, code: OpErrorCode, error: string, path?: string, label?: string): OpResult => ({ op, ok: false, code, error, path, label });

/** Returns the op's own result; nested results (add_item values) are pushed directly. */
function applyOne(ctx: Ctx, op: Op): OpResult | null {
  const { schema, state } = ctx;
  const segs = toInternal(state.values, op.path);
  if (!segs || !segs.length) return fail(op, 'invalid_path', `não encontrei "${op.path}"`);
  const node = schema.nodes.get(schemaPathOf(segs))?.node;
  if (!node) return fail(op, 'invalid_path', `"${op.path}" não existe no formulário`);
  const path = formatPath(segs);
  const label = describePath(schema, state.values, segs);

  switch (op.op) {
    case 'set': {
      if (node.kind !== 'field') return fail(op, 'wrong_kind', `${label} não é um campo`, path, label);
      return setField(ctx, op, segs, op.value) ?? { op, ok: true, path, label };
    }
    case 'add_item': {
      if (node.kind !== 'repeatable_group' || !('key' in segs[segs.length - 1])) return fail(op, 'wrong_kind', `${label} não é uma lista`, path, label);
      if (!isPathVisible(schema, state.values, segs)) return fail(op, 'not_visible', `${node.label} não se aplica com as respostas atuais`, path, label);
      const loc = locate(state.values, segs, true)!;
      const holder = loc.holder as Obj;
      const arr = (holder[node.id] ??= []) as Item[];
      if (arr.length >= node.max_items) return fail(op, 'limit', `o limite de ${node.max_items} em ${node.label} já foi atingido`, path, label);
      const item: Item = { _id: nanoid(8) };
      arr.push(item);
      state.groups[path] = { status: 'open' };
      const itemSegs: Seg[] = [...segs, { id: item._id }];
      fillItem(ctx, op, node.fields, schemaPathOf(segs), item, itemSegs, op.values ?? {});
      ctx.state.history.push({ path: formatPath(itemSegs), old: null, new: '(novo item)', ts: now(), source: ctx.source });
      return { op, ok: true, path: formatPath(itemSegs), label: describePath(schema, state.values, itemSegs) };
    }
    case 'remove_item': {
      const last = segs[segs.length - 1];
      if (!('id' in last)) return fail(op, 'wrong_kind', `${label} não é um item`, path, label);
      const loc = locate(state.values, segs)!;
      const arr = loc.holder as Item[];
      const trail = itemTrail(schema, state.values, segs);
      state.history.push({ path, old: structuredClone(arr[loc.key as number]), new: null, ts: now(), source: ctx.source });
      arr.splice(loc.key as number, 1);
      for (const k of Object.keys(state.groups)) if (startsWithPath(k, path)) delete state.groups[k];
      ctx.removed.push(trail);
      return { op, ok: true, path, label: trail };
    }
    case 'reopen':
    case 'close': {
      if (node.kind !== 'repeatable_group' || !('key' in segs[segs.length - 1])) return fail(op, 'wrong_kind', `${label} não é uma lista`, path, label);
      if (!isPathVisible(schema, state.values, segs)) return fail(op, 'not_visible', `${node.label} não se aplica com as respostas atuais`, path, label);
      const loc = locate(state.values, segs, true)!;
      const count = ((loc.holder as Obj)[node.id] as unknown[] | undefined)?.length ?? 0;
      if (op.op === 'close' && count < node.min_items) {
        return fail(op, 'min_items', `${node.label} precisa de pelo menos ${node.min_items} item(ns)`, path, label);
      }
      if (op.op === 'reopen' && count >= node.max_items) return fail(op, 'limit', `${node.label} já está no limite de ${node.max_items}`, path, label);
      state.groups[path] = { status: op.op === 'close' ? 'closed' : 'open' };
      return { op, ok: true, path, label };
    }
  }
}

function setField(ctx: Ctx, op: Op, segs: Seg[], raw: unknown): OpResult | null {
  const { schema, state } = ctx;
  const node = schema.nodes.get(schemaPathOf(segs))!.node;
  const path = formatPath(segs);
  const label = describePath(schema, state.values, segs);
  if (node.kind !== 'field') return fail(op, 'wrong_kind', `${label} não é um campo`, path, label);
  if (node.locked) return fail(op, 'locked', `${node.label} é preenchido pelo sistema e não pode ser alterado`, path, label);
  if (node.computed) return fail(op, 'computed', `${node.label} é calculado automaticamente`, path, label);
  if (!isPathVisible(schema, state.values, segs)) return fail(op, 'not_visible', `${node.label} não se aplica com as respostas atuais`, path, label);
  const loc = locate(state.values, segs, true);
  if (!loc) return fail(op, 'invalid_path', `não encontrei "${op.path}"`, path, label);
  const holder = loc.holder as Obj;
  const old = holder[node.id];
  if (raw === null) {
    delete holder[node.id];
    state.history.push({ path, old, new: null, ts: now(), source: ctx.source });
    return null;
  }
  const r = validateField(node, raw, loc.chain);
  if (!r.ok) return fail(op, 'invalid_value', r.error, path, label);
  holder[node.id] = r.value;
  if (r.derived) Object.assign(holder, r.derived);
  state.history.push({ path, old, new: r.value, ts: now(), source: ctx.source });
  return null;
}

/** Applies a nested add_item payload in schema order (so decisions land before dependent fields). */
function fillItem(ctx: Ctx, op: Op, nodes: SchemaNode[], schemaPath: string, container: Obj, segs: Seg[], values: Obj) {
  const known = new Set(nodes.map((n) => n.id));
  for (const key of Object.keys(values)) {
    if (!known.has(key) && key !== '_id') {
      ctx.results.push(fail(op, 'invalid_path', `campo desconhecido "${key}" em ${schemaPath}`, formatPath(segs)));
    }
  }
  for (const node of nodes) {
    if (!(node.id in values)) continue;
    const v = values[node.id];
    const childSegs: Seg[] = [...segs, { key: node.id }];
    if (node.kind === 'field') {
      const r = setField(ctx, op, childSegs, v);
      if (r) ctx.results.push(r);
    } else if (node.kind === 'group') {
      if (isObj(v)) {
        container[node.id] ??= {};
        fillItem(ctx, op, node.children, `${schemaPath}.${node.id}`, container[node.id] as Obj, childSegs, v);
      }
    } else {
      const list = Array.isArray(v) ? v : [v];
      for (const sub of list) {
        const r = applyOne(ctx, { op: 'add_item', path: formatPath(childSegs), values: isObj(sub) ? sub : {} });
        if (r && !r.ok) ctx.results.push(r);
      }
    }
  }
}

/** Human description of what an apply changed, used by undo ("desfiz a alteração de ..."). */
function humanReason(results: OpResult[], removed: string[]): string | undefined {
  if (removed.length) return `remoção de ${removed.join(', ')}`;
  const labels = results.filter((r) => r.ok && r.op.op === 'set' && r.label).map((r) => r.label!);
  const added = results.filter((r) => r.ok && r.op.op === 'add_item' && r.label).map((r) => r.label!);
  if (added.length) return `inclusão de ${added.join(', ')}`;
  return labels.length ? `alteração de ${labels.join(', ')}` : undefined;
}

export function describeOps(ops: Op[]): string {
  return ops.map((o) => `${o.op} ${o.path}`).join(', ');
}

/** Dry run on a copy: what would be discarded/removed and what would become pending. */
export function previewOps(schema: LoadedSchema, state: SessionState, ops: Op[]) {
  const copy: SessionState = structuredClone(state);
  copy.pending = undefined;
  const beforePending = new Set(collectPending(schema, copy).map((p) => p.path));
  const res = applyOps(schema, copy, ops);
  const created = res.pending
    .filter((p) => !beforePending.has(p.path))
    .map((p) => {
      const segs = toInternal(copy.values, p.path) ?? [];
      return p.type === 'field' ? describePath(schema, copy.values, segs) : p.node.label + (itemTrail(schema, copy.values, segs) ? ` (${itemTrail(schema, copy.values, segs)})` : '');
    });
  return { ...res, created, readable: (p: string) => toReadable(copy.values, p) };
}

export function undo(schema: LoadedSchema, state: SessionState): string | null {
  const snap = state.snapshots.pop();
  if (!snap) return null;
  state.history.push({ path: '', old: '(estado atual)', new: `(restaurado: ${snap.reason})`, ts: now(), source: 'undo' });
  state.values = snap.values;
  state.groups = snap.groups;
  reconcile(schema, state);
  return snap.reason;
}
