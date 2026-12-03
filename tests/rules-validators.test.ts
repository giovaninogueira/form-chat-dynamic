import { describe, expect, it } from 'vitest';
import { collectVars, evalLogic, holds, scopeFor } from '../src/rules/logic';
import type { FieldNode } from '../src/schema/types';
import { isValidCNPJ, isValidCPF } from '../src/validators/documents';
import { validateField } from '../src/validators/field';
import { crossValidators } from '../src/validators/registry';
import { parseBoolean, parseByType, parseNumberBR } from '../src/validators/types';

const f = (type: FieldNode['type'], extra: Partial<FieldNode> = {}): FieldNode => ({ kind: 'field', id: 'x', label: 'X', type, ...extra });

describe('regras com escopo', () => {
  const root = { orcamento: 300000, influenciadores: [] };
  const influencer = { _id: 'a', nome: 'João', contrato: 'cache' };
  const rede = { _id: 'b', plataforma: 'youtube' };
  const ctx = scopeFor([root, influencer, rede]);

  it('$item é o container imediato, $parent o de cima, $root a raiz', () => {
    expect(holds({ '==': [{ var: '$item.plataforma' }, 'youtube'] }, ctx)).toBe(true);
    expect(holds({ '==': [{ var: '$parent.contrato' }, 'cache'] }, ctx)).toBe(true);
    expect(evalLogic({ var: '$root.orcamento' }, ctx)).toBe(300000);
    expect(evalLogic({ var: 'orcamento' }, ctx)).toBe(300000);
  });

  it('lógica ausente é sempre verdadeira; years_since calcula idade', () => {
    expect(holds(undefined, ctx)).toBe(true);
    expect(evalLogic({ years_since: '2000-01-01' }, {}) as number).toBeGreaterThanOrEqual(26);
  });

  it('collectVars ignora variáveis com escopo de elemento (some/all)', () => {
    const logic = { and: [{ var: '$root.x' }, { some: [{ var: 'redes' }, { '>=': [{ var: 'seguidores' }, 1] }] }] };
    expect(collectVars(logic)).toEqual(['$root.x', 'redes']);
  });
});

describe('parsers de tipo', () => {
  it('números e dinheiro em pt-BR', () => {
    expect(parseNumberBR('R$ 1.234,56')).toBe(1234.56);
    expect(parseNumberBR('300 mil')).toBe(300000);
    expect(parseNumberBR('120k')).toBe(120000);
    expect(parseNumberBR('1,2 mi')).toBe(1200000);
    expect(parseNumberBR('5 milhões')).toBe(5000000);
    expect(parseNumberBR('1.200.000')).toBe(1200000);
    expect(parseNumberBR('abc')).toBeNull();
  });

  it('booleanos e enums por alias', () => {
    expect(parseBoolean('sim, vamos')).toBe(true);
    expect(parseBoolean('não tem')).toBe(false);
    const contrato = f('enum', { options: [{ value: 'cache', label: 'cachê', aliases: ['pagamento fixo'] }, { value: 'comissao', label: 'comissão', aliases: [] }] });
    expect(parseByType('Cachê', contrato)).toEqual({ ok: true, value: 'cache' });
    expect(parseByType('é por comissão', contrato)).toEqual({ ok: true, value: 'comissao' });
    expect(parseByType('troca', contrato).ok).toBe(false);
  });

  it('datas, documentos, telefone, CEP, e-mail', () => {
    expect(parseByType('28/02/2027', f('date'))).toEqual({ ok: true, value: '2027-02-28' });
    expect(parseByType('31/02/2027', f('date')).ok).toBe(false);
    expect(parseByType('10/10/2015', f('date', { validation: { min_age: 18 } })).ok).toBe(false);
    expect(isValidCPF('52998224725')).toBe(true);
    expect(isValidCPF('52998224724')).toBe(false);
    expect(isValidCPF('11111111111')).toBe(false);
    expect(isValidCNPJ('11222333000181')).toBe(true);
    expect(isValidCNPJ('11222333000182')).toBe(false);
    expect(parseByType('(11) 98765-4321', f('phone_br'))).toEqual({ ok: true, value: '+5511987654321' });
    expect(parseByType('11 8765-4321x', f('phone_br')).ok).toBe(true);
    expect(parseByType('119876', f('phone_br')).ok).toBe(false);
    expect(parseByType('01310100', f('cep'))).toEqual({ ok: true, value: '01310-100' });
    expect(parseByType('a@b', f('email')).ok).toBe(false);
  });

  it('arrays: únicos e com limites', () => {
    const arr = f('array', { item_type: 'enum', options: ['post', 'story', 'reels'].map((v) => ({ value: v, label: v, aliases: [] })), validation: { max_items: 2 } });
    expect(parseByType('post e reels', arr)).toEqual({ ok: true, value: ['post', 'reels'] });
    expect(parseByType('post, post', arr).ok).toBe(false);
    expect(parseByType('post, story, reels', arr).ok).toBe(false);
  });

  it('valores normalizados são idempotentes (revalidação de estado)', () => {
    for (const [type, raw] of [['cpf', '529.982.247-25'], ['phone_br', '(11) 98765-4321'], ['cep', '01310-100'], ['money', '300 mil'], ['date', '01/12/2026']] as const) {
      const once = parseByType(raw, f(type));
      expect(once.ok).toBe(true);
      expect(parseByType((once as { value: unknown }).value, f(type))).toEqual(once);
    }
  });
});

describe('validadores cruzados', () => {
  const host = crossValidators.host_by_platform;
  const run = (plataforma: string, url: string) => host(url, { container: { plataforma }, root: {}, field: f('url'), args: {} });

  it('aceita o host da plataforma e extrai o handle normalizado', () => {
    expect(run('instagram', 'https://www.instagram.com/Maria.Souza/')).toMatchObject({ ok: true, derived: { handle: '@maria.souza' } });
    expect(run('tiktok', 'https://tiktok.com/@joao')).toMatchObject({ ok: true, derived: { handle: '@joao' } });
    expect(run('youtube', 'https://youtu.be/canal')).toMatchObject({ ok: true });
    expect(run('youtube', 'https://youtube.com/c/meucanal')).toMatchObject({ derived: { handle: '@meucanal' } });
    expect(run('x', 'https://twitter.com/fulano')).toMatchObject({ ok: true });
    expect(run('twitch', 'https://twitch.tv/streamer')).toMatchObject({ ok: true });
    expect(run('kwai', 'https://kwai.com/@k')).toMatchObject({ ok: true });
  });

  it('recusa host errado, http, IP, localhost e links de post', () => {
    expect(run('youtube', 'https://instagram.com/maria')).toMatchObject({ ok: false, error: expect.stringContaining('não é do youtube') });
    expect(run('instagram', 'http://instagram.com/maria')).toMatchObject({ ok: false, error: expect.stringContaining('https') });
    expect(run('instagram', 'https://10.0.0.1/maria')).toMatchObject({ ok: false, error: expect.stringContaining('IP') });
    expect(run('instagram', 'https://localhost/maria')).toMatchObject({ ok: false });
    expect(run('instagram', 'https://instagram.com/p/abc123')).toMatchObject({ ok: false, error: expect.stringContaining('perfil') });
    expect(run('instagram', 'https://evilinstagram.com/maria')).toMatchObject({ ok: false });
  });

  it('validateField combina tipo + regras ($value e escopo) + validador cruzado', () => {
    const fim = f('date', { validation: { rules: [{ logic: { '>': [{ var: '$value' }, { var: '$item.inicio' }] }, message: 'fim antes do início' }] } });
    expect(validateField(fim, '01/01/2027', [{}, { inicio: '2027-02-01' }])).toEqual({ ok: false, error: 'fim antes do início' });
    expect(validateField(fim, '01/03/2027', [{}, { inicio: '2027-02-01' }]).ok).toBe(true);
  });
});
