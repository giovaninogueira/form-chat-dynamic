import { holds, scopeFor } from '../rules/logic';
import type { LoadedSchema } from '../schema/loader';
import type { FieldNode, RepeatableGroupNode, SchemaNode } from '../schema/types';
import { formatCNPJ, formatCPF } from '../validators/documents';
import { formatMoney } from '../validators/types';
import { formatPath, getAt, isObj, schemaPathOf, type Item, type Obj, type Seg } from './paths';

export interface Visit {
  node: SchemaNode;
  schemaPath: string;
  segs: Seg[];
  /** Containers from root to the node's container. */
  chain: Obj[];
  container: Obj;
  /** False when the container is a placeholder for a group object that does not exist yet. */
  real: boolean;
  visible: boolean;
}

const join = (a: string, b: string) => (a ? `${a}.${b}` : b);

/** Depth-first walk in schema order. Returning false from `cb` skips the node's children. */
export function walk(schema: LoadedSchema, values: Obj, cb: (v: Visit) => boolean | void): void {
  const rec = (containerPath: string, container: Obj, segs: Seg[], chain: Obj[], parentVisible: boolean, real: boolean) => {
    for (const node of schema.children(containerPath)) {
      const schemaPath = join(containerPath, node.id);
      const nodeSegs = [...segs, { key: node.id }];
      const visible = parentVisible && holds(node.visible_if, scopeFor(chain));
      if (cb({ node, schemaPath, segs: nodeSegs, chain, container, real, visible }) === false) continue;
      if (node.kind === 'group') {
        const child = container[node.id];
        const obj = isObj(child) ? child : {};
        rec(schemaPath, obj, nodeSegs, [...chain, obj], visible, real && isObj(child));
      } else if (node.kind === 'repeatable_group') {
        const arr = Array.isArray(container[node.id]) ? (container[node.id] as Item[]) : [];
        for (const item of arr) rec(schemaPath, item, [...nodeSegs, { id: item._id }], [...chain, item], visible, real);
      }
    }
  };
  rec('', values, [], [values], true, true);
}

/** Visibility of a node, including all its ancestors. */
export function isPathVisible(schema: LoadedSchema, values: Obj, segs: Seg[]): boolean {
  let chain: Obj[] = [values];
  let container: Obj = values;
  let schemaPath = '';
  for (let i = 0; i < segs.length; i++) {
    const s = segs[i];
    if (!('key' in s)) return false;
    schemaPath = join(schemaPath, s.key);
    const node = schema.nodes.get(schemaPath)?.node;
    if (!node || !holds(node.visible_if, scopeFor(chain))) return false;
    if (node.kind === 'group') {
      const child = container[s.key];
      container = isObj(child) ? child : {};
      chain = [...chain, container];
    } else if (node.kind === 'repeatable_group') {
      const next = segs[i + 1];
      if (!next) return true;
      const arr = Array.isArray(container[s.key]) ? (container[s.key] as Item[]) : [];
      const item = 'id' in next ? arr.find((it) => it._id === next.id) : 'index' in next ? arr[next.index] : undefined;
      if (!item) return false;
      container = item;
      chain = [...chain, item];
      i++;
    }
  }
  return true;
}

export function nodeAt(schema: LoadedSchema, segs: Seg[]): SchemaNode | undefined {
  return schema.nodes.get(schemaPathOf(segs))?.node;
}

export function formatValue(field: FieldNode, value: unknown): string {
  if (value === undefined || value === null || value === '') return '—';
  const one = (type: string, v: unknown): string => {
    switch (type) {
      case 'money': return formatMoney(Number(v));
      case 'boolean': return v ? 'Sim' : 'Não';
      case 'enum': return field.options?.find((o) => o.value === v)?.label ?? String(v);
      case 'date': return String(v).split('-').reverse().join('/');
      case 'cpf': return formatCPF(String(v));
      case 'cnpj': return formatCNPJ(String(v));
      case 'number': return Number(v).toLocaleString('pt-BR');
      default: return String(v);
    }
  };
  if (field.type === 'array' && Array.isArray(value)) return value.map((v) => one(field.item_type ?? 'string', v)).join(', ');
  return one(field.type, value);
}

/** Label of a single item from its item_label template, e.g. "instagram @joao". */
export function itemLabel(schema: LoadedSchema, values: Obj, itemSegs: Seg[]): string {
  const node = nodeAt(schema, itemSegs) as RepeatableGroupNode | undefined;
  const item = getAt(values, itemSegs) as Item | undefined;
  if (!node || !item) return '?';
  const text = node.item_label.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_, f: string) => {
    const field = schema.nodes.get(`${schemaPathOf(itemSegs)}.${f}`)?.node;
    const v = item[f];
    return field?.kind === 'field' && v !== undefined && v !== null ? formatValue(field, v) : '';
  }).replace(/\s+/g, ' ').trim();
  if (text) return text;
  const arr = getAt(values, itemSegs.slice(0, -1)) as Item[];
  return `${node.item_name} ${arr.indexOf(item) + 1}`;
}

/** "João › instagram @joao" for any path inside items. */
export function itemTrail(schema: LoadedSchema, values: Obj, segs: Seg[]): string {
  const parts: string[] = [];
  segs.forEach((s, i) => {
    if (!('key' in s)) parts.push(itemLabel(schema, values, segs.slice(0, i + 1)));
  });
  return parts.join(' › ');
}

export function describePath(schema: LoadedSchema, values: Obj, segs: Seg[]): string {
  const node = nodeAt(schema, segs);
  const last = segs[segs.length - 1];
  const trail = itemTrail(schema, values, segs);
  if (last && !('key' in last)) return `${(node as RepeatableGroupNode).item_name} ${trail}`;
  const label = node ? node.label : formatPath(segs);
  return trail ? `${label} (${trail})` : label;
}

export function renderTemplate(tpl: string, container: Obj, root: Obj): string {
  return tpl.replace(/\{\{\s*([\w.$]+)\s*\}\}/g, (_, name: string) => {
    const [head, ...rest] = name.split('.');
    const base = head === '$root' ? root : container;
    const keys = head.startsWith('$') ? rest : [head, ...rest];
    let v: unknown = base;
    for (const k of keys) v = isObj(v) ? v[k] : undefined;
    return v === undefined || v === null ? '' : String(v);
  });
}
