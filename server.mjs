import { createInterface } from 'node:readline';
import * as elastic from './elastic.mjs';
import {investigate, getDependencies, analyzeDependencyImpact, modes} from './investigate.mjs';

const string = {type:'string'};
const integer = {type:'integer'};
const oneOf = (...values) => ({type:'string', enum:values});
const investigationInputs = {
  since:{type:'string',description:'ISO 8601 com fuso; padrão de 30 min para análises por período.'},until:string,
  index:string,service:string,operation:string,environment:string,origin:string,destination:string,
  query:{type:'object',description:'Filtro Query DSL aplicado aos documentos antes da reconstrução.'},
  compare:oneOf('previous','day','week'),previousSince:string,previousUntil:string,
  traceId:string,otherTraceId:string,spanId:string,limit:integer,
  fields:{type:'array',items:string},messageFields:{type:'array',items:string},
  businessField:string,businessValue:{type:['string','number']},dataViewId:string,
  aliases:{type:'object',additionalProperties:string},minutes:integer,weeks:integer,n:integer,maxN:integer,
  cohort:oneOf('slow','error'),slowMs:{type:'number'},minCount:integer,factor:{type:'number'},
  maxDocs:integer,maxPages:integer,maxSeconds:integer
};
function tool(name, description, properties, required = []) {
  return {name, description, inputSchema:{type:'object',properties,required,additionalProperties:false},annotations:{readOnlyHint:true}};
}
const catalog = [
  tool('investigate','Investigue duração, qualidade, regressões, padrões de N spans, erros, mensageria, métricas e dependências. Confira complete e coverage antes de generalizar. Para waterfall/errorStory/quality informe traceId; traceDiff também requer otherTraceId.',{mode:oneOf(...modes),...investigationInputs},['mode']),
  tool('getDependencies','Mapa, consumidores reversos e caminhos diretos/indiretos. Use service e operation para limitar a entrada, origin/destination para navegar e aliases para nomes equivalentes.',investigationInputs),
  tool('analyzeDependencyImpact','Impacto no resultado da entrada, exemplos de retries e fallback, mudanças no mapa e cronologia. Filtre por destination, informe a janela e compare com a referência.',investigationInputs),
  tool('analyzeTrace','Analise todos os documentos por trace.id ou transaction.id. Retorna spans mais demorados em ms e sequência cronológica de spans e transações com vínculos parentId. fields seleciona metadados adicionais. Use nextOffset em offset para continuar.',{id:string,kind:oneOf('trace','transaction'),index:string,top:integer,offset:integer,limit:integer,fields:{type:'array',items:string}},['id']),
  tool('inspect','Leia saúde, índices, aliases, mappings e configurações.',{resource:oneOf('health','indices','resolve','settings','mappings','cluster_settings'),index:string},['resource']),
  tool('kibana','Consulte status, spaces ou data views. data_view requer id.',{resource:oneOf('status','spaces','data_views','data_view'),space:string,id:string},['resource']),
  tool('search','Execute Query DSL, inclusive filtros, agregações e seleção de campos. Para saídas grandes, reduza size ou _source.',{index:string,body:{type:'object'}},['index','body']),
  tool('logs','Leia logs por intervalo, serviço e frase em message. Padrão de 15 minutos.',{index:string,since:string,until:string,service:string,text:string,size:integer}),
  tool('tracePage','Leia documentos completos por trace.id ou transaction.id. Repita com os mesmos filtros e cursor até cursor=null. Para expandir uma transação, busque seu trace.id.',{kind:oneOf('trace','transaction'),id:string,index:string,size:integer,cursor:{type:'object',properties:{pit:string,after:{type:'array'}},required:['pit','after']}},['id']),
  tool('closeCursor','Libere o PIT ao interromper uma leitura paginada.',{pit:string},['pit'])
];
const resultText = (value, isError = false) => ({isError,content:[{type:'text',text:typeof value === 'string' ? value : JSON.stringify(value)}]});
async function dispatch(req) {
  switch (req.method) {
    case 'initialize': {
      const versions = ['2025-11-25','2025-06-18','2025-03-26','2024-11-05'];
      const requested = req.params?.protocolVersion;
      return {protocolVersion:versions.includes(requested) ? requested : versions[0],capabilities:{tools:{}},serverInfo:{name:'elastic-code-mode',version:'1.1.0'}};
    }
    case 'ping': return {};
    case 'tools/list': return {tools:catalog};
    case 'tools/call': {
      const {name,arguments:args = {}} = req.params || {};
      if (!catalog.some(t => t.name === name)) throw Error('Ferramenta desconhecida.');
      const handler = {investigate,getDependencies,analyzeDependencyImpact}[name] ?? elastic[name];
      try { return resultText(await handler(args)); }
      catch (err) { return resultText(err.message,true); }
    }
    default: throw Object.assign(Error('Método desconhecido.'),{code:-32601});
  }
}
async function handle(line) {
  let id = null;
  let reply;
  try {
    const req = JSON.parse(line);
    if (req.id === undefined) return;
    id = req.id;
    reply = {result:await dispatch(req)};
  } catch (err) {
    reply = {error:{code:err instanceof SyntaxError ? -32700 : err.code || -32602,message:err.message}};
  }
  process.stdout.write(JSON.stringify({jsonrpc:'2.0',id,...reply}) + '\n');
}
createInterface({input:process.stdin}).on('line',handle);
