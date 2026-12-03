import { createInterface } from 'node:readline/promises';
import { createApp } from '../app';
import { ConversationRouter } from '../channels/router';
import type { BotReply } from '../orchestrator/reply';

const schemaArg = process.argv[2] ?? 'campanha-influenciadores';
const aliases: Record<string, string> = { campanha: 'campanha-influenciadores', credito: 'credito-empresarial' };
const schemaId = aliases[schemaArg] ?? schemaArg;

const { orchestrator, schemas } = createApp();
if (!schemas.has(schemaId)) {
  console.error(`Schema "${schemaId}" não encontrado. Disponíveis: ${[...schemas.keys()].join(', ')}`);
  process.exit(1);
}
const router = new ConversationRouter(orchestrator, schemaId);
const rl = createInterface({ input: process.stdin, output: process.stdout });

function show(r: BotReply) {
  console.log(`\n\x1b[36mbot\x1b[0m ${r.text}`);
  if (r.options?.length) console.log(r.options.map((o, i) => `  \x1b[33m[${i + 1}]\x1b[0m ${o.label}`).join('\n'));
  console.log(`\x1b[90m(${r.kind} · ${r.phase}${r.frame ? ` · ${r.frame}` : ''})\x1b[0m`);
  return r;
}

console.log(`Provider: ${process.env.LLM_PROVIDER ?? 'mock'} · comandos: /estado, /novo <schema>, /sair`);
let last = show(await router.receive({ channel: 'cli', conversationId: 'local', text: `/novo ${schemaId}` }));
for (;;) {
  const line = (await rl.question('\n\x1b[32mvocê\x1b[0m ')).trim();
  if (line === '/sair') break;
  if (line === '/estado') {
    const s = await orchestrator.getState(last.sessionId);
    console.log(JSON.stringify({ phase: s.phase, stack: s.stack, groups: s.groups, values: s.values }, null, 2));
    continue;
  }
  // Number shortcut for quick replies.
  const n = Number(line);
  const text = Number.isInteger(n) && last.options?.[n - 1] ? last.options[n - 1].value : line;
  last = show(await router.receive({ channel: 'cli', conversationId: 'local', text }));
}
rl.close();
