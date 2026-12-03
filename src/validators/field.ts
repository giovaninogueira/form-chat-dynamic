import { holds, scopeFor } from '../rules/logic';
import type { FieldNode } from '../schema/types';
import { crossValidators } from './registry';
import { parseByType } from './types';

type Obj = Record<string, unknown>;
export type FieldCheck = { ok: true; value: unknown; derived?: Obj } | { ok: false; error: string };

/**
 * Full validation of one field value: type parsing/normalization, schema rules
 * (json-logic with $value + scope) and the cross validator. Idempotent on normalized values,
 * so it is also used to re-check stored values after other fields change.
 */
export function validateField(field: FieldNode, raw: unknown, chain: Obj[]): FieldCheck {
  const parsed = parseByType(raw, field);
  if (!parsed.ok) return parsed;
  let value = parsed.value;
  const data = { ...scopeFor(chain), $value: value };
  for (const rule of field.validation?.rules ?? []) {
    if (!holds(rule.logic, data)) return { ok: false, error: rule.message };
  }
  const cross = field.validation?.cross;
  if (!cross) return { ok: true, value };
  const name = typeof cross === 'string' ? cross : cross.name;
  const args = typeof cross === 'string' ? {} : cross.args ?? {};
  const r = crossValidators[name](value, { container: chain[chain.length - 1] ?? {}, root: chain[0] ?? {}, field, args });
  if (!r.ok) return r;
  if (r.value !== undefined) value = r.value;
  return { ok: true, value, derived: r.derived };
}
