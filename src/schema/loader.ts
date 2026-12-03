import { readFileSync } from 'node:fs';
import { collectVars } from '../rules/logic';
import { crossValidators, customGroupRules } from '../validators/registry';
import {
  normalizeOption, schemaZ,
  type FieldNode, type FormSchema, type Logic, type RepeatableGroupNode, type SchemaNode, type Section,
} from './types';

export interface NodeInfo {
  node: SchemaNode;
  /** Schema path without item segments, e.g. "influenciadores.redes.url". */
  path: string;
  /** Schema path of the container ('' = root). */
  container: string;
  section: string;
}

export interface LoadedSchema {
  def: FormSchema;
  nodes: Map<string, NodeInfo>;
  /** Field paths referenced by visibility/required rules: always asked alone. */
  decisions: Set<string>;
  children(containerPath: string): SchemaNode[];
  section(id: string): Section | undefined;
}

export class SchemaError extends Error {
  constructor(public errors: string[], source = 'schema') {
    super(`${source} inválido:\n  - ${errors.join('\n  - ')}`);
  }
}

const join = (a: string, b: string) => (a ? `${a}.${b}` : b);

function childrenOf(node: SchemaNode): SchemaNode[] {
  if (node.kind === 'group') return node.children;
  if (node.kind === 'repeatable_group') return node.fields;
  return [];
}

export function loadSchemaFile(file: string): LoadedSchema {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch (e) {
    throw new SchemaError([`não foi possível ler JSON: ${(e as Error).message}`], file);
  }
  return loadSchema(raw, file);
}

export function loadSchema(raw: unknown, source = 'schema'): LoadedSchema {
  const parsed = schemaZ.safeParse(raw);
  if (!parsed.success) {
    throw new SchemaError(parsed.error.issues.map((i) => `${i.path.join('.') || '(raiz)'}: ${i.message}`), source);
  }
  const def = parsed.data as unknown as FormSchema;
  const errors: string[] = [];
  const nodes = new Map<string, NodeInfo>();
  const containerChildren = new Map<string, SchemaNode[]>([['', def.sections.flatMap((s) => s.children)]]);

  // 1. Index + per-level uniqueness + normalization.
  const sectionIds = new Set<string>();
  for (const s of def.sections) {
    if (sectionIds.has(s.id)) errors.push(`seção duplicada: ${s.id}`);
    sectionIds.add(s.id);
  }
  const walk = (list: SchemaNode[], container: string, section: string, seen: Set<string>) => {
    for (const node of list) {
      const path = join(container, node.id);
      if (seen.has(node.id)) errors.push(`id duplicado no mesmo nível: ${path}`);
      seen.add(node.id);
      if (node.kind === 'field' && node.options) {
        node.options = (node.options as unknown as Parameters<typeof normalizeOption>[0][]).map(normalizeOption);
      }
      nodes.set(path, { node, path, container, section });
      const kids = childrenOf(node);
      if (node.kind !== 'field') {
        containerChildren.set(path, kids);
        walk(kids, path, section, new Set());
      }
    }
  };
  const rootSeen = new Set<string>();
  for (const s of def.sections) walk(s.children, '', s.id, rootSeen);

  // 2. Var resolution helpers.
  const containerOf = (p: string) => nodes.get(p)?.container ?? '';
  const resolveVar = (name: string, container: string): string | null | 'value' => {
    if (name === '$value') return 'value';
    const [head, ...rest] = name.split('.');
    let base: string;
    if (head === '$root') base = '';
    else if (head === '$item') base = container;
    else if (head === '$parent') base = container === '' ? '' : containerOf(container);
    else return nodes.has(name) ? name : null;
    if (rest.length === 0) return base || null;
    const p = join(base, rest.join('.'));
    return nodes.has(p) ? p : null;
  };

  const deps = new Map<string, Set<string>>();
  const decisions = new Set<string>();
  const checkLogic = (logic: Logic, container: string, where: string, owner: string | null, allowValue = false) => {
    if (logic === undefined) return;
    for (const v of collectVars(logic)) {
      const r = resolveVar(v, container);
      if (r === 'value') {
        if (!allowValue) errors.push(`${where}: $value só é permitido em validation.rules`);
        continue;
      }
      if (!r) {
        errors.push(`${where}: referência inválida "${v}"`);
        continue;
      }
      if (owner) {
        if (r === owner || r.startsWith(`${owner}.`)) errors.push(`${where}: ciclo — a regra depende do próprio nó ("${v}")`);
        if (!deps.has(owner)) deps.set(owner, new Set());
        deps.get(owner)!.add(r);
        if (nodes.get(r)?.node.kind === 'field') decisions.add(r);
      }
    }
    checkEnumLiterals(logic, container, where);
  };

  // Literal comparisons against enum fields must use declared options.
  const checkEnumLiterals = (logic: unknown, container: string, where: string) => {
    if (!logic || typeof logic !== 'object') return;
    if (Array.isArray(logic)) return logic.forEach((l) => checkEnumLiterals(l, container, where));
    for (const [op, args] of Object.entries(logic as Record<string, unknown>)) {
      if ((op === '==' || op === '!=' || op === '===' || op === '!==' || op === 'in') && Array.isArray(args) && args.length === 2) {
        const [a, b] = args as [unknown, unknown];
        const varName = a && typeof a === 'object' && 'var' in (a as object) ? (a as { var: unknown }).var : null;
        if (typeof varName === 'string') {
          const r = resolveVar(varName, container);
          const n = r && r !== 'value' ? nodes.get(r)?.node : undefined;
          if (n?.kind === 'field' && (n.type === 'enum' || n.item_type === 'enum') && n.options) {
            const lits = Array.isArray(b) ? b : [b];
            for (const lit of lits) {
              if (typeof lit === 'string' && !n.options.some((o) => o.value === lit)) {
                errors.push(`${where}: "${lit}" não é opção de ${r}`);
              }
            }
          }
        }
      }
      checkEnumLiterals(args, container, where);
    }
  };

  // 3. Per-node semantic checks.
  for (const info of nodes.values()) {
    const { node, path, container } = info;
    checkLogic(node.visible_if, container, `${path}.visible_if`, path);
    if (node.kind === 'field') checkField(node, path, container);
    if (node.kind === 'repeatable_group') checkRepeatable(node, path, container);
  }

  function checkField(f: FieldNode, path: string, container: string) {
    checkLogic(f.required_if, container, `${path}.required_if`, path);
    for (const [i, r] of (f.validation?.rules ?? []).entries()) {
      checkLogic(r.logic, container, `${path}.validation.rules[${i}]`, null, true);
    }
    const isEnum = f.type === 'enum' || (f.type === 'array' && f.item_type === 'enum');
    if (f.type === 'array' && !f.item_type) errors.push(`${path}: campo array precisa de item_type`);
    if (f.type === 'array' && (f.item_type as string) === 'array') errors.push(`${path}: array de array não é suportado`);
    if (isEnum) {
      if (!f.options?.length) errors.push(`${path}: enum sem options`);
      const values = (f.options ?? []).map((o) => o.value);
      if (new Set(values).size !== values.length) errors.push(`${path}: options duplicadas`);
      for (const k of Object.keys(f.help?.options_explained ?? {})) {
        if (!values.includes(k)) errors.push(`${path}: help.options_explained cita opção inexistente "${k}"`);
      }
    } else if (f.options) errors.push(`${path}: options só se aplica a enum`);
    const cross = f.validation?.cross;
    const crossName = typeof cross === 'string' ? cross : cross?.name;
    if (crossName && !crossValidators[crossName]) errors.push(`${path}: validador cruzado desconhecido "${crossName}"`);
    if (f.computed && f.required) errors.push(`${path}: campo computed não pode ser required`);
  }

  function checkRepeatable(g: RepeatableGroupNode, path: string, container: string) {
    if (g.min_items > g.max_items) errors.push(`${path}: min_items > max_items`);
    for (const m of g.item_label.matchAll(/\{\{\s*([\w.]+)\s*\}\}/g)) {
      if (!nodes.has(join(path, m[1]))) errors.push(`${path}.item_label: campo inexistente "${m[1]}"`);
    }
    for (const m of [...g.ask_more.matchAll(/\{\{\s*([\w.$]+)\s*\}\}/g), ...(g.ask_first ?? '').matchAll(/\{\{\s*([\w.$]+)\s*\}\}/g)]) {
      const name = m[1].startsWith('$') ? m[1] : `$item.${m[1]}`;
      if (!resolveVar(name, container)) errors.push(`${path}.ask_more: referência inválida "${m[1]}"`);
    }
    for (const rule of g.group_rules ?? []) {
      const where = `${path}.group_rules.${rule.id}`;
      checkLogic(rule.max, container, where, null);
      checkLogic(rule.when, container, where, null);
      // `where` runs against each item: plain vars are item fields.
      for (const v of collectVars(rule.where)) {
        const ok = v.startsWith('$') ? resolveVar(v, path) : nodes.has(join(path, v));
        if (!ok) errors.push(`${where}.where: referência inválida "${v}"`);
      }
      const itemsBase = rule.items ? join(path, rule.items.replace(/\[\*\]/g, '')) : path;
      if (rule.items && nodes.get(itemsBase)?.node.kind !== 'repeatable_group') {
        errors.push(`${where}: items "${rule.items}" não aponta para um grupo repetível`);
      }
      for (const k of rule.key ?? []) if (!nodes.has(join(itemsBase, k))) errors.push(`${where}: key inexistente "${k}"`);
      if (rule.field && !nodes.has(join(itemsBase, rule.field))) errors.push(`${where}: field inexistente "${rule.field}"`);
      if (rule.type === 'unique' && !rule.key?.length) errors.push(`${where}: unique exige key`);
      if (rule.type === 'sum_lte' && (!rule.field || rule.max === undefined)) errors.push(`${where}: sum_lte exige field e max`);
      if (rule.type === 'min_count_where' && rule.where === undefined) errors.push(`${where}: min_count_where exige where`);
      if (rule.type === 'custom' && (!rule.fn || !customGroupRules[rule.fn])) errors.push(`${where}: função custom desconhecida "${rule.fn}"`);
    }
  }

  // 4. Cycle detection across visibility/required dependencies.
  const color = new Map<string, number>();
  const visit = (p: string, trail: string[]): void => {
    color.set(p, 1);
    for (const d of deps.get(p) ?? []) {
      if (color.get(d) === 1) errors.push(`ciclo de dependência: ${[...trail, p, d].join(' -> ')}`);
      else if (!color.get(d)) visit(d, [...trail, p]);
    }
    color.set(p, 2);
  };
  for (const p of deps.keys()) if (!color.get(p)) visit(p, []);

  for (const info of nodes.values()) {
    if (info.node.kind === 'field' && info.node.decision) decisions.add(info.path);
  }

  if (errors.length) throw new SchemaError(errors, source);
  return {
    def,
    nodes,
    decisions,
    children: (p) => containerChildren.get(p) ?? [],
    section: (id) => def.sections.find((s) => s.id === id),
  };
}
