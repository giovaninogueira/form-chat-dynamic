import type { SessionState } from './types';

/** Persistence boundary. Swap InMemoryStore for a DB-backed implementation (see README). */
export interface SessionStore {
  get(id: string): Promise<SessionState | undefined>;
  save(state: SessionState): Promise<void>;
  delete(id: string): Promise<void>;
}

export class InMemoryStore implements SessionStore {
  private data = new Map<string, SessionState>();

  async get(id: string) {
    const s = this.data.get(id);
    return s ? structuredClone(s) : undefined;
  }

  async save(state: SessionState) {
    this.data.set(state.sessionId, structuredClone(state));
  }

  async delete(id: string) {
    this.data.delete(id);
  }
}
