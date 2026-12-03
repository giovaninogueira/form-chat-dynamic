# form-chatbot

Chatbot de **preenchimento guiado de formulários complexos**. O formulário é uma árvore de nós: campos, grupos (subfluxos) e grupos repetíveis aninhados em profundidade arbitrária, com regras condicionais. O bot conduz o usuário, pede o que falta, valida, tira dúvidas, aceita correções, remoções, desfazer e recomeços.

**Princípio central:** o LLM não é dono do fluxo. Schema, regras, validação, estado, navegação e a decisão de "terminou" são código determinístico. O LLM só (1) traduz a mensagem em operações estruturadas, (2) reescreve perguntas e (3) responde dúvidas a partir das fontes do schema/FAQ.

```bash
npm install
npm test                 # 100% com provider mock, sem rede
npm run schema:check     # valida todos os examples/schema.*.json
npm run chat             # CLI (campanha); npm run chat -- credito
npm run dev              # API + simulador estilo Slack em http://localhost:3000 (PORT=3333 para trocar)
```

Provedores (`LLM_PROVIDER`): `mock` (padrão, regras/regex, determinístico), `anthropic` (`ANTHROPIC_API_KEY`, `LLM_MODEL` padrão `claude-opus-5-5`) e `gemini` (`GEMINI_API_KEY`, `LLM_MODEL` padrão `gemini-2.5-flash`). Variáveis podem ficar em `.env` (veja `.env.example`). Com `DEBUG_TURNS=1` cada turno gera um log JSON estruturado (intent, ops, erros de validação, frame, pilha, ações).

## Arquitetura

```
src/
  schema/        tipos zod dos nós, loader com validação semântica, schema:check
  rules/         json-logic com escopo ($root/$parent/$item), operações today/years_since
  validators/    parsers por tipo (pt-BR), CPF/CNPJ, URL https, validadores cruzados, regras custom de grupo
  state/         paths (índice ↔ _id), applyOps, reconcile, regras de grupo, pendências, snapshots/undo, SessionStore
  llm/           LLMProvider + Mock/Anthropic/Gemini, prompts, schema zod/JSON da interpretação
  orchestrator/  loop de turno, navegação em profundidade com pilha de frames, respostas
  knowledge/     FAQ com busca por palavra-chave
  channels/      roteador de conversas, adaptador Slack (Block Kit/Events/Interactivity), simulador web
  api/           Fastify: /sessions, /sessions/:id/messages, /sessions/:id/state, /slack/*, / (simulador)
  cli/           readline
examples/        2 schemas, faq.json, scenarios/*.json
tests/           cenários, propriedade, unidades
```

**Entrada e saída agnósticas.** O orquestrador recebe texto e devolve um `BotReply` neutro (`text`, `kind`, `options` de resposta rápida, `phase`, `frame`). Cada canal só traduz I/O: o `ConversationRouter` mapeia `(canal, conversa)` para uma sessão, e os adaptadores renderizam (`toSlackMessage` gera Block Kit). O simulador em `/` renderiza exatamente o payload Block Kit que o Slack receberia. Para outro canal (WhatsApp, Teams...), crie um adaptador que chame `router.receive({ channel, conversationId, text })` e renderize o `BotReply`.

**Slack de verdade:** crie um app, aponte Event Subscriptions (`message.channels`/`message.im`) para `/slack/events` e Interactivity para `/slack/interactions`, e defina `SLACK_BOT_TOKEN` e `SLACK_SIGNING_SECRET`. Cada thread vira uma sessão; `/novo credito-empresarial` inicia outro formulário.

## Loop de turno

1. Carrega a sessão, calcula o que está sendo perguntado (`nextAsk`) e monta o contexto do LLM: frame atual, pendências do frame, índice compacto dos itens (`influenciadores[1].redes[0] = Maria › instagram @maria`) e catálogo do schema, nunca a árvore de valores.
2. `interpretTurn` devolve JSON validado por zod (intent + ops). Se vier JSON inválido ou um caminho inexistente, há 1 retry informando o erro. Se falhar de novo, o bot responde "não entendi, pode reformular?" sem tocar no estado.
3. Executa por intent:
   - `answer`/`edit`: faz um **preview** (dry run). Se a mudança descarta valores (decisão que esconde subárvore) ou remove itens, descreve o que sai e o que passará a ser pedido e pede confirmação. Se não, aplica: o que é válido é gravado, e o que falhou volta com o motivo do validador.
   - `remove`: confirmação listando os sub-itens. `restart`/`restart_section`: confirmação + snapshot.
   - `ask_why`/`ask_example`/`ask_other`/`dont_know`: responde com `help` do nó ou FAQ, sem alterar o estado. Sem fonte, diz que não sabe e oferece um humano.
   - Referência ambígua: o LLM devolve `candidates` e o bot pergunta qual, sem chutar. `goto`: empilha um frame. `undo`: restaura o último snapshot. `locked`: recusa.
4. Toda mutação passa por **`applyOps`**: valida cada op, grava histórico, roda `reconcile` (reavalia visibilidade/obrigatoriedade da árvore inteira até um ponto fixo, descarta valores de nós que deixaram de se aplicar, recalcula campos derivados, status e regras de grupo), guarda snapshot para undo e devolve as pendências.
5. Navegação: próximo nó = primeira pendência em profundidade dentro do frame do topo da pilha. Itens parciais vêm antes da pergunta-portão; abaixo de `min_items` pede item; no `max_items` fecha e avisa. Frames concluídos são desempilhados ("voltando para onde estávamos"). Até 3 campos simples irmãos são perguntados juntos; campos de decisão (referenciados por regras), enums, booleanos e arrays vão sozinhos.
6. `renderQuestion` reescreve o rascunho determinístico (o mock devolve o rascunho). Sem pendências e com todos os grupos `closed`, a fase passa a `reviewing` com resumo. Só `confirm` + `canSubmit` levam a `submitted`. Depois disso, edições são recusadas com `messages.after_submit`.

## Schema

Nós: `field` (`type`, `required`, `required_if`, `visible_if`, `aliases`, `validation`, `locked`, `computed`, `default`, `help {why, example, format, where_to_find, options_explained, privacy}`), `group` (namespace de valores + `visible_if`) e `repeatable_group` (`min_items`, `max_items`, `item_name`, `item_label` `{{campo}}`, `ask_first`/`ask_more`, `group_rules`, `fields`). Seções não criam namespace e definem a ordem.

Regras recebem `{...raiz, $root, $parent, $item}`: `$item` é o container imediato (item do grupo repetível ou objeto do grupo), `$parent` o container acima. Em `validation.rules` também existe `$value`.

`group_rules`: `unique` (`items: "redes[*]"`, `key`), `sum_lte` (`field`, `max` em json-logic), `min_count_where` (`where` por item, `when` opcional, `min`) e `custom` (`fn` registrada). Por padrão, `unique`/`sum_lte` checam sempre e as demais só com o grupo fechado (`check` sobrescreve). Violações não descartam valores: o bot explica e aponta os itens.

O loader recusa, com mensagem clara: ids duplicados no mesmo nível, referências `$item/$parent/$root` inválidas, ciclos de visibilidade, enums sem opção ou literais fora das opções, `options_explained` órfão, validadores e funções custom desconhecidos.

### Como adicionar um validador

```ts
// src/validators/registry.ts
crossValidators.cnpj_ativo = (value, { container, root, field, args }) =>
  consulta(value) ? { ok: true } : { ok: false, error: 'CNPJ inativo na Receita' };
// pode devolver { ok: true, value: normalizado, derived: { campo_calculado: x } }
```

Use no schema: `"validation": { "cross": { "name": "cnpj_ativo", "args": {} } }`. Regras de grupo custom vão em `customGroupRules` e são usadas com `{ "type": "custom", "fn": "nome" }`.

### Como adicionar um tipo de campo

1. Inclua o nome em `FIELD_TYPES` (`src/schema/types.ts`).
2. Implemente o parser em `scalar` (`src/validators/types.ts`). Ele deve normalizar e ser **idempotente**, porque o estado é revalidado a cada mudança.
3. Opcional: formatação em `formatValue` (`src/state/tree.ts`), detecção no mock (`parseAttrs`) e, se for "simples" (pode ir em lote), adicione-o a `SIMPLE` em `orchestrator/nav.ts`.

Um tipo de **nó** novo exige: zod em `nodeZ`, indexação/checagens no loader, travessia em `walk`/`collectPending`/`reconcile` e o caso correspondente em `applyOps`.

## Trocar o SessionStore por banco

`SessionState` é JSON puro. Implemente a interface e passe-a em `createApp({ store })`:

```ts
class PgStore implements SessionStore {
  async get(id) { const r = await db.query('select state from sessions where id=$1', [id]); return r.rows[0]?.state; }
  async save(s) { await db.query('insert into sessions(id,state) values($1,$2) on conflict(id) do update set state=$2', [s.sessionId, s]); }
  async delete(id) { await db.query('delete from sessions where id=$1', [id]); }
}
```

Para concorrência, salve com versão (`state.turn`) e rejeite gravações desatualizadas. Se o histórico e os snapshots crescerem demais, eles podem ir para tabelas próprias.

## Cenários

Cada arquivo em `examples/scenarios/*.json` é `{ name, schema, steps: [{ user, expect }] }`. `{ "prefix": "nome" }` expande uma sequência de `_prefixes.json`. Asserções em `expect`: `kind`, `intent`, `phase`, `frame`, `contains`/`not_contains`, `options`, `pending`, `unchanged` (valores e grupos idênticos ao passo anterior), `values` (caminho legível → valor; `{"$exists": false}`), `count` e `groups` (`open`/`closed`). O mock entende `#badjson` (1ª resposta quebrada) e `#badjson-sempre`.

Cobertos: 1) caminhos felizes dos dois schemas · 2) mensagem única com itens e sub-itens · 3) item a item com portões · 4) reabrir grupo e voltar pela pilha · 5) referência ambígua · 6) URL com host errado/http/IP e handle duplicado · 7) cachê→comissão · 8) remover + undo · 9) desligar influenciadores + undo · 10) dúvida no meio da rede · 11) FAQ e pergunta sem fonte · 12) adiantar campo + goto · 13) locked, edição no resumo, envio, edição após envio · 14) regras cruzadas do crédito · 15) JSON inválido → retry → fallback · 16) teste de propriedade (`tests/property.test.ts`): sequências aleatórias com seed + um solver que completa o formulário, verificando que nenhum nó invisível guarda valor, não há `_id` duplicado, a pilha não aponta para nó inexistente e `canSubmit` implica todos os obrigatórios válidos em todos os níveis, todos os grupos fechados e nenhuma regra violada.

## Dados de teste válidos

| Tipo | Valores |
|---|---|
| CPF | 529.982.247-25 · 111.444.777-35 · 390.533.447-05 · 123.456.789-09 · 987.654.321-00 · 246.813.579-28 |
| CNPJ | 11.222.333/0001-81 · 11.444.777/0001-61 · 12.345.678/0001-95 · 98.765.432/0001-98 |

São números de teste: os dígitos verificadores são válidos, mas não pertencem a pessoas ou empresas reais conhecidas.
