import { evalLogic, holds, scopeFor } from '../rules/logic';
import type { LoadedSchema } from '../schema/loader';
import type { FieldNode, GroupRule, RepeatableGroupNode } from '../schema/types';
import { validateField } from '../validators/field';
import { customGroupRules } from '../validators/registry';
import { formatPath, isEmptyValue, isObj, parsePath, toReadable, type Item, type Obj, type Seg } from './paths';
import { describePath, formatValue, itemTrail, walk } from './tree';
import type { SessionState, Violation } from './types';

export interface Discarded { path: string; readable: string; label: string; display: string }

export type Pending =
  | { type: 'field'; path: string; container: string; node: FieldNode; reason: 'missing' | 'invalid'; error?: string }
  | { type: 'new_item'; path: string; node: RepeatableGroupNode }
  | { type: 'gate'; path: string; node: RepeatableGroupNode }
  | { type: 'violation'; path: string; node: RepeatableGroupNode; violations: Violation[] };

/**
 * Re-evaluates the whole tree after any change:
 *  1. drops values of nodes that stopped applying (to fixpoint — a drop can hide other nodes),
 *  2. keeps group open/closed state consistent with existing instances and min/max,
 *  3. recomputes derived (computed) fields, per-field status and errors,
 *  4. recomputes group-rule violations.
 */
export function reconcile(schema: LoadedSchema, state: SessionState): { discarded: Discarded[]; notices: string[] } {
  const discarded: Discarded[] = [];
  const notices: string[] = [];
  const values = state.values;

  for (let changed = true; changed;) {
    changed = false;
    walk(schema, values, (v) => {
      if (v.visible || !v.real) return;
      const cur = v.container[v.node.id];
      if (cur === undefined) return false;
      if (!isEmptyValue(cur)) {
        discarded.push({
          path: formatPath(v.segs),
          readable: toReadable(values, v.segs) ?? formatPath(v.segs),
          label: describePath(schema, values, v.segs),
          display: v.node.kind === 'field' ? formatValue(v.node, cur) : v.node.kind === 'repeatable_group' ? `${(cur as unknown[]).length} item(ns)` : 'bloco',
        });
      }
      delete v.container[v.node.id];
      changed = true;
      return false;
    });
  }

  // Groups: one entry per existing visible repeatable instance.
  const live = new Set<string>();
  walk(schema, values, (v) => {
    if (!v.visible) return false;
    if (v.node.kind !== 'repeatable_group') return;
    const p = formatPath(v.segs);
    live.add(p);
    const count = Array.isArray(v.container[v.node.id]) ? (v.container[v.node.id] as unknown[]).length : 0;
    const g = (state.groups[p] ??= { status: 'open' });
    if (g.status === 'closed' && count < v.node.min_items) g.status = 'open';
    if (g.status === 'open' && count >= v.node.max_items) {
      g.status = 'closed';
      notices.push(`Chegamos ao limite de ${v.node.max_items} em "${describePath(schema, values, v.segs)}"; fechei essa lista.`);
    }
  });
  for (const p of Object.keys(state.groups)) if (!live.has(p)) delete state.groups[p];

  // Computed fields are always re-derived from their sources.
  walk(schema, values, (v) => {
    if (v.node.kind === 'field' && v.node.computed && v.real) delete v.container[v.node.id];
  });
  state.status = {};
  state.errors = {};
  walk(schema, values, (v) => {
    if (!v.visible) return false;
    if (v.node.kind !== 'field' || v.node.computed) return;
    const p = formatPath(v.segs);
    const value = v.container[v.node.id];
    if (isEmptyValue(value)) {
      state.status[p] = 'empty';
      return;
    }
    const r = validateField(v.node, value, [...v.chain]);
    if (r.ok) {
      state.status[p] = 'filled';
      if (r.derived && v.real) Object.assign(v.container, r.derived);
    } else {
      state.status[p] = 'invalid';
      state.errors[p] = r.error;
    }
  });
  if (state.pending?.kind === 'confirm_ops') {
    for (const op of state.pending.ops) {
      const segs = parsePath(op.path);
      if (segs) state.status[formatPath(segs)] = 'pending_confirmation';
    }
  }

  state.violations = computeViolations(schema, state);

  for (const p of collectPending(schema, state)) {
    for (const path of ancestorItems(p.path)) state.status[path] = 'partial';
  }
  walk(schema, values, (v) => {
    if (!v.visible) return false;
    if (v.node.kind !== 'repeatable_group') return;
    const p = formatPath(v.segs);
    const arr = (v.container[v.node.id] as Item[] | undefined) ?? [];
    for (const it of arr) state.status[`${p}[#${it._id}]`] ??= 'filled';
    const anyPartial = Object.entries(state.status).some(([k, s]) => k.startsWith(`${p}[`) && s === 'partial');
    state.status[p] = arr.length === 0 ? 'empty' : anyPartial || state.groups[p]?.status === 'open' ? 'partial' : 'filled';
  });

  return { discarded, notices };
}

function ancestorItems(path: string): string[] {
  const segs = parsePath(path) ?? [];
  return segs.flatMap((s, i) => ('id' in s && i < segs.length - 1 ? [formatPath(segs.slice(0, i + 1))] : []));
}

// ---------- group rules ----------

function ruleEntries(items: Item[], base: string, rel?: string): { obj: Item; path: string }[] {
  const mine = items.map((it) => ({ obj: it, path: `${base}[#${it._id}]` }));
  if (!rel) return mine;
  const [head, ...rest] = rel.split('.');
  const key = head.replace(/\[\*\]$/, '');
  return mine.flatMap((e) => ruleEntries(Array.isArray(e.obj[key]) ? (e.obj[key] as Item[]) : [], `${e.path}.${key}`, rest.join('.') || undefined));
}

const defaultCheck = (r: GroupRule) => r.check ?? (r.type === 'unique' || r.type === 'sum_lte' ? 'always' : 'on_close');

export function computeViolations(schema: LoadedSchema, state: SessionState): Violation[] {
  const out: Violation[] = [];
  const values = state.values;
  walk(schema, values, (v) => {
    if (!v.visible) return false;
    if (v.node.kind !== 'repeatable_group' || !v.node.group_rules?.length) return;
    const groupPath = formatPath(v.segs);
    const items = (v.container[v.node.id] as Item[] | undefined) ?? [];
    if (!items.length) return;
    const closed = state.groups[groupPath]?.status === 'closed';
    const scope = scopeFor(v.chain);
    const labels = (paths: string[]) => paths.map((p) => itemTrail(schema, values, parsePath(p)!)).join('; ');
    for (const rule of v.node.group_rules) {
      const entries = ruleEntries(items, groupPath, rule.items);
      let involved: string[] | null = null;
      let detail = '';
      if (rule.type === 'unique') {
        const seen = new Map<string, string[]>();
        for (const e of entries) {
          const parts = rule.key!.map((k) => e.obj[k]);
          if (parts.some(isEmptyValue)) continue;
          const key = parts.map((p) => String(p).toLowerCase()).join('|');
          seen.set(key, [...(seen.get(key) ?? []), e.path]);
        }
        const dups = [...seen.values()].filter((l) => l.length > 1).flat();
        if (dups.length) involved = dups;
      } else if (rule.type === 'sum_lte') {
        const max = evalLogic(rule.max, scope);
        const withValue = entries.filter((e) => typeof e.obj[rule.field!] === 'number');
        const sum = withValue.reduce((a, e) => a + (e.obj[rule.field!] as number), 0);
        if (typeof max === 'number' && sum > max) {
          involved = withValue.map((e) => e.path);
          detail = `soma ${sum.toLocaleString('pt-BR')} > limite ${max.toLocaleString('pt-BR')}`;
        }
      } else if (rule.type === 'min_count_where') {
        if (rule.when === undefined || holds(rule.when, scope)) {
          const count = entries.filter((e) => holds(rule.where, { ...e.obj, $item: e.obj, $root: values, $parent: v.container })).length;
          if (count < (rule.min ?? 1)) involved = [];
        }
      } else {
        const r = customGroupRules[rule.fn!](entries.map((e) => e.obj), { args: rule.args ?? {}, root: values, container: v.container });
        if (r) {
          involved = r.items.map((i) => entries[i].path);
          detail = r.detail ?? '';
        }
      }
      if (involved) {
        const msg = [rule.message, detail && `(${detail})`, involved.length ? `Itens envolvidos: ${labels(involved)}.` : ''].filter(Boolean).join(' ');
        out.push({ group: groupPath, rule: rule.id, message: msg, items: involved, effective: defaultCheck(rule) === 'always' || closed });
      }
    }
  });
  return out;
}

// ---------- pending (what still needs the user) ----------

/** Everything still missing, in depth-first schema order. Partial items come before their group's gate. */
export function collectPending(schema: LoadedSchema, state: SessionState): Pending[] {
  const out: Pending[] = [];
  const rec = (containerPath: string, container: Obj, segs: Seg[], chain: Obj[]) => {
    for (const node of schema.children(containerPath)) {
      if (!holds(node.visible_if, scopeFor(chain))) continue;
      const schemaPath = containerPath ? `${containerPath}.${node.id}` : node.id;
      const nodeSegs = [...segs, { key: node.id }];
      const p = formatPath(nodeSegs);
      if (node.kind === 'field') {
        if (node.computed) continue;
        const status = state.status[p];
        if (status === 'invalid') {
          out.push({ type: 'field', path: p, container: formatPath(segs), node, reason: 'invalid', error: state.errors[p] });
        } else if (status !== 'filled' && status !== 'pending_confirmation') {
          const required = node.required === true || (node.required_if !== undefined && holds(node.required_if, scopeFor(chain)));
          if (required) out.push({ type: 'field', path: p, container: formatPath(segs), node, reason: 'missing' });
        }
      } else if (node.kind === 'group') {
        const obj = isObj(container[node.id]) ? (container[node.id] as Obj) : {};
        rec(schemaPath, obj, nodeSegs, [...chain, obj]);
      } else {
        const items = Array.isArray(container[node.id]) ? (container[node.id] as Item[]) : [];
        for (const it of items) rec(schemaPath, it, [...nodeSegs, { id: it._id }], [...chain, it]);
        const vs = state.violations.filter((x) => x.group === p && x.effective);
        if (vs.length) out.push({ type: 'violation', path: p, node, violations: vs });
        else if (items.length < node.min_items) out.push({ type: 'new_item', path: p, node });
        else if (state.groups[p]?.status !== 'closed' && items.length < node.max_items) out.push({ type: 'gate', path: p, node });
      }
    }
  };
  rec('', state.values, [], [state.values]);
  return out;
}
