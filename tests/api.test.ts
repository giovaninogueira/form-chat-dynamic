import { describe, expect, it } from 'vitest';
import { buildServer } from '../src/api/server';
import { toSlackMessage } from '../src/channels/slack';
import { MockProvider } from '../src/llm/mock';

describe('API HTTP', () => {
  it('cria sessão, conversa e expõe o estado', async () => {
    const app = buildServer({ provider: new MockProvider() });
    const created = await app.inject({ method: 'POST', url: '/sessions', payload: { schema: 'credito-empresarial' } });
    expect(created.statusCode).toBe(201);
    const { sessionId, slack } = created.json();
    expect(slack.blocks[0].type).toBe('section');

    const msg = await app.inject({ method: 'POST', url: `/sessions/${sessionId}/messages`, payload: { text: 'PF' } });
    expect(msg.json()).toMatchObject({ kind: 'question', phase: 'collecting' });

    const state = await app.inject({ method: 'GET', url: `/sessions/${sessionId}/state` });
    expect(state.json().values.tipo_solicitante).toBe('PF');

    expect((await app.inject({ method: 'GET', url: '/sessions/nao-existe/state' })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: `/sessions/${sessionId}/messages`, payload: {} })).statusCode).toBe(400);
    expect((await app.inject({ method: 'GET', url: '/' })).headers['content-type']).toMatch(/text\/html/);
  });

  it('Slack: url_verification e renderização Block Kit com botões', async () => {
    const app = buildServer({ provider: new MockProvider() });
    const res = await app.inject({ method: 'POST', url: '/slack/events', headers: { 'content-type': 'application/json' }, payload: JSON.stringify({ type: 'url_verification', challenge: 'abc' }) });
    expect(res.json()).toEqual({ challenge: 'abc' });
    const msg = toSlackMessage({ sessionId: 's', text: 'A <b> & c', kind: 'confirm', options: [{ label: 'Sim', value: 'sim' }, { label: 'Não', value: 'não' }], phase: 'collecting', frame: '', errors: [], done: false });
    expect(msg.blocks[0]).toMatchObject({ text: { text: 'A &lt;b&gt; &amp; c' } });
    expect(msg.blocks[1]).toMatchObject({ type: 'actions', elements: [{ value: 'sim', style: 'primary' }, { value: 'não' }] });
  });
});
