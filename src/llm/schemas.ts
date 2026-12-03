import { z } from 'zod';

export const INTENTS = [
  'answer', 'ask_why', 'ask_example', 'ask_other', 'edit', 'remove', 'restart', 'restart_section', 'review',
  'undo', 'skip', 'dont_know', 'cancel', 'confirm', 'deny', 'goto', 'smalltalk',
] as const;
export type Intent = (typeof INTENTS)[number];

const obj = z.record(z.string(), z.unknown());

export const opZ = z.discriminatedUnion('op', [
  z.object({ op: z.literal('set'), path: z.string().min(1), value: z.unknown() }),
  z.object({ op: z.literal('add_item'), path: z.string().min(1), values: obj.optional() }),
  z.object({ op: z.literal('remove_item'), path: z.string().min(1) }),
  z.object({ op: z.literal('reopen'), path: z.string().min(1) }),
  z.object({ op: z.literal('close'), path: z.string().min(1) }),
]);

export const interpretationZ = z.object({
  intent: z.enum(INTENTS),
  ops: z.array(opZ).default([]),
  target_path: z.string().nullish(),
  question_topic: z.string().nullish(),
  candidates: z.array(z.object({ path: z.string(), label: z.string() })).nullish(),
});
export type Interpretation = z.infer<typeof interpretationZ>;

/**
 * JSON Schema sent to real providers. Values are strings (code normalizes "300 mil", "sim", ...)
 * and nested add_item payloads travel as a JSON string to keep the schema provider-friendly.
 */
export const interpretationJsonSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    intent: { type: 'string', enum: [...INTENTS] },
    ops: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          op: { type: 'string', enum: ['set', 'add_item', 'remove_item', 'reopen', 'close'] },
          path: { type: 'string' },
          value: { type: 'string', description: 'Para set: o valor como o usuário disse (texto). Listas separadas por vírgula.' },
          values_json: { type: 'string', description: 'Para add_item: objeto JSON com os campos do item; sub-itens como arrays.' },
        },
        required: ['op', 'path'],
      },
    },
    target_path: { type: 'string' },
    question_topic: { type: 'string' },
    candidates: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: { path: { type: 'string' }, label: { type: 'string' } },
        required: ['path', 'label'],
      },
    },
  },
  required: ['intent', 'ops'],
} as const;

/** Converts the provider-friendly shape (values_json) back to the internal Interpretation JSON. */
export function fromProviderJson(text: string): string {
  try {
    const data = JSON.parse(text);
    for (const op of data?.ops ?? []) {
      if (typeof op.values_json === 'string') {
        op.values = op.values_json.trim() ? JSON.parse(op.values_json) : {};
        delete op.values_json;
      }
    }
    return JSON.stringify(data);
  } catch {
    return text;
  }
}
