import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { Faq } from './knowledge/faq';
import { createProvider } from './llm';
import type { LLMProvider } from './llm/types';
import { Orchestrator } from './orchestrator';
import { loadSchemaFile, type LoadedSchema } from './schema/loader';
import { InMemoryStore, type SessionStore } from './state/store';

export const EXAMPLES_DIR = join(import.meta.dirname, '..', 'examples');

// Local .env (gitignored). Tests always run with the mock provider, so they skip it.
if (!process.env.VITEST) {
  try {
    process.loadEnvFile(join(import.meta.dirname, '..', '.env'));
  } catch {
    // no .env: rely on the real environment
  }
}

export function loadExampleSchemas(dir = EXAMPLES_DIR): Map<string, LoadedSchema> {
  const map = new Map<string, LoadedSchema>();
  for (const f of readdirSync(dir).filter((x) => /^schema\..+\.json$/.test(x))) {
    const s = loadSchemaFile(join(dir, f));
    map.set(s.def.id, s);
  }
  return map;
}

export function createApp(opts: { provider?: LLMProvider; store?: SessionStore; log?: (e: Record<string, unknown>) => void } = {}) {
  const schemas = loadExampleSchemas();
  const orchestrator = new Orchestrator({
    schemas,
    provider: opts.provider ?? createProvider(),
    store: opts.store ?? new InMemoryStore(),
    faq: Faq.fromFile(join(EXAMPLES_DIR, 'faq.json')),
    log: opts.log,
  });
  return { orchestrator, schemas };
}
