import { z } from 'zod';

export const FIELD_TYPES = [
  'string', 'number', 'money', 'boolean', 'enum', 'date', 'cpf', 'cnpj',
  'email', 'phone_br', 'cep', 'url', 'array',
] as const;
export type FieldType = (typeof FIELD_TYPES)[number];
export type ScalarType = Exclude<FieldType, 'array'>;

export type Logic = unknown;

export interface EnumOption { value: string; label: string; aliases: string[] }

export interface Help {
  why?: string;
  example?: string;
  format?: string;
  where_to_find?: string;
  options_explained?: Record<string, string>;
  privacy?: string;
}

export interface ValidationRule { logic: Logic; message: string }

export interface Validation {
  min?: number;
  max?: number;
  integer?: boolean;
  min_length?: number;
  max_length?: number;
  pattern?: string;
  pattern_message?: string;
  uppercase?: boolean;
  min_age?: number;
  min_items?: number;
  max_items?: number;
  unique?: boolean;
  rules?: ValidationRule[];
  cross?: string | { name: string; args?: Record<string, unknown> };
}

interface BaseNode {
  id: string;
  label: string;
  aliases?: string[];
  visible_if?: Logic;
  help?: Help;
}

export interface FieldNode extends BaseNode {
  kind: 'field';
  type: FieldType;
  item_type?: ScalarType;
  options?: EnumOption[];
  required?: boolean;
  required_if?: Logic;
  validation?: Validation;
  locked?: boolean;
  /** Filled by the system (e.g. a cross validator); never asked, never set by the user. */
  computed?: boolean;
  default?: unknown;
  /** Forces "ask alone" even when no rule references the field. */
  decision?: boolean;
}

export interface GroupNode extends BaseNode {
  kind: 'group';
  children: SchemaNode[];
}

export type GroupRuleType = 'unique' | 'sum_lte' | 'min_count_where' | 'custom';

export interface GroupRule {
  id: string;
  type: GroupRuleType;
  message: string;
  /** Relative path from each item, e.g. "redes[*]". Empty = the items themselves. */
  items?: string;
  key?: string[];
  field?: string;
  max?: Logic;
  where?: Logic;
  when?: Logic;
  min?: number;
  fn?: string;
  args?: Record<string, unknown>;
  /** "always" runs after every op; "on_close" only reports once the group is closed. */
  check?: 'always' | 'on_close';
}

export interface RepeatableGroupNode extends BaseNode {
  kind: 'repeatable_group';
  item_name: string;
  min_items: number;
  max_items: number;
  item_label: string;
  ask_more: string;
  ask_first?: string;
  group_rules?: GroupRule[];
  fields: SchemaNode[];
}

export type SchemaNode = FieldNode | GroupNode | RepeatableGroupNode;
export type ContainerNode = GroupNode | RepeatableGroupNode;

export interface Section { id: string; label: string; aliases?: string[]; children: SchemaNode[] }

export interface FormSchema {
  id: string;
  title: string;
  version: string;
  welcome?: string;
  messages?: { after_submit?: string; submitted?: string };
  sections: Section[];
}

// ---------- zod (structural validation of the JSON file) ----------

const optionZ = z.union([
  z.string(),
  z.object({ value: z.string(), label: z.string().optional(), aliases: z.array(z.string()).optional() }),
]);

const helpZ = z.object({
  why: z.string().optional(),
  example: z.string().optional(),
  format: z.string().optional(),
  where_to_find: z.string().optional(),
  options_explained: z.record(z.string(), z.string()).optional(),
  privacy: z.string().optional(),
}).strict();

const validationZ = z.object({
  min: z.number().optional(),
  max: z.number().optional(),
  integer: z.boolean().optional(),
  min_length: z.number().int().optional(),
  max_length: z.number().int().optional(),
  pattern: z.string().optional(),
  pattern_message: z.string().optional(),
  uppercase: z.boolean().optional(),
  min_age: z.number().optional(),
  min_items: z.number().int().optional(),
  max_items: z.number().int().optional(),
  unique: z.boolean().optional(),
  rules: z.array(z.object({ logic: z.any(), message: z.string() })).optional(),
  cross: z.union([z.string(), z.object({ name: z.string(), args: z.record(z.string(), z.any()).optional() })]).optional(),
}).strict();

const idZ = z.string().regex(/^[a-z][a-z0-9_]*$/, 'ids devem ser snake_case começando por letra');

const base = {
  id: idZ,
  label: z.string().min(1),
  aliases: z.array(z.string()).optional(),
  visible_if: z.any().optional(),
  help: helpZ.optional(),
};

const fieldZ = z.object({
  ...base,
  kind: z.literal('field'),
  type: z.enum(FIELD_TYPES),
  item_type: z.enum(FIELD_TYPES).optional(),
  options: z.array(optionZ).optional(),
  required: z.boolean().optional(),
  required_if: z.any().optional(),
  validation: validationZ.optional(),
  locked: z.boolean().optional(),
  computed: z.boolean().optional(),
  default: z.any().optional(),
  decision: z.boolean().optional(),
}).strict();

const groupRuleZ = z.object({
  id: idZ,
  type: z.enum(['unique', 'sum_lte', 'min_count_where', 'custom']),
  message: z.string(),
  items: z.string().optional(),
  key: z.array(z.string()).optional(),
  field: z.string().optional(),
  max: z.any().optional(),
  where: z.any().optional(),
  when: z.any().optional(),
  min: z.number().optional(),
  fn: z.string().optional(),
  args: z.record(z.string(), z.any()).optional(),
  check: z.enum(['always', 'on_close']).optional(),
}).strict();

export const nodeZ: z.ZodType<unknown> = z.lazy(() =>
  z.discriminatedUnion('kind', [
    fieldZ,
    z.object({ ...base, kind: z.literal('group'), children: z.array(nodeZ) }).strict(),
    z.object({
      ...base,
      kind: z.literal('repeatable_group'),
      item_name: z.string(),
      min_items: z.number().int().min(0).default(0),
      max_items: z.number().int().min(1).default(50),
      item_label: z.string(),
      ask_more: z.string(),
      ask_first: z.string().optional(),
      group_rules: z.array(groupRuleZ).optional(),
      fields: z.array(nodeZ).min(1),
    }).strict(),
  ]),
);

export const schemaZ = z.object({
  id: z.string(),
  title: z.string(),
  version: z.string(),
  welcome: z.string().optional(),
  messages: z.object({ after_submit: z.string().optional(), submitted: z.string().optional() }).optional(),
  sections: z.array(z.object({
    id: idZ,
    label: z.string(),
    aliases: z.array(z.string()).optional(),
    children: z.array(nodeZ),
  }).strict()).min(1),
}).strict();

export function normalizeOption(o: z.infer<typeof optionZ>): EnumOption {
  return typeof o === 'string'
    ? { value: o, label: o, aliases: [] }
    : { value: o.value, label: o.label ?? o.value, aliases: o.aliases ?? [] };
}
