import { describe, expect, it } from 'vitest';
import { loadExampleSchemas } from '../src/app';
import { nextAsk, pruneStack, frameExists } from '../src/orchestrator/nav';
import { holds, scopeFor } from '../src/rules/logic';
import type { LoadedSchema } from '../src/schema/loader';
import { applyOps, undo } from '../src/state/apply';
import { collectPending } from '../src/state/evaluate';
import { formatPath, isEmptyValue, type Item } from '../src/state/paths';
import { createSession } from '../src/state/session';
import { canSubmit } from '../src/state/submit';
import { walk } from '../src/state/tree';
import type { Op, SessionState } from '../src/state/types';
import { validateField } from '../src/validators/field';

const schemas = loadExampleSchemas();

/** mulberry32: small seeded PRNG so failures are reproducible by seed. */
function rng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return { next, int: (n: number) => Math.floor(next() * n), pick: <T>(xs: T[]): T => xs[Math.floor(next() * xs.length)] };
}
type R = ReturnType<typeof rng>;

let uniq = 0;
/** Valid candidates first (the solver tries them in order); invalid ones only appear in noise. */
function candidates(node: Extract<import('../src/schema/types').SchemaNode, { kind: 'field' }>, r: R, validOnly: boolean): unknown[] {
  const u = ++uniq;
  const opts = node.options?.map((o) => o.value) ?? [];
  const valid: Record<string, unknown[]> = {
    string: node.validation?.pattern?.includes('\\d{4}-\\d/') ? ['4721-1/02'] : node.validation?.pattern?.includes('[A-Z0-9]{4,15}') ? [`CUPOM${u}`] : node.validation?.pattern?.includes('\\d{11}') ? ['12345678901'] : node.validation?.pattern?.includes('[A-Z]{3}') ? ['ABC1D23'] : ['Valor teste'],
    number: node.id === 'participacao' ? ['100'] : node.id === 'seguidores' ? ['150000'] : ['1', '10', '12', '0'],
    money: node.id === 'orcamento_total' ? ['5 milhões'] : node.id === 'valor_solicitado' ? ['50 mil'] : ['1000', '5000'],
    boolean: node.validation?.rules?.length ? [true] : node.id === 'e_administrador' ? [true] : [r.next() < 0.5, true, false],
    enum: [...opts].sort(() => r.next() - 0.5),
    date: node.id === 'data_fim' ? ['01/06/2027'] : node.validation?.min_age ? ['10/10/1980'] : ['01/01/2027'],
    cpf: ['529.982.247-25', '111.444.777-35', '390.533.447-05', '123.456.789-09'].sort(() => r.next() - 0.5),
    cnpj: ['11.222.333/0001-81'],
    email: [`a${u}@exemplo.com`],
    phone_br: ['(11) 98765-4321'],
    cep: ['01310-100'],
    url: [`https://instagram.com/perfil${u}`, `https://tiktok.com/@perfil${u}`, `https://youtube.com/@perfil${u}`, `https://x.com/perfil${u}`, `https://twitch.tv/perfil${u}`, `https://kwai.com/@perfil${u}`, `https://docs.exemplo.com/${u}.pdf`],
    array: node.item_type === 'enum' ? [opts.slice(0, 1 + r.int(Math.min(3, opts.length)))] : node.item_type === 'url' ? [[`https://docs.exemplo.com/${u}.pdf`]] : [['alfa', 'beta']],
  };
  const invalid: unknown[] = ['', 'zzz', '-5', 'http://inseguro.com', '31/02/2027', '123', 'talvez', 'https://127.0.0.1/x'];
  const v = valid[node.type] ?? ['x'];
  return validOnly ? v : [...v, ...invalid];
}

interface Targets { fields: string[]; groups: string[]; items: string[] }
function targets(schema: LoadedSchema, state: SessionState): Targets {
  const t: Targets = { fields: [], groups: [], items: [] };
  walk(schema, state.values, (v) => {
    if (!v.visible) return false;
    const p = formatPath(v.segs);
    if (v.node.kind === 'field' && !v.node.computed) t.fields.push(p);
    if (v.node.kind === 'repeatable_group') {
      t.groups.push(p);
      for (const it of (v.container[v.node.id] as Item[] | undefined) ?? []) t.items.push(`${p}[#${it._id}]`);
    }
  });
  return t;
}

function randomOp(schema: LoadedSchema, state: SessionState, r: R): Op | 'undo' {
  const t = targets(schema, state);
  const roll = r.next();
  if (roll < 0.05) return 'undo';
  if (roll < 0.6 && t.fields.length) {
    const path = r.pick(t.fields);
    const node = schema.nodes.get(path.replace(/\[#[^\]]+\]/g, ''))!.node;
    return { op: 'set', path, value: node.kind === 'field' ? r.pick(candidates(node, r, false)) : 'x' };
  }
  if (roll < 0.75 && t.groups.length) return { op: 'add_item', path: r.pick(t.groups), values: {} };
  if (roll < 0.85 && t.items.length) return { op: 'remove_item', path: r.pick(t.items) };
  if (t.groups.length) return { op: r.next() < 0.5 ? 'close' : 'reopen', path: r.pick(t.groups) };
  return { op: 'set', path: 'nao_existe', value: 1 };
}

/** Satisfies the first pending item with a valid value. */
function solveStep(schema: LoadedSchema, state: SessionState, r: R): boolean {
  const p = collectPending(schema, state)[0];
  if (!p) return false;
  if (p.type === 'field') {
    for (const v of candidates(p.node, r, true)) {
      applyOps(schema, state, [{ op: 'set', path: p.path, value: v }]);
      if (state.status[p.path] === 'filled') return true;
    }
    throw new Error(`solver sem candidato válido para ${p.path}`);
  }
  if (p.type === 'new_item') applyOps(schema, state, [{ op: 'add_item', path: p.path, values: {} }]);
  else if (p.type === 'gate') applyOps(schema, state, [{ op: 'close', path: p.path }]);
  else {
    // Violation: drop the newest offending item (or, for group-wide rules, the newest item).
    const v = p.violations[0];
    const direct = targets(schema, state).items.filter((i) => i.startsWith(`${p.path}[`) && !i.slice(p.path.length).includes('.'));
    const victim = v.items.length ? v.items[v.items.length - 1] : direct[direct.length - 1];
    applyOps(schema, state, [{ op: 'remove_item', path: victim }]);
  }
  return true;
}

function checkInvariants(schema: LoadedSchema, state: SessionState, where: string) {
  // 1. No invisible node keeps a value.
  walk(schema, state.values, (v) => {
    if (!v.visible && v.real) {
      expect(isEmptyValue(v.container[v.node.id]), `${where}: valor em nó invisível ${formatPath(v.segs)}`).toBe(true);
      return false;
    }
  });
  // 2. No duplicated _id anywhere in the tree.
  const ids: string[] = [];
  const collect = (x: unknown) => {
    if (Array.isArray(x)) x.forEach(collect);
    else if (x && typeof x === 'object') {
      if (typeof (x as Item)._id === 'string') ids.push((x as Item)._id);
      Object.values(x).forEach(collect);
    }
  };
  collect(state.values);
  expect(new Set(ids).size, `${where}: _id duplicado`).toBe(ids.length);
  // 3. After navigation, the stack never references a missing node.
  nextAsk(schema, state);
  for (const f of state.stack) expect(frameExists(schema, state, f), `${where}: frame inexistente ${f.path}`).toBe(true);
  // 4. canSubmit ⇒ everything required is valid at every level and all groups are closed.
  const probe: SessionState = { ...state, phase: 'reviewing' };
  if (canSubmit(schema, probe)) assertComplete(schema, state, where);
}

function assertComplete(schema: LoadedSchema, state: SessionState, where: string) {
  walk(schema, state.values, (v) => {
    if (!v.visible) return false;
    if (v.node.kind === 'field' && !v.node.computed) {
      const value = v.container[v.node.id];
      const required = v.node.required === true || (v.node.required_if !== undefined && holds(v.node.required_if, scopeFor(v.chain)));
      if (required) expect(isEmptyValue(value), `${where}: obrigatório vazio ${formatPath(v.segs)}`).toBe(false);
      if (!isEmptyValue(value)) expect(validateField(v.node, value, v.chain).ok, `${where}: inválido ${formatPath(v.segs)}`).toBe(true);
    }
    if (v.node.kind === 'repeatable_group') {
      const p = formatPath(v.segs);
      const n = ((v.container[v.node.id] as unknown[]) ?? []).length;
      expect(n >= v.node.min_items, `${where}: ${p} abaixo de min_items`).toBe(true);
      expect(state.groups[p]?.status, `${where}: grupo ${p} aberto`).toBe('closed');
    }
  });
  expect(state.violations, `${where}: regras de grupo violadas`).toEqual([]);
}

function addRandomFrame(schema: LoadedSchema, state: SessionState, r: R) {
  const t = targets(schema, state);
  const pool = [...t.groups, ...t.items, ...t.fields];
  if (!pool.length || r.next() > 0.3) return;
  const path = r.pick(pool);
  state.stack.push({ path, kind: r.pick(['goto', 'reopen', 'edit'] as const) });
}

describe('propriedades do estado (cenário 16)', () => {
  for (const schemaId of schemas.keys()) {
    const schema = schemas.get(schemaId)!;

    it(`${schemaId}: invariantes após sequências aleatórias de ops`, () => {
      for (let seed = 1; seed <= 30; seed++) {
        const r = rng(seed);
        const state = createSession(schema);
        for (let i = 0; i < 120; i++) {
          const op = randomOp(schema, state, r);
          if (op === 'undo') undo(schema, state);
          else applyOps(schema, state, [op]);
          addRandomFrame(schema, state, r);
          checkInvariants(schema, state, `seed ${seed} passo ${i} ${JSON.stringify(op)}`);
        }
      }
    });

    it(`${schemaId}: solver + ruído chega a um estado submetível e só então canSubmit`, () => {
      let submitted = 0;
      for (let seed = 100; seed < 120; seed++) {
        const r = rng(seed);
        const state = createSession(schema);
        for (let i = 0; i < 600; i++) {
          if (i < 300 && r.next() < 0.3) {
            const op = randomOp(schema, state, r);
            if (op === 'undo') undo(schema, state);
            else applyOps(schema, state, [op]);
          } else if (!solveStep(schema, state, r)) break;
          checkInvariants(schema, state, `seed ${seed} passo ${i}`);
        }
        pruneStack(schema, state);
        expect(nextAsk(schema, state).type, `seed ${seed}: solver não terminou`).toBe('done');
        state.phase = 'reviewing';
        expect(canSubmit(schema, state), `seed ${seed}`).toBe(true);
        assertComplete(schema, state, `seed ${seed}`);
        submitted++;
      }
      expect(submitted).toBe(20);
    });
  }
});
