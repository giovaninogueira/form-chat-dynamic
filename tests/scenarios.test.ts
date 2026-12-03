import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createApp, EXAMPLES_DIR } from '../src/app';
import { MockProvider } from '../src/llm/mock';
import { getAt, toInternal, formatPath } from '../src/state/paths';
import type { BotReply } from '../src/orchestrator/reply';

interface Expect {
  kind?: string;
  intent?: string;
  phase?: string;
  frame?: string;
  contains?: string | string[];
  not_contains?: string | string[];
  values?: Record<string, unknown>;
  count?: Record<string, number>;
  groups?: Record<string, 'open' | 'closed'>;
  unchanged?: boolean;
  pending?: string | null;
  options?: string[];
}
interface Step { user?: string; prefix?: string; expect?: Expect }
interface Scenario { name: string; schema: string; steps: Step[] }

const DIR = join(EXAMPLES_DIR, 'scenarios');
const prefixes: Record<string, string[]> = JSON.parse(readFileSync(join(DIR, '_prefixes.json'), 'utf8'));
const files = readdirSync(DIR).filter((f) => f.endsWith('.json') && !f.startsWith('_')).sort();
const list = (v?: string | string[]) => (v === undefined ? [] : Array.isArray(v) ? v : [v]);

function expand(steps: Step[]): Step[] {
  return steps.flatMap((s) => {
    if (!s.prefix) return [s];
    const p = prefixes[s.prefix];
    if (!p) throw new Error(`prefixo desconhecido: ${s.prefix}`);
    return p.map((user) => ({ user }));
  });
}

for (const file of files) {
  const sc: Scenario = JSON.parse(readFileSync(join(DIR, file), 'utf8'));
  describe(`${file} — ${sc.name}`, () => {
    it('executa o roteiro', async () => {
      const { orchestrator } = createApp({ provider: new MockProvider(), log: () => {} });
      let reply: BotReply = await orchestrator.start(sc.schema);
      const steps = expand(sc.steps);
      for (const [i, step] of steps.entries()) {
        const before = await orchestrator.getState(reply.sessionId);
        reply = await orchestrator.handle(reply.sessionId, step.user ?? '');
        const e = step.expect;
        if (!e) continue;
        const where = `passo ${i + 1} ("${step.user}")\nresposta: ${reply.text}`;
        const state = await orchestrator.getState(reply.sessionId);
        if (e.kind) expect(reply.kind, where).toBe(e.kind);
        if (e.intent) expect(reply.intent, where).toBe(e.intent);
        if (e.phase) expect(reply.phase, where).toBe(e.phase);
        if (e.frame !== undefined) expect(reply.frame, where).toBe(e.frame);
        for (const c of list(e.contains)) expect(reply.text, where).toContain(c);
        for (const c of list(e.not_contains)) expect(reply.text, where).not.toContain(c);
        if (e.options) expect(reply.options?.map((o) => o.label), where).toEqual(expect.arrayContaining(e.options));
        if (e.pending !== undefined) expect(state.pending?.kind ?? null, where).toBe(e.pending);
        if (e.unchanged) {
          expect(state.values, where).toEqual(before.values);
          expect(state.groups, where).toEqual(before.groups);
        }
        for (const [path, want] of Object.entries(e.values ?? {})) {
          const segs = toInternal(state.values, path);
          const got = segs ? getAt(state.values, segs) : undefined;
          if (want && typeof want === 'object' && '$exists' in (want as object)) {
            expect(got !== undefined, `${where}\n${path} existe?`).toBe((want as { $exists: boolean }).$exists);
          } else expect(got, `${where}\n${path}`).toEqual(want);
        }
        for (const [path, n] of Object.entries(e.count ?? {})) {
          const segs = toInternal(state.values, path);
          const got = segs ? getAt(state.values, segs) : undefined;
          expect(Array.isArray(got) ? got.length : 0, `${where}\ncount ${path}`).toBe(n);
        }
        for (const [path, status] of Object.entries(e.groups ?? {})) {
          const segs = toInternal(state.values, path);
          expect(segs && state.groups[formatPath(segs)]?.status, `${where}\ngrupo ${path}`).toBe(status);
        }
      }
    });
  });
}
