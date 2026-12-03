import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { loadSchemaFile, SchemaError } from './loader';

const files = process.argv.slice(2).length
  ? process.argv.slice(2)
  : readdirSync('examples').filter((f) => /^schema\..+\.json$/.test(f)).map((f) => join('examples', f));

let failed = false;
for (const f of files) {
  try {
    const s = loadSchemaFile(f);
    const fields = [...s.nodes.values()].filter((n) => n.node.kind === 'field').length;
    console.log(`✔ ${f}: ${s.nodes.size} nós, ${fields} campos, ${s.decisions.size} campos de decisão`);
  } catch (e) {
    failed = true;
    console.error(`✘ ${e instanceof SchemaError ? e.message : (e as Error).stack}`);
  }
}
process.exit(failed ? 1 : 0);
