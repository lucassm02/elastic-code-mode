# Elastic Code Mode

Use o Elastic Code Mode para responder perguntas sobre logs, traces, regressões e dependências. O Codex e o Claude Code compartilham dez ferramentas MCP. Scripts locais podem importar `elastic.mjs` para leitura e `investigate.mjs` para análise. As permissões são as da identidade configurada em cada serviço.

## Antes de começar

Clone o repositório e execute os comandos deste guia a partir da raiz do projeto.

```powershell
git clone https://github.com/lucassm02/elastic-code-mode.git
cd elastic-code-mode
```

1. No PowerShell 7+, rode `node --version` e confirme Node.js 22 ou superior. O leitor usa apenas bibliotecas do Node.
2. Abra o terminal na pasta deste README. Mantenha todos os arquivos `.mjs` juntos em um caminho estável, pois o cliente usa essa pasta para iniciar o processo.
3. Tenha em mãos as URLs base do Elasticsearch e do Kibana, a identificação do Space e uma credencial de leitura. Conecte a VPN se esses serviços forem internos.

## Conectar ao ambiente

No Windows, o servidor lê `.elastic-code-mode.json` na pasta do seu perfil de usuário ao iniciar. Crie esse arquivo localmente com as URLs base acessíveis pela sua máquina e as credenciais correspondentes. Preserve o prefixo de caminho se houver proxy reverso.

```json
{
  "ELASTICSEARCH_URL": "https://elastic.exemplo.com:9200",
  "ELASTICSEARCH_API_KEY": "chave-encoded-do-elasticsearch",
  "KIBANA_URL": "https://kibana.exemplo.com",
  "KIBANA_API_KEY": "chave-encoded-aceita-pelo-kibana",
  "KIBANA_SPACE": "default",
  "APM_INDICES": "traces-apm*,apm-*,logs-*"
}
```

O arquivo contém segredos em texto simples. Guarde-o com acesso restrito ao seu usuário. Também é possível fornecer essas propriedades como variáveis de ambiente do processo MCP ou indicar outro arquivo com `ELASTIC_CODE_MODE_CONFIG`. Para autenticação básica, substitua a propriedade de API key por `ELASTICSEARCH_USER` e `ELASTICSEARCH_PASSWORD`, ou `KIBANA_USER` e `KIBANA_PASSWORD`. Para CA privada, configure `NODE_EXTRA_CA_CERTS` no ambiente do Node antes de iniciar.

Para busca e metadados, use uma identidade com `read` e `view_index_metadata` nos índices de interesse. Inspeções de cluster e CAT indices podem exigir `monitor` no cluster e nos índices. A leitura do Kibana depende dos privilégios do Space e do recurso. Ajuste `APM_INDICES` para incluir os data streams e aliases da sua instalação, inclusive logs próprios correlacionados por `trace.id`.

Para abrir o arquivo pessoal no terminal, use `notepad.exe (Join-Path $HOME '.elastic-code-mode.json')`. Salve como JSON em UTF-8, com o nome exato, e reinicie o cliente após alterar a configuração. A chave de API é o valor `encoded` fornecido pelo Elastic. O leitor acrescenta o prefixo de autenticação.

## Ativar no Codex

Registre o servidor a partir da pasta do projeto, confirme o caminho do script e abra um novo chat no Codex.

```powershell
codex mcp add elastic-code-mode -- node (Resolve-Path ./server.mjs).Path
codex mcp get elastic-code-mode
```

## Ativar no Claude Code

No PowerShell, na pasta deste README, execute os comandos abaixo. O escopo `user` disponibiliza o leitor nos seus projetos locais. Os dois clientes compartilham o mesmo arquivo de credenciais do usuário.

```powershell
claude --version
$servidorElastic = (Resolve-Path ./server.mjs).Path
$nodeElastic = (Get-Command node.exe).Source
claude mcp add --transport stdio --scope user elastic-code-mode -- $nodeElastic $servidorElastic
claude mcp get elastic-code-mode
```

Inicie `claude` no projeto em que trabalha e abra `/mcp`. Confirme que o servidor aparece conectado. Em seguida peça **“Use elastic-code-mode para listar as data views do meu Space e consultar a saúde do Elasticsearch.”** O primeiro pedido verifica Kibana e o segundo verifica Elasticsearch. Para remover o registro do Claude Code, execute `claude mcp remove --scope user elastic-code-mode`. [Referência MCP do Claude Code](https://code.claude.com/docs/en/mcp)

## Investigar uma requisição lenta

1. **Encontre a transação.** Peça “Busque transações do serviço checkout dos últimos 30 minutos, ordene por duração e mostre nome, tipo, transaction.id e trace.id”. Se você já tem o ID, comece pelo próximo passo.
2. **Escolha o alcance.** Use `kind: "transaction"` para analisar os documentos que carregam aquela `transaction.id`. Para acompanhar a requisição ao atravessar serviços, use a `trace.id` retornada e `kind: "trace"`.
3. **Compare durações.** Peça “Analise a trace TR substituindo TR pela minha trace.id. Quais são os cinco spans mais demorados? Inclua serviço, operação, tipo, subtipo e duração em ms”.
4. **Leia a sequência.** Peça “Mostre a sequência de transações e spans por início e indique o pai de cada evento, inclusive quando ele pertence a outro serviço”. A ordem de início vem de `@timestamp`. Os vínculos vêm de `parent.id`. Spans irmãos podem se sobrepor, e a duração de um pai pode incluir tempo de seus filhos. Somar essas durações pode contar o mesmo intervalo mais de uma vez.
5. **Abra o contexto do span.** Peça “Para o span mais lento, mostre labels de região, ambiente e destino, se disponíveis. Em seguida procure os erros e logs da mesma trace perto do início do span”. Para o documento original use `tracePage` ou `search`.

### Parâmetros da análise

Exemplo de argumentos para `analyzeTrace`. Substitua o ID pelo valor real.

```json
{
  "id": "TRACE_ID",
  "kind": "trace",
  "top": 5,
  "offset": 0,
  "limit": 50,
  "fields": ["service.environment", "labels.region", "span.destination.service.resource", "transaction.sampled"]
}
```

| Resultado | Como interpretar |
| --- | --- |
| `counts` | Conta documentos lidos, spans, transações e spans sem duração válida. Logs correlacionados entram na contagem de documentos. |
| `slowestSpans` | Ranking de todo o conjunto consultado. O leitor converte `span.duration.us` para ms ou usa `event.duration` em nanossegundos. Spans sem duração continuam na sequência. |
| `sequence` | Transações e spans por início, com posição a partir de zero, ID, serviço, nome, tipo, duração e campos adicionais existentes. Spans também podem trazer subtipo e ação. |
| `parentStatus` | `observed` indica pai encontrado no conjunto, `missing` indica ID de pai sem evento correspondente e `unspecified` indica ausência do ID de pai. |
| `nextOffset` | Se houver um número, repita a análise com esse valor em `offset`. Cada chamada abre uma nova leitura do índice. Para manter o mesmo snapshot durante a paginação, use `tracePage`. |

O padrão retorna os dez spans mais demorados e até cem linhas da sequência. Use `limit: 0` para obter apenas ranking e contagens. Os máximos por chamada são 100 para `top`, 500 para `limit` e 20 caminhos em `fields`. A ferramenta analisa eventos Elastic APM identificados por `processor.event` como `span` ou `transaction`. Retenção, amostragem, instrumentação, permissões e abrangência dos índices afetam o que é possível observar. O ranking mede a duração registrada de cada span, incluindo operações filhas. [Campos do Elastic APM](https://www.elastic.co/guide/en/apm/server/current/exported-fields-apm-span.html)

## Referência rápida das ferramentas

| Ferramenta | Uso e principais argumentos |
| --- | --- |
| `investigate` | Escolha um dos 23 modos documentados na seção de investigações avançadas. O retorno inclui consulta, cobertura e resultado. |
| `getDependencies` | Consulte origens, destinos e caminhos, com exemplos das chamadas e transações receptoras. |
| `analyzeDependencyImpact` | Compare vínculos entre períodos e relacione falhas nas dependências aos desfechos de entrada. |
| `inspect` | Escolha `resource` entre `health`, `indices`, `resolve`, `mappings`, `settings` e `cluster_settings`. Restrinja por `index` nas operações de índice. |
| `kibana` | Use `status`, `spaces`, `data_views` ou `data_view` em `resource`. Para uma data view específica, passe `id`. Use `space` para substituir o Space configurado. |
| `logs` | Filtre com `index`, `since`, `until`, `service`, `text` e `size`. |
| `search` | Passe `index` e `body` com Query DSL. Use `_source` para selecionar as colunas e `aggs` para resumir dados. |
| `analyzeTrace` | Informe `id` e, opcionalmente, `kind`, `index`, `fields`, `top`, `limit` e `offset`. |
| `tracePage` | Informe `id`, `kind` e opcionalmente `index`, `size` (1–500) e o `cursor` retornado pela página anterior. |
| `closeCursor` | Passe `pit` do cursor para liberar uma leitura interrompida. |

## Consultas no chat

- “Quais índices e data streams correspondem a logs-*? Mostre o mapping de service.name.”
- “Nos últimos 30 minutos, agregue os erros por serviço e mostre uma mensagem de exemplo por serviço.”
- “Busque esta transaction.id, extraia o trace.id e percorra todas as páginas. Mostre a sequência de serviços, spans e erros.”

`search` recebe o corpo da Search API em Query DSL e retorna a resposta original, inclusive agregações, total e indicadores de timeout. `logs` usa campos ECS, retorna até 100 eventos por padrão e aceita índice, intervalo, serviço, frase e tamanho. Use `search` para schemas próprios.

`tracePage` preserva os documentos retornados e ordena por timestamp com desempate no snapshot (PIT). Reenvie o cursor com o mesmo ID, tipo e índice até obter `cursor: null`. Se parar antes, passe o campo `pit` a `closeCursor`. O cursor expira após dois minutos de inatividade. Se expirar, reinicie a leitura. O resultado cobre os eventos indexados, retidos e visíveis nos padrões consultados. A correlação entre serviços usa `trace.id`.

## Code Mode em JavaScript

Execute como arquivo `.mjs` ao lado de `elastic.mjs`, ou ajuste o caminho do import. O gerador percorre todas as páginas e libera o snapshot ao encerrar. O exemplo resume serviços localmente, inclusive em traces grandes.

```js
import { events } from './elastic.mjs';

const contagem = new Map();
for await (const { _source } of events({ kind: 'trace', id: process.argv[2] })) {
  const nome = _source.service?.name ?? _source['service.name'] ?? '(sem serviço)';
  contagem.set(nome, (contagem.get(nome) ?? 0) + 1);
}
console.table(Object.fromEntries(contagem));
```

Salve como `resumo.mjs` e execute `node ./resumo.mjs SUA_TRACE_ID`. Para um relatório pronto, o módulo também exporta `analyzeTrace`. Por exemplo, este comando no PowerShell consulta os três spans mais demorados sem imprimir a sequência inteira.

```powershell
node --input-type=module -e "import { analyzeTrace } from './elastic.mjs'; const r = await analyzeTrace({id:process.argv[1],top:3,limit:0}); console.table(r.slowestSpans);" SUA_TRACE_ID
```

## Investigações avançadas

Abra um novo chat do Codex ou reconecte o servidor no Claude Code para atualizar a lista de ferramentas. Você pode fazer a pergunta em linguagem natural. Para reproduzir manualmente, os nomes abaixo são valores de `mode` na ferramenta `investigate`.

### Uma requisição

| Modo | Pergunta e funcionamento |
| --- | --- |
| `waterfall` | “Onde a trace T gastou tempo?” Envie `traceId`. A linha do tempo contém o início relativo, pai, duração, tempo próprio e trechos descobertos. O cálculo desconta a união dos intervalos dos filhos diretos visíveis dentro do pai. A cadeia crítica candidata segue o último filho contido a terminar em cada nível. Paralelismo e execução assíncrona exigem confirmação antes de atribuir causalidade. |
| `quality` | Localize IDs duplicados, pais ausentes, duração inválida, spans fora da janela do pai e sinais de amostragem ou descarte. Um filho que termina após o pai pode ser legítimo em um fluxo assíncrono. |
| `traceDiff` | Compare `traceId` (antes) e `otherTraceId` (depois). O alinhamento usa serviço, operação, tipo, subtipo, destino e número da ocorrência. Retorna chamadas acrescentadas, removidas e diferenças de duração. |
| `errorStory` | Recupere o primeiro erro observado, a propagação, os retries candidatos, o resultado de entrada e os logs. Use `spanId` para focar o vínculo exato. Logs sem trace podem aparecer com associação aproximada por serviço e janela de cinco segundos. |

### Muitas requisições e comparação temporal

| Modo | Pergunta e funcionamento |
| --- | --- |
| `period` | Compare contagem, erros, média e p50/p95/p99 por operação. A resposta inclui participação no tráfego, efeito da mudança de composição sobre a média, variação dentro das operações e excesso acumulado estimado em ms. Valores negativos indicam redução. |
| `baseline` | Compare a janela com a mesma janela UTC em semanas anteriores. `weeks` aceita 1–8. O resultado traz os volumes de cada semana e a faixa empírica dos p95 observados. |
| `onset` | Identifique o começo de dois intervalos consecutivos degradados em relação à janela de referência. Ajuste `minutes`, `factor` (padrão 1,5) e `minCount` (5). A série inclui intervalos vazios, volume e exemplos para conferir a mudança. |
| `versions` | Compare versões por ambiente, serviço e operação. `simultaneous` restringe a comparação aos intervalos em que pelo menos duas versões receberam tráfego. |
| `instances` | Investigue concentração em nó, pod ou host. Para comparar por zona e réplica, informe os nomes reais desses campos em `fields`. A saída traz volume, taxa de erro, percentis e exemplos. |
| `metrics` | Escolha campos numéricos em `fields` e um `index` que inclua transações e métricas. Por intervalo, compare média da métrica e p95 de latência. Examine picos, primeira subida de pelo menos 50% e correlação de Pearson quando houver pelo menos três pares com variância. |
| `examples` | Obtenha IDs de traces com duração mediana, próximas do p95, com falha e representativas de cada formato observado. |

Os períodos aceitam `since` (inclusivo) e `until` (exclusivo), em ISO 8601 com fuso. A janela padrão dos modos por período são os últimos 30 minutos. Em análises por trace, omitir as duas datas pesquisa todo o período disponível. Use `compare: "previous"`, `"day"` ou `"week"` para deslocar uma janela de mesma duração. Use `previousSince` e `previousUntil` para uma referência explícita, inclusive quando o horário local tiver mudado. Para comparações fechadas, informe dois limites absolutos já transcorridos.

### Padrões, banco, erros e mensageria

| Modo | Pergunta e funcionamento |
| --- | --- |
| `patterns` | Compare traces lentas e normais da mesma operação ou use `cohort: "error"` para separar as entradas com falha. Defina `slowMs` ou use o p95 observado. `n` e `maxN` delimitam comprimentos de 2 a 12 spans. São contabilizadas cadeias pai–filho e sequências de irmãos sem sobreposição. Veja ocorrências, traces distintas de cada grupo, diferença de prevalência, exemplos, formatos e primeira divergência entre operações modais em cada posição. |
| `repetitions` | Detecte possíveis N+1 e retries. Agrupe por trace, transação, pai, serviço, destino e operação normalizada. Confira número de repetições, sobreposição, tempo ocupado e intervalo entre tentativas. O resultado informa quando o retry foi inferido após uma falha. |
| `database` | Compare consultas de banco normalizadas nos dois períodos. Veja frequência, duração por execução e soma de tempo de spans para separar aumento de custo e aumento de volume. |
| `errors` | Agrupe por chave de erro do Elastic ou por mensagem normalizada, tipo, causa e frames disponíveis. Veja histórico por hora, versões, serviços e primeira/última ocorrência observadas nas janelas pesquisadas. |
| `masked` | Encontre entradas que concluíram com sucesso apesar de falha interna ou retry observado. Abra os exemplos para conferir se houve recuperação, fallback ou uma falha paralela independente. |
| `messages` | Correlacione publicação e consumo por ID de mensagem. Use `messageFields` para indicar campos próprios. Examine vínculos explícitos entre traces, espera em fila, duração do consumo, múltiplos consumos e flags de redelivery. Um ID de conversa compartilhado pode juntar várias mensagens; confira os documentos antes de concluir duplicidade. |
| `business` | Informe `businessField` e `businessValue` para buscar pedido, NSU ou outro ID exato. O leitor recupera os documentos coincidentes e expande até mil IDs de trace identificados dentro da janela e orçamento. Use campo de correspondência exata conforme o mapping. |
| `fields` | Descubra tipos, capacidades de busca/agregação, documentos que contêm o campo e exemplos de valores. Use `fields` para selecionar metadados próprios. As capacidades vêm da API de field capabilities, e a cobertura vem dos documentos lidos. |

### Dependências

Comece com **“Mostre quais operações do Gateway chamaram o Provedor A, direta ou indiretamente. Abra um exemplo de cada caminho.”** Em `getDependencies`, use `destination` para navegar dos consumidores para o destino, `origin` para as saídas de um serviço e os dois campos para procurar caminhos. `service` e `operation` selecionam a transação de entrada. Para incluir operações de vários serviços, deixe esses filtros de entrada vazios.

```json
{
  "origin": "Gateway",
  "destination": "Provedor A",
  "environment": "prod",
  "since": "2026-11-26T14:00:00-03:00",
  "until": "2026-11-26T14:30:00-03:00",
  "aliases": {"api.provedor-a.exemplo": "Provedor A"}
}
```

| Resultado | Como investigar |
| --- | --- |
| `edges` | Ver consumidores, operações de origem, destinos, ambiente, volume de chamadas, traces distintas, falhas, p95 e exemplos por par. Um span de saída informa o destino registrado. Um pai ligado à transação receptora permite comparar os dois lados e ver `deltaMs`. |
| `observedPaths` | Abrir um caminho direto ou indireto reconstruído pelos pais na mesma trace. Cada salto mantém sua evidência. |
| `asyncPaths` | Seguir produtor, fila quando identificada e consumidor, inclusive em traces diferentes. O resultado preserva o campo e o valor que sustentam a associação. |
| `composedPaths` | Encontrar rotas possíveis a partir de arestas agregadas de diversas traces. A busca explora até cinco saltos e informa seu orçamento. |
| `conditionalUsage` e `ordering` | Comparar entradas expostas, chamadas por entrada e relação temporal entre chamadas consecutivas. Para medir participação em uma operação específica, selecione serviço e operação de entrada. |
| `messages` | Complementar o mapa quando há produtor, fila e consumidor. Os campos de correlação e span links podem conectar traces diferentes. |

Use **`analyzeDependencyImpact`** com os mesmos filtros e `compare` para investigar um incidente. A ferramenta compara arestas novas, desaparecidas e existentes, separa requisições expostas e com falha, mostra recuperações observadas e exemplos de retry ou fallback candidatos. A série por intervalo relaciona saúde do vínculo, resultado de entrada e volume. Os mesmos resultados estão disponíveis via `investigate` com `mode: "dependencies"`, `"dependenciesDiff"` ou `"impact"`.

**Exemplo de leitura.** Se uma chamada ao Provedor A falha e outra ao B tem sucesso sob o mesmo pai, aparece um candidato a fallback. Use a evidência para conferir a regra da aplicação. Se apenas o cliente está instrumentado, o leitor consegue medir o tempo observado pelo cliente; decompor esse tempo entre rede e execução remota exige informação adicional.

### Relatório e reprodução por código

`report` gera Markdown em `result.markdown`, com janela, métricas por operação, IDs, filtros, consulta e cobertura. Informe `dataViewId` e configure `KIBANA_URL` para incluir links de documento do Discover. Use o ID de uma data view que cubra os índices da investigação. O exemplo abaixo salva o relatório localmente. Execute como arquivo `.mjs` junto aos módulos.

```js
import { writeFile } from 'node:fs/promises';
import { investigate } from './investigate.mjs';

const args = {
  mode: 'report', service: 'Gateway', environment: 'prod',
  since: '2026-11-26T14:00:00-03:00', until: '2026-11-26T14:30:00-03:00',
  compare: 'previous', maxDocs: 20000, maxPages: 50
};
const { result, complete, coverage } = await investigate(args);
await writeFile('incidente.md', result.markdown, 'utf8');
console.log({ complete, coverage });
```

### Orçamento e interpretação

- `maxDocs` limita documentos em toda a investigação (padrão 5.000, máximo 100.000). `maxPages` limita páginas (30, máximo 1.000). `maxSeconds` controla o início de novas páginas (45, máximo 600). Uma requisição em andamento ou o fechamento do snapshot pode ultrapassar esse prazo. O leitor reserva parte do orçamento para a referência e para buscas de correlação.
- Cada busca usa um snapshot PIT, ordenado por timestamp crescente. `coverage` traz índice, consulta, documentos elegíveis, lidos, páginas e traces distintas observadas. `complete: false` significa que ao menos uma busca ficou incompleta. O recorte cronológico pode enviesar percentis e padrões. Uma janela menor, índices específicos ou um orçamento maior podem melhorar a cobertura.
- `limit` limita as tabelas de exemplos (padrão 25, máximo 250). A completude se refere às buscas. Os resultados também dependem da retenção, da amostragem e da instrumentação. Uma trace cortada pelas bordas da janela pode ter pais ou filhos ausentes mesmo com cobertura completa.
- `query` aceita um filtro Query DSL adicional aplicado antes da reconstrução. Filtrar diretamente por tipo de span, nome de serviço ou ID de mensagem pode remover documentos necessários ao grafo. Para restringir uma operação mantendo chamadas downstream, prefira os argumentos de entrada `service` e `operation`.
- Para execuções grandes de padrões, comece com `n` e `maxN` pequenos e o serviço/operação de interesse. Datas, duração e resultado usam os campos do Elastic APM/ECS. Campos personalizados de métricas, identificação de negócio e mensagens precisam ser informados conforme o seu mapping.

### Reexecutar os testes

Na pasta deste README, execute os dois comandos abaixo. O primeiro exercita todos os modos com respostas simuladas do Elasticsearch. O segundo inicia o processo MCP por stdio e usa um servidor HTTP temporário em loopback. Ambos usam dados de teste.

```powershell
node ./tests/investigation-test.mjs
node ./tests/test-elastic.mjs
```

## Diagnóstico

| Sintoma | O que verificar |
| --- | --- |
| Cliente conecta ao MCP, mas a primeira consulta pede uma URL | Confirme o nome e a localização do JSON no perfil que iniciou o cliente. Reinicie o processo após editar o arquivo. |
| HTTP 401 ou 403 | Verifique a credencial do serviço chamado, sua validade e o acesso ao índice ou Space. Teste uma busca no índice autorizado se a identidade tiver acesso restrito ao monitoramento do cluster. |
| Falha de conexão ou de certificado | Confira VPN, host, porta, prefixo do proxy e CA. O cliente aceita HTTPS remoto e HTTP em loopback. |
| A análise encontra documentos, mas retorna zero spans | Inspecione `_source` com `tracePage`. Confira `processor.event`, índices de APM e `transaction.sampled`. Se usar schema próprio, consulte os campos reais via `search`. |
| Pai ausente em uma consulta por transação | Repita por `trace.id` para incluir o serviço chamador. Se continuar ausente, confira a cobertura dos índices e a retenção. |
| Claude Code não encontra o servidor | No mesmo usuário, execute `claude mcp get elastic-code-mode`. Confira os caminhos de Node e do script e use `/mcp` para inspecionar a conexão. |

## Migrar do Elastic Reader

Registre `elastic-code-mode` no cliente que você usa e confira a conexão. Se o registro antigo ainda estiver presente, remova-o com `codex mcp remove elastic-reader` ou `claude mcp remove --scope user elastic-reader`, conforme o cliente.

O servidor procura o arquivo indicado por `ELASTIC_CODE_MODE_CONFIG`, seguido da variável anterior `ELASTIC_READER_CONFIG`. Sem caminho explícito, ele usa `.elastic-code-mode.json` no perfil do usuário e aceita `.elastic-reader.json` como alternativa. Para adotar o novo nome, renomeie o arquivo de configuração no seu perfil.
