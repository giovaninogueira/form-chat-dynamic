import type { LoadedSchema } from '../schema/loader';
import { collectPending } from './evaluate';
import type { SessionState } from './types';

/** The only gate to `submitted`: nothing pending at any level, every group closed, no rule violated. */
export function canSubmit(schema: LoadedSchema, state: SessionState): boolean {
  return (
    state.phase === 'reviewing' &&
    !state.pending &&
    collectPending(schema, state).length === 0 &&
    Object.values(state.groups).every((g) => g.status === 'closed') &&
    state.violations.length === 0 &&
    Object.values(state.status).every((s) => s !== 'invalid')
  );
}
