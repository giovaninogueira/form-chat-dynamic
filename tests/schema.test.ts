import { describe, expect, it } from 'vitest';
import { loadExampleSchemas } from '../src/app';
import { loadSchema, SchemaError } from '../src/schema/loader';

const base = (children: unknown[]) => ({ id: 't', title: 'T', version: '1', sections: [{ id: 's', label: 'S', children }] });
const field = (id: string, extra: Record<string, unknown> = {}) => ({ kind: 'field', id, label: id, type: 'string', ...extra });
const errorsOf = (raw: unknown) => {
  try {
    loadSchema(raw);
    return [];
  } catch (e) {
    return (e as SchemaError).errors;
  }
};

describe('schema loader', () => {
  it('carrega os dois exemplos com a complexidade pedida', () => {
    const s = loadExampleSchemas();
    const fields = (id: string) => [...s.get(id)!.nodes.values()].filter((n) => n.node.kind === 'field').length;
    expect(fields('campanha-influenciadores')).toBeGreaterThanOrEqual(50);
    expect(fields('credito-empresarial')).toBeGreaterThanOrEqual(40);
    expect(s.get('campanha-influenciadores')!.decisions.has('influenciadores.contrato')).toBe(true);
  });

  it('rejeita ids duplicados no mesmo nível (inclusive entre seções)', () => {
    const raw = { id: 't', title: 'T', version: '1', sections: [{ id: 'a', label: 'A', children: [field('x')] }, { id: 'b', label: 'B', children: [field('x')] }] };
    expect(errorsOf(raw).join()).toMatch(/id duplicado no mesmo nível: x/);
  });

  it('aceita o mesmo id em níveis diferentes', () => {
    expect(errorsOf(base([field('nome'), { kind: 'group', id: 'g', label: 'G', children: [field('nome')] }]))).toEqual([]);
  });

  it('valida referências $item/$parent/$root', () => {
    const raw = base([{
      kind: 'repeatable_group', id: 'itens', label: 'I', item_name: 'i', item_label: '{{nome}}', ask_more: '?',
      fields: [field('nome'), field('extra', { visible_if: { '==': [{ var: '$item.inexistente' }, 'x'] } }), field('ok', { visible_if: { var: '$root.topo' } })],
    }, field('topo', { type: 'boolean' })]);
    const errs = errorsOf(raw);
    expect(errs.join()).toMatch(/referência inválida "\$item.inexistente"/);
    expect(errs.join()).not.toMatch(/\$root.topo/);
  });

  it('detecta ciclos de visibilidade', () => {
    const raw = base([
      field('a', { type: 'boolean', visible_if: { var: 'b' } }),
      field('b', { type: 'boolean', visible_if: { var: 'a' } }),
    ]);
    expect(errorsOf(raw).join()).toMatch(/ciclo de dependência/);
  });

  it('exige enums coerentes (options, literais e options_explained)', () => {
    const raw = base([
      field('tipo', { type: 'enum', options: ['a', 'b'], help: { options_explained: { c: '?' } } }),
      field('x', { visible_if: { '==': [{ var: 'tipo' }, 'zzz'] } }),
      field('vazio', { type: 'enum' }),
    ]);
    const errs = errorsOf(raw).join('\n');
    expect(errs).toMatch(/"zzz" não é opção de tipo/);
    expect(errs).toMatch(/options_explained cita opção inexistente "c"/);
    expect(errs).toMatch(/vazio: enum sem options/);
  });

  it('valida group_rules e validadores registrados', () => {
    const raw = base([{
      kind: 'repeatable_group', id: 'g', label: 'G', item_name: 'i', item_label: '{{a}}', ask_more: '?',
      group_rules: [{ id: 'r', type: 'custom', fn: 'nao_existe', message: 'm' }, { id: 'u', type: 'unique', key: ['zz'], message: 'm' }],
      fields: [field('a', { type: 'url', validation: { cross: 'nao_existe' } })],
    }]);
    const errs = errorsOf(raw).join('\n');
    expect(errs).toMatch(/função custom desconhecida/);
    expect(errs).toMatch(/key inexistente "zz"/);
    expect(errs).toMatch(/validador cruzado desconhecido/);
  });

  it('erros estruturais vêm com caminho legível', () => {
    expect(errorsOf({ id: 't' }).join()).toMatch(/title/);
  });
});
