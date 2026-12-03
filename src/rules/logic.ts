import jsonLogic from 'json-logic-js';

type Obj = Record<string, unknown>;

function parseDate(v: unknown): Date | null {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return null;
  const d = new Date(`${v}T00:00:00Z`);
  return Number.isNaN(d.getTime()) ? null : d;
}

export function todayISO(): string {
  return new Date().toISOString().slice(0, 10);
}

jsonLogic.add_operation('today', () => todayISO());
jsonLogic.add_operation('years_since', (v: unknown) => {
  const d = parseDate(v);
  if (!d) return null;
  const now = new Date();
  let years = now.getUTCFullYear() - d.getUTCFullYear();
  const m = now.getUTCMonth() - d.getUTCMonth();
  if (m < 0 || (m === 0 && now.getUTCDate() < d.getUTCDate())) years--;
  return years;
});

export function evalLogic(logic: unknown, data: Obj): unknown {
  try {
    return jsonLogic.apply(logic as never, data);
  } catch {
    return null;
  }
}

/** Absent logic means "true" (always visible / no extra rule). */
export function holds(logic: unknown, data: Obj): boolean {
  if (logic === undefined || logic === null) return true;
  return jsonLogic.truthy(evalLogic(logic, data));
}

/**
 * Builds the rule context for a node whose container chain is `chain`
 * (chain[0] = root values, last = immediate container: group object or repeatable item).
 */
export function scopeFor(chain: Obj[]): Obj {
  const root = chain[0] ?? {};
  const item = chain[chain.length - 1] ?? root;
  const parent = chain.length >= 2 ? chain[chain.length - 2] : root;
  return { ...root, $root: root, $item: item, $parent: parent };
}

const SCOPED_OPS = new Set(['some', 'all', 'none', 'filter', 'map', 'reduce']);

/** Var names referenced at the outer scope (vars inside some/all/... bodies are element-scoped). */
export function collectVars(logic: unknown, out: string[] = [], elementScoped: string[] = []): string[] {
  if (Array.isArray(logic)) {
    for (const l of logic) collectVars(l, out, elementScoped);
    return out;
  }
  if (!logic || typeof logic !== 'object') return out;
  for (const [op, raw] of Object.entries(logic as Obj)) {
    const args = Array.isArray(raw) ? raw : [raw];
    if (op === 'var') {
      const name = args[0];
      if (typeof name === 'string' && name !== '') out.push(name);
      continue;
    }
    if (SCOPED_OPS.has(op)) {
      collectVars(args[0], out, elementScoped);
      for (const a of args.slice(1)) collectVars(a, elementScoped, elementScoped);
      continue;
    }
    collectVars(args, out, elementScoped);
  }
  return out;
}
