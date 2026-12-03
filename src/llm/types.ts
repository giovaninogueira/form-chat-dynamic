import type { Phase } from '../state/types';

export interface FieldBrief {
  /** Readable path ("influenciadores[1].redes[0].url") or, inside item specs, the field id. */
  path: string;
  id: string;
  label: string;
  type: string;
  item_type?: string;
  options?: { value: string; label: string; aliases: string[] }[];
  aliases: string[];
  required: boolean;
}

export interface ItemSpec {
  group_path: string;
  item_name: string;
  count: number;
  fields: FieldBrief[];
  nested: { id: string; item_name: string; fields: FieldBrief[] }[];
}

export type Expecting =
  | { type: 'fields'; fields: FieldBrief[] }
  | ({ type: 'new_item' } & ItemSpec)
  | ({ type: 'gate'; question: string } & ItemSpec)
  | { type: 'violation'; group_path: string; message: string }
  | { type: 'review' }
  | { type: 'confirm'; summary: string }
  | { type: 'clarify'; candidates: { path: string; label: string }[]; original: string }
  | { type: 'none' };

export interface CatalogEntry {
  /** Template path: repeatable segments carry "[]", e.g. influenciadores[].redes[].url */
  path: string;
  id: string;
  label: string;
  kind: 'field' | 'group' | 'repeatable_group';
  type?: string;
  aliases: string[];
  options?: { value: string; label: string; aliases: string[] }[];
  item_name?: string;
}

export interface InterpretRequest {
  message: string;
  phase: Phase;
  frame: { path: string; kind: string };
  expecting: Expecting;
  /** Pending items inside the current frame (readable paths). */
  pending: { path: string; label: string; reason: string }[];
  /** Compact index of existing items: readable path = label trail. */
  index: { path: string; label: string; name: string }[];
  catalog: CatalogEntry[];
  sections: { id: string; label: string; aliases: string[] }[];
  /** Recent conversation turns, oldest first. */
  recent: { role: 'user' | 'bot'; text: string }[];
  today: string;
  previous_error?: string;
}

export interface RenderRequest {
  /** Deterministic question built by code; the LLM may only rephrase it. */
  draft: string;
  /** Facts to convey before the question (acks, validation errors, help answers), in order. */
  notes?: string[];
  /** What the user just wrote, so the reply can sound like an answer to it. */
  user_message?: string;
  kind: string;
  fields: { label: string; type: string; options?: string[]; format?: string }[];
  context?: string;
  tone: string;
}

export interface AnswerRequest {
  question: string;
  sources: { title: string; text: string }[];
}

export interface LLMProvider {
  readonly name: string;
  /** Returns raw text that must be a JSON Interpretation; validated (and retried) by the caller. */
  interpretTurn(req: InterpretRequest): Promise<string>;
  renderQuestion(req: RenderRequest): Promise<string>;
  /** Must answer only from `sources`. */
  answerQuestion(req: AnswerRequest): Promise<string>;
}
