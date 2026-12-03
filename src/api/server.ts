import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import Fastify from 'fastify';
import { createApp } from '../app';
import { ConversationRouter } from '../channels/router';
import { registerSlackRoutes, toSlackMessage } from '../channels/slack';
import type { LLMProvider } from '../llm/types';
import { NotFoundError } from '../orchestrator';
import type { BotReply } from '../orchestrator/reply';

const WEB_HTML = join(import.meta.dirname, '..', 'channels', 'web', 'index.html');

export function buildServer(opts: { provider?: LLMProvider; logger?: boolean } = {}) {
  const { orchestrator, schemas } = createApp({ provider: opts.provider });
  const app = Fastify({ logger: opts.logger ?? false });
  const router = new ConversationRouter(orchestrator, 'campanha-influenciadores');
  // Generic JSON channel; `slack` carries the Block Kit rendering of the same reply.
  const out = (reply: BotReply) => ({ ...reply, slack: toSlackMessage(reply) });

  app.setErrorHandler((err, _req, res) => {
    if (err instanceof NotFoundError) return res.code(404).send({ error: err.message });
    const e = err as { statusCode?: number; message: string };
    if (e.statusCode && e.statusCode < 500) return res.code(e.statusCode).send({ error: e.message });
    app.log.error(err);
    return res.code(500).send({ error: 'erro interno' });
  });

  app.get('/', async (_req, res) => res.type('text/html').send(readFileSync(WEB_HTML, 'utf8')));

  app.get('/schemas', async () => [...schemas.values()].map((s) => ({ id: s.def.id, title: s.def.title })));

  app.post<{ Body: { schema?: string } }>('/sessions', async (req, res) => {
    const schema = req.body?.schema ?? 'campanha-influenciadores';
    res.code(201);
    return out(await orchestrator.start(schema));
  });

  app.post<{ Params: { id: string }; Body: { text?: string } }>('/sessions/:id/messages', async (req, res) => {
    if (typeof req.body?.text !== 'string') return res.code(400).send({ error: 'campo "text" é obrigatório' });
    return out(await orchestrator.handle(req.params.id, req.body.text));
  });

  app.get<{ Params: { id: string } }>('/sessions/:id/state', async (req) => orchestrator.getState(req.params.id));

  registerSlackRoutes(app, router);
  return app;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const port = Number(process.env.PORT ?? 3000);
  buildServer({ logger: true })
    .listen({ port, host: '0.0.0.0' })
    .then(() => console.log(`\n  Simulador estilo Slack: http://localhost:${port}\n  Provider: ${process.env.LLM_PROVIDER ?? 'mock'}\n`));
}
