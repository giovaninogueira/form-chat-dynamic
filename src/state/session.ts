import { customAlphabet, nanoid } from 'nanoid';
import type { LoadedSchema } from '../schema/loader';
import { reconcile } from './evaluate';
import { locate } from './paths';
import { walk } from './tree';
import type { SessionState } from './types';

const protocolId = customAlphabet('0123456789ABCDEFGHJKLMNPQRSTUVWXYZ', 8);

export function createSession(schema: LoadedSchema, sessionId = nanoid(12)): SessionState {
  const state: SessionState = {
    sessionId,
    schemaId: schema.def.id,
    values: {},
    status: {},
    errors: {},
    groups: {},
    stack: [{ path: '', kind: 'root' }],
    history: [],
    snapshots: [],
    phase: 'collecting',
    violations: [],
    skipped: [],
    transcript: [],
    turn: 0,
  };
  // Defaults outside repeatable items (e.g. a locked protocol number).
  walk(schema, state.values, (v) => {
    if (v.node.kind === 'repeatable_group') return false;
    if (v.node.kind !== 'field' || v.node.default === undefined) return;
    const def = typeof v.node.default === 'string' ? v.node.default.replace('{{id}}', protocolId()) : v.node.default;
    const loc = locate(state.values, v.segs, true)!;
    (loc.holder as Record<string, unknown>)[v.node.id] = def;
  });
  reconcile(schema, state);
  return state;
}
