import type { FieldNode, ScalarType } from '../schema/types';
import { isValidCNPJ, isValidCPF, onlyDigits } from './documents';
import { checkHttpsUrl } from './url';

export type ParseResult = { ok: true; value: unknown } | { ok: false; error: string };
type Parser = (raw: unknown, field: FieldNode) => ParseResult;

export const norm = (s: string) =>
  s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();

const ok = (value: unknown): ParseResult => ({ ok: true, value });
const fail = (error: string): ParseResult => ({ ok: false, error });

const MULT: Record<string, number> = { k: 1e3, mil: 1e3, mi: 1e6, mm: 1e6, milhao: 1e6, milhoes: 1e6, bi: 1e9, bilhao: 1e9, bilhoes: 1e9 };

/** Accepts pt-BR formats: "1.234,56", "R$ 300 mil", "120k", "1,2 mi", "15%". */
export function parseNumberBR(raw: unknown): number | null {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
  if (typeof raw !== 'string') return null;
  const s = norm(raw).replace(/r\$/g, '').replace(/%/g, '').trim();
  const m = s.match(/^(-?\d[\d.,]*)\s*(k|mil|mi|mm|milhao|milhoes|bi|bilhao|bilhoes)?(?![a-z\d])/);
  if (!m) return null;
  let num = m[1];
  if (num.includes(',')) num = num.replace(/\./g, '').replace(',', '.');
  else if (/^-?\d{1,3}(\.\d{3})+$/.test(num)) num = num.replace(/\./g, '');
  const n = Number(num);
  if (!Number.isFinite(n)) return null;
  return m[2] ? n * MULT[m[2]] : n;
}

export function parseBoolean(raw: unknown): boolean | null {
  if (typeof raw === 'boolean') return raw;
  if (typeof raw !== 'string') return null;
  const s = norm(raw);
  if (/^(nao|n|no|false|falso|negativo|nenhum|nenhuma|sem|nunca|jamais)\b/.test(s)) return false;
  if (/^(sim|s|yes|y|true|verdadeiro|claro|com certeza|positivo|tem|temos|possui|possuimos|usa|usamos|usaremos|vamos|vai|quero|isso|ok|aceito|concordo|autorizo)\b/.test(s)) return true;
  return null;
}

function parseEnum(raw: unknown, field: FieldNode): ParseResult {
  const options = field.options ?? [];
  const list = options.map((o) => o.label).join(', ');
  if (typeof raw !== 'string' && typeof raw !== 'number') return fail(`escolha uma das opções: ${list}`);
  const s = norm(String(raw));
  const exact = options.find((o) => [o.value, o.label, ...o.aliases].some((v) => norm(v) === s));
  if (exact) return ok(exact.value);
  // Free text containing exactly one option word ("é micro" → micro).
  const hits = options.filter((o) =>
    [o.value, o.label, ...o.aliases].some((v) => new RegExp(`(^|[^a-z0-9])${escapeRe(norm(v))}($|[^a-z0-9])`).test(s)),
  );
  if (hits.length === 1) return ok(hits[0].value);
  return fail(`não reconheci "${raw}"; as opções são ${list}`);
}

export const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function parseDate(raw: unknown): ParseResult {
  if (typeof raw !== 'string') return fail('data inválida; use dd/mm/aaaa');
  const s = raw.trim();
  let y: number, m: number, d: number;
  let mm = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (mm) [y, m, d] = [Number(mm[1]), Number(mm[2]), Number(mm[3])];
  else if ((mm = s.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/))) [d, m, y] = [Number(mm[1]), Number(mm[2]), Number(mm[3])];
  else if ((mm = s.match(/^(\d{1,2})[/.-](\d{1,2})$/))) {
    // No year given: deterministically pick the year that puts the date closest to today.
    [d, m] = [Number(mm[1]), Number(mm[2])];
    const now = new Date();
    const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
    y = [now.getUTCFullYear() - 1, now.getUTCFullYear(), now.getUTCFullYear() + 1]
      .sort((a, b) => Math.abs(Date.UTC(a, m - 1, d) - today) - Math.abs(Date.UTC(b, m - 1, d) - today))[0];
  }
  else return fail('data inválida; use dd/mm/aaaa');
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return fail('essa data não existe');
  return ok(dt.toISOString().slice(0, 10));
}

const scalar: Record<ScalarType, Parser> = {
  string: (raw, f) => {
    if (typeof raw !== 'string' && typeof raw !== 'number') return fail('texto inválido');
    let s = String(raw).trim();
    if (f.validation?.uppercase) s = s.toUpperCase();
    const v = f.validation ?? {};
    if (s.length < (v.min_length ?? 1)) return fail(v.min_length ? `precisa ter ao menos ${v.min_length} caracteres` : 'não pode ficar vazio');
    if (v.max_length && s.length > v.max_length) return fail(`pode ter no máximo ${v.max_length} caracteres`);
    if (v.pattern && !new RegExp(v.pattern).test(s)) return fail(v.pattern_message ?? 'formato inválido');
    return ok(s);
  },
  number: (raw, f) => {
    const n = parseNumberBR(raw);
    if (n === null) return fail('não reconheci um número');
    const v = f.validation ?? {};
    if (v.integer && !Number.isInteger(n)) return fail('precisa ser um número inteiro');
    if (v.min !== undefined && n < v.min) return fail(`precisa ser no mínimo ${v.min}`);
    if (v.max !== undefined && n > v.max) return fail(`precisa ser no máximo ${v.max}`);
    return ok(n);
  },
  money: (raw, f) => {
    const n = parseNumberBR(raw);
    if (n === null) return fail('não reconheci um valor em reais');
    if (n < 0) return fail('não pode ser negativo');
    const v = f.validation ?? {};
    if (v.min !== undefined && n < v.min) return fail(`precisa ser no mínimo ${formatMoney(v.min)}`);
    if (v.max !== undefined && n > v.max) return fail(`precisa ser no máximo ${formatMoney(v.max)}`);
    return ok(Math.round(n * 100) / 100);
  },
  boolean: (raw) => {
    const b = parseBoolean(raw);
    return b === null ? fail('responda sim ou não') : ok(b);
  },
  enum: parseEnum,
  date: (raw, f) => {
    const r = parseDate(raw);
    if (!r.ok || !f.validation?.min_age) return r;
    const born = new Date(`${r.value}T00:00:00Z`);
    const now = new Date();
    const limit = new Date(Date.UTC(now.getUTCFullYear() - f.validation.min_age, now.getUTCMonth(), now.getUTCDate()));
    return born <= limit ? r : fail(`é preciso ter ao menos ${f.validation.min_age} anos`);
  },
  cpf: (raw) => {
    const d = onlyDigits(String(raw ?? ''));
    return isValidCPF(d) ? ok(d) : fail('esse CPF não é válido');
  },
  cnpj: (raw) => {
    const d = onlyDigits(String(raw ?? ''));
    return isValidCNPJ(d) ? ok(d) : fail('esse CNPJ não é válido');
  },
  email: (raw) => {
    const s = String(raw ?? '').trim().toLowerCase();
    return /^[^\s@]+@[^\s@]+\.[a-z]{2,}$/.test(s) ? ok(s) : fail('e-mail inválido');
  },
  phone_br: (raw) => {
    let d = onlyDigits(String(raw ?? ''));
    if ((d.length === 12 || d.length === 13) && d.startsWith('55')) d = d.slice(2);
    if (d.length !== 10 && d.length !== 11) return fail('informe o telefone com DDD');
    if (d[0] === '0' || d[1] === '0') return fail('DDD inválido');
    if (d.length === 11 && d[2] !== '9') return fail('celular com 11 dígitos deve começar com 9 após o DDD');
    return ok(`+55${d}`);
  },
  cep: (raw) => {
    const d = onlyDigits(String(raw ?? ''));
    return d.length === 8 ? ok(`${d.slice(0, 5)}-${d.slice(5)}`) : fail('CEP precisa ter 8 dígitos');
  },
  url: (raw) => {
    const r = checkHttpsUrl(raw);
    return r.ok ? ok(r.url.toString()) : fail(r.error);
  },
};

function parseArray(raw: unknown, f: FieldNode): ParseResult {
  const itemType = f.item_type ?? 'string';
  let parts: unknown[];
  if (Array.isArray(raw)) parts = raw;
  else if (typeof raw === 'string') parts = raw.split(/\s*(?:,|;|\n|\se\s)\s*/).map((p) => p.trim()).filter(Boolean);
  else return fail('envie uma lista de valores');
  const values: unknown[] = [];
  for (const p of parts) {
    const r = scalar[itemType](p, { ...f, type: itemType, validation: { ...f.validation, min: undefined, max: undefined } });
    if (!r.ok) return fail(`item "${String(p)}": ${r.error}`);
    values.push(r.value);
  }
  const v = f.validation ?? {};
  if (v.unique !== false && new Set(values.map((x) => JSON.stringify(x))).size !== values.length) return fail('há itens repetidos');
  if (values.length < (v.min_items ?? 1)) return fail(`informe ao menos ${v.min_items ?? 1} item(ns)`);
  if (v.max_items !== undefined && values.length > v.max_items) return fail(`informe no máximo ${v.max_items} itens`);
  return ok(values);
}

export function parseByType(raw: unknown, field: FieldNode): ParseResult {
  if (raw === null || raw === undefined || (typeof raw === 'string' && raw.trim() === '')) return fail('valor vazio');
  return field.type === 'array' ? parseArray(raw, field) : scalar[field.type](raw, field);
}

export function formatMoney(n: number): string {
  return n.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' }).replace(/\u00a0/g, ' ');
}
