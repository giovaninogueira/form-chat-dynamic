import { interpretationZ, type Interpretation } from '../llm/schemas';
import type { InterpretRequest, LLMProvider } from '../llm/types';
import type { LoadedSchema } from '../schema/loader';

const loose = (p: string) => p.replace(/\[[^\]]*\]/g, '');

export function parseInterpretation(raw: string, schema: LoadedSchema): { ok: true; value: Interpretation } | { ok: false; error: string } {
  let data: unknown;
  try {
    data = JSON.parse(raw.trim().replace(/^```(?:json)?\s*|\s*```$/g, ''));
  } catch (e) {
    return { ok: false, error: `JSON inválido (${(e as Error).message})` };
  }
  const parsed = interpretationZ.safeParse(data);
  if (!parsed.success) return { ok: false, error: `fora do formato: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}` };
  for (const op of parsed.data.ops) {
    if (!schema.nodes.has(loose(op.path))) return { ok: false, error: `caminho inexistente no schema: ${op.path}` };
  }
  const tp = parsed.data.target_path;
  if (tp && !tp.startsWith('@') && !schema.nodes.has(loose(tp))) return { ok: false, error: `target_path inexistente: ${tp}` };
  if (tp?.startsWith('@') && !schema.section(tp.slice(1))) return { ok: false, error: `seção inexistente: ${tp}` };
  return { ok: true, value: parsed.data };
}

/** One retry with the validation error; afterwards the caller falls back without touching state. */
export async function interpretWithRetry(
  provider: LLMProvider,
  schema: LoadedSchema,
  req: InterpretRequest,
): Promise<{ value: Interpretation | null; attempts: number; errors: string[] }> {
  const errors: string[] = [];
  for (let attempt = 1; attempt <= 2; attempt++) {
    let raw: string;
    try {
      raw = await provider.interpretTurn(errors.length ? { ...req, previous_error: errors[errors.length - 1] } : req);
    } catch (e) {
      errors.push(`erro do provedor: ${(e as Error).message}`);
      continue;
    }
    const r = parseInterpretation(raw, schema);
    if (r.ok) return { value: r.value, attempts: attempt, errors };
    errors.push(r.error);
  }
  return { value: null, attempts: 2, errors };
}
