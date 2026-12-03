import type { LoadedSchema } from '../schema/loader';
import { collectPending, type Pending } from '../state/evaluate';
import { parsePath, schemaPathOf, startsWithPath, toReadable } from '../state/paths';
import { isPathVisible } from '../state/tree';
import type { Frame, SessionState } from '../state/types';

export type FieldPending = Extract<Pending, { type: 'field' }>;
export type Ask =
  | { type: 'fields'; items: FieldPending[]; frame: Frame }
  | { type: 'new_item' | 'gate' | 'violation'; pending: Exclude<Pending, FieldPending>; frame: Frame }
  | { type: 'frame_done'; frame: Frame }
  | { type: 'done'; frame: Frame };

const SIMPLE = new Set(['string', 'number', 'money', 'date', 'email', 'phone_br', 'cpf', 'cnpj', 'cep', 'url']);
const MAX_BATCH = 3;

export function frameExists(schema: LoadedSchema, state: SessionState, f: Frame): boolean {
  if (f.kind === 'root') return true;
  if (f.path.startsWith('@')) return !!schema.section(f.path.slice(1));
  const segs = parsePath(f.path);
  return !!segs && toReadable(state.values, segs) !== null && isPathVisible(schema, state.values, segs);
}

export function pruneStack(schema: LoadedSchema, state: SessionState) {
  state.stack = state.stack.filter((f) => frameExists(schema, state, f));
  if (!state.stack.length || state.stack[0].kind !== 'root') state.stack.unshift({ path: '', kind: 'root' });
}

export function inFrame(schema: LoadedSchema, frame: Frame, path: string): boolean {
  if (frame.kind === 'root' || frame.path === '') return true;
  if (frame.path.startsWith('@')) {
    const ids = new Set(schema.section(frame.path.slice(1))?.children.map((n) => n.id) ?? []);
    const first = parsePath(path)?.[0];
    return !!first && 'key' in first && ids.has(first.key);
  }
  return startsWithPath(path, frame.path);
}

export function isDecision(schema: LoadedSchema, p: FieldPending) {
  return schema.decisions.has(schemaPathOf(parsePath(p.path)!)) || !SIMPLE.has(p.node.type);
}

/**
 * Next thing to ask: first incomplete node in depth-first order inside the top frame.
 * Frames whose scope is complete are popped (and reported via `popped`), except frames on hold
 * (a fresh "goto" that the user has not acted on yet).
 */
export function nextAsk(schema: LoadedSchema, state: SessionState, popped: Frame[] = []): Ask {
  pruneStack(schema, state);
  const skipped = new Set(state.skipped);
  const all = collectPending(schema, state);
  const pending = [...all.filter((p) => !skipped.has(p.path)), ...all.filter((p) => skipped.has(p.path))];
  for (;;) {
    const frame = state.stack[state.stack.length - 1];
    if (frame.kind === 'edit') {
      const segs = parsePath(frame.path)!;
      const node = schema.nodes.get(schemaPathOf(segs))?.node;
      if (node?.kind === 'field') {
        const reason = state.status[frame.path] === 'invalid' ? 'invalid' : 'missing';
        return { type: 'fields', frame, items: [{ type: 'field', path: frame.path, container: '', node, reason, error: state.errors[frame.path] }] };
      }
    }
    const list = frame.kind === 'edit' ? [] : pending.filter((p) => inFrame(schema, frame, p.path));
    if (!list.length) {
      if (frame.kind === 'root') return { type: 'done', frame };
      if (frame.hold) return { type: 'frame_done', frame };
      popped.push(state.stack.pop()!);
      continue;
    }
    const first = list[0];
    if (first.type !== 'field') return { type: first.type, pending: first, frame };
    const items: FieldPending[] = [first];
    if (first.reason === 'missing' && !isDecision(schema, first)) {
      for (const p of list.slice(1)) {
        if (items.length >= MAX_BATCH || p.type !== 'field' || p.reason !== 'missing' || p.container !== first.container || isDecision(schema, p)) break;
        items.push(p);
      }
    }
    return { type: 'fields', items, frame };
  }
}
