import { createHmac, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { BotReply } from '../orchestrator/reply';
import type { ConversationRouter } from './router';

/** Slack Block Kit rendering of a channel-agnostic reply. Also used by the web simulator. */
export function toSlackMessage(reply: BotReply) {
  // Slack mrkdwn: *bold* already matches our summaries; escape the three control characters.
  const text = reply.text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const blocks: Record<string, unknown>[] = [{ type: 'section', text: { type: 'mrkdwn', text } }];
  if (reply.options?.length) {
    blocks.push({
      type: 'actions',
      block_id: `opts_${reply.sessionId}`,
      elements: reply.options.slice(0, 25).map((o, i) => ({
        type: 'button',
        action_id: `opt_${i}`,
        text: { type: 'plain_text', text: o.label.slice(0, 75) },
        value: o.value.slice(0, 2000),
        ...(reply.kind === 'confirm' && i === 0 ? { style: 'primary' } : {}),
      })),
    });
  }
  const badge = { question: '📝', clarify: '❓', confirm: '⚠️', help: '💡', review: '📋', submitted: '✅', refusal: '🔒', fallback: '🤔', info: 'ℹ️' }[reply.kind];
  blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: `${badge} ${reply.kind} · fase: ${reply.phase}${reply.frame ? ` · bloco: ${reply.frame}` : ''}` }] });
  return { text: reply.text, blocks };
}

function verify(secret: string | undefined, ts: string | undefined, sig: string | undefined, raw: string): boolean {
  if (!secret) return true; // local simulation without a Slack app
  if (!ts || !sig || Math.abs(Date.now() / 1000 - Number(ts)) > 300) return false;
  const mine = `v0=${createHmac('sha256', secret).update(`v0:${ts}:${raw}`).digest('hex')}`;
  return mine.length === sig.length && timingSafeEqual(Buffer.from(mine), Buffer.from(sig));
}

async function postToSlack(channel: string, threadTs: string | undefined, reply: BotReply) {
  const token = process.env.SLACK_BOT_TOKEN;
  if (!token) return;
  await fetch('https://slack.com/api/chat.postMessage', {
    method: 'POST',
    headers: { 'content-type': 'application/json; charset=utf-8', authorization: `Bearer ${token}` },
    body: JSON.stringify({ channel, thread_ts: threadTs, ...toSlackMessage(reply) }),
  });
}

/** Events API (messages) + interactivity (button clicks). Each thread is one form session. */
export function registerSlackRoutes(app: FastifyInstance, router: ConversationRouter) {
  app.register(async (scope) => {
    scope.addContentTypeParser(['application/json', 'application/x-www-form-urlencoded'], { parseAs: 'string' }, (_req, body, done) => done(null, body));

    scope.post('/slack/events', async (req, res) => {
      const raw = req.body as string;
      if (!verify(process.env.SLACK_SIGNING_SECRET, req.headers['x-slack-request-timestamp'] as string, req.headers['x-slack-signature'] as string, raw)) {
        return res.code(401).send({ error: 'assinatura inválida' });
      }
      const body = JSON.parse(raw);
      if (body.type === 'url_verification') return { challenge: body.challenge };
      const ev = body.event;
      if (ev?.type === 'message' && !ev.bot_id && !ev.subtype && typeof ev.text === 'string') {
        const thread = ev.thread_ts ?? ev.ts;
        // Ack fast (Slack retries after 3s); reply asynchronously in the thread.
        void router.receive({ channel: 'slack', conversationId: `${ev.channel}:${thread}`, userId: ev.user, text: ev.text })
          .then((reply) => postToSlack(ev.channel, thread, reply))
          .catch((e) => req.log.error(e));
      }
      return { ok: true };
    });

    scope.post('/slack/interactions', async (req, res) => {
      const raw = req.body as string;
      if (!verify(process.env.SLACK_SIGNING_SECRET, req.headers['x-slack-request-timestamp'] as string, req.headers['x-slack-signature'] as string, raw)) {
        return res.code(401).send({ error: 'assinatura inválida' });
      }
      const payload = JSON.parse(new URLSearchParams(raw).get('payload') ?? '{}');
      const action = payload.actions?.[0];
      const channel = payload.channel?.id;
      const thread = payload.message?.thread_ts ?? payload.message?.ts;
      if (action?.value && channel) {
        void router.receive({ channel: 'slack', conversationId: `${channel}:${thread}`, userId: payload.user?.id, text: action.value })
          .then((reply) => postToSlack(channel, thread, reply))
          .catch((e) => req.log.error(e));
      }
      return { ok: true };
    });
  });
}
