import { describe, expect, it } from 'vitest';
import { loadExampleSchemas } from '../src/app';
import { applyOps, previewOps, undo } from '../src/state/apply';
import { collectPending } from '../src/state/evaluate';
import { formatPath, parsePath, toInternal, toReadable } from '../src/state/paths';
import { createSession } from '../src/state/session';
import { InMemoryStore } from '../src/state/store';

const schemas = loadExampleSchemas();
const campanha = schemas.get('campanha-influenciadores')!;
const credito = schemas.get('credito-empresarial')!;

function withInfluencers() {
  const state = createSession(campanha);
  applyOps(campanha, state, [
    { op: 'set', path: 'orcamento_total', value: '100 mil' },
    { op: 'set', path: 'usa_influenciadores', value: 'sim' },
    { op: 'add_item', path: 'influenciadores', values: { nome: 'João', contrato: 'cache', cache: '5000', redes: [{ plataforma: 'instagram', url: 'https://instagram.com/joao' }] } },
    { op: 'add_item', path: 'influenciadores', values: { nome: 'Maria', contrato: 'permuta', redes: [{ plataforma: 'youtube', url: 'https://youtube.com/@maria' }] } },
  ]);
  return state;
}

describe('paths', () => {
  it('converte índice ↔ _id e sobrevive a remoções', () => {
    const state = withInfluencers();
    const maria = toInternal(state.values, 'influenciadores[1].redes[0].url')!;
    expect(formatPath(maria)).toMatch(/^influenciadores\[#.+\]\.redes\[#.+\]\.url$/);
    applyOps(campanha, state, [{ op: 'remove_item', path: 'influenciadores[0]' }]);
    expect(toReadable(state.values, maria)).toBe('influenciadores[0].redes[0].url');
    expect(parsePath('a.b[')).toBeNull();
  });
});

describe('applyOps', () => {
  it('aceita o que é válido e rejeita só o inválido (estado parcial)', () => {
    const state = createSession(campanha);
    const r = applyOps(campanha, state, [
      { op: 'set', path: 'nome_campanha', value: 'Verão' },
      { op: 'set', path: 'orcamento_total', value: 'muito' },
      { op: 'set', path: 'periodo.data_inicio', value: '01/12/2026' },
    ]);
    expect(r.results.map((x) => x.ok)).toEqual([true, false, true]);
    expect(state.values).toMatchObject({ nome_campanha: 'Verão', periodo: { data_inicio: '2026-12-01' } });
    expect(state.values.orcamento_total).toBeUndefined();
    expect(state.history.length).toBe(2);
  });

  it('aplica decisões antes dos campos dependentes mesmo fora de ordem', () => {
    const state = withInfluencers();
    const r = applyOps(campanha, state, [
      { op: 'set', path: 'influenciadores[1].percentual_comissao', value: '10' },
      { op: 'set', path: 'influenciadores[1].contrato', value: 'comissão' },
    ]);
    expect(r.results.every((x) => x.ok)).toBe(true);
  });

  it('recusa campo locked e campo calculado', () => {
    const state = withInfluencers();
    const r = applyOps(campanha, state, [
      { op: 'set', path: 'protocolo', value: 'X' },
      { op: 'set', path: 'influenciadores[0].redes[0].handle', value: '@x' },
    ]);
    expect(r.results.map((x) => x.code)).toEqual(['locked', 'computed']);
  });

  it('descarta subárvore que deixou de se aplicar e o undo restaura', () => {
    const state = withInfluencers();
    const r = applyOps(campanha, state, [{ op: 'set', path: 'influenciadores[0].contrato', value: 'comissao' }]);
    expect(r.discarded.map((d) => d.label)).toEqual(['Valor do cachê (João)']);
    expect((state.values.influenciadores as { cache?: number }[])[0].cache).toBeUndefined();
    expect(state.groups[`${formatPath(toInternal(state.values, 'influenciadores[0]')!)}.cupons`]).toEqual({ status: 'open' });
    undo(campanha, state);
    expect((state.values.influenciadores as { cache?: number }[])[0].cache).toBe(5000);
  });

  it('previewOps não altera o estado e lista o que será criado', () => {
    const state = withInfluencers();
    const before = JSON.stringify(state.values);
    const p = previewOps(campanha, state, [{ op: 'set', path: 'influenciadores[0].contrato', value: 'comissao' }]);
    expect(JSON.stringify(state.values)).toBe(before);
    expect(p.created).toEqual(expect.arrayContaining(['Percentual de comissão (João)']));
  });

  it('respeita max_items, min_items e fecha automaticamente no limite', () => {
    const state = withInfluencers();
    const redes = 'influenciadores[0].redes';
    expect(applyOps(campanha, state, [{ op: 'close', path: 'influenciadores[0].cupons' }]).results[0].code).toBe('not_visible');
    const plats = ['tiktok', 'youtube', 'x', 'twitch', 'kwai', 'tiktok', 'youtube'];
    const r = applyOps(campanha, state, plats.map((p, i) => ({ op: 'add_item' as const, path: redes, values: { plataforma: p, url: `https://${p === 'x' ? 'x.com' : p === 'twitch' ? 'twitch.tv' : `${p}.com`}/@u${i}` } })));
    expect(r.notices.join()).toMatch(/limite de 8/);
    expect(applyOps(campanha, state, [{ op: 'add_item', path: redes, values: {} }]).results[0].code).toBe('limit');
  });
});

describe('regras de grupo', () => {
  it('unique por plataforma+handle entre influenciadores, sem descartar valores', () => {
    const state = withInfluencers();
    const r = applyOps(campanha, state, [{ op: 'add_item', path: 'influenciadores[1].redes', values: { plataforma: 'instagram', url: 'https://instagram.com/JOAO' } }]);
    expect(r.newViolations.map((v) => v.rule)).toEqual(['handles_unicos']);
    expect(r.newViolations[0].message).toMatch(/João › instagram @joao; Maria › instagram @joao/);
    expect(collectPending(campanha, state).some((p) => p.type === 'violation')).toBe(true);
  });

  it('sum_lte (cachês ≤ orçamento) e min_count_where (>200k exige 100k seguidores) só no fechamento', () => {
    const state = withInfluencers();
    expect(applyOps(campanha, state, [{ op: 'set', path: 'influenciadores[0].cache', value: '200 mil' }]).newViolations[0].rule).toBe('cache_no_orcamento');
    applyOps(campanha, state, [{ op: 'set', path: 'influenciadores[0].cache', value: '5000' }, { op: 'set', path: 'orcamento_total', value: '300 mil' }]);
    expect(state.violations.find((v) => v.rule === 'um_grande_se_orcamento_alto')?.effective).toBe(false);
    applyOps(campanha, state, [{ op: 'close', path: 'influenciadores' }]);
    expect(state.violations.find((v) => v.rule === 'um_grande_se_orcamento_alto')?.effective).toBe(true);
  });

  it('sócios: soma = 100 e ao menos 1 administrador', () => {
    const state = createSession(credito);
    applyOps(credito, state, [
      { op: 'set', path: 'tipo_solicitante', value: 'PJ' },
      { op: 'add_item', path: 'socios', values: { nome: 'A', cpf: '529.982.247-25', participacao: 70, e_administrador: false } },
      { op: 'add_item', path: 'socios', values: { nome: 'B', cpf: '111.444.777-35', participacao: 20, e_administrador: false } },
      { op: 'close', path: 'socios' },
    ]);
    expect(state.violations.map((v) => v.rule).sort()).toEqual(['soma_100', 'um_administrador']);
    applyOps(credito, state, [{ op: 'set', path: 'socios[1].participacao', value: 30 }, { op: 'set', path: 'socios[0].e_administrador', value: true }]);
    expect(state.violations).toEqual([]);
  });
});

describe('SessionStore', () => {
  it('InMemoryStore devolve cópias isoladas', async () => {
    const store = new InMemoryStore();
    const s = createSession(campanha, 'abc');
    await store.save(s);
    s.values.nome_campanha = 'mutado';
    expect((await store.get('abc'))!.values.nome_campanha).toBeUndefined();
  });
});
