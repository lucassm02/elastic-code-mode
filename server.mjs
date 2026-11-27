import { createInterface } from 'node:readline';
import * as elastic from './elastic.mjs';
import {investigate, getDependencies, analyzeDependencyImpact, modes} from './investigate.mjs';
import {manageDashboard, manageRule} from './kibana-authoring.mjs';
import {displayResult, resolveZone, setTimeZone} from './time-display.mjs';

const string = {type:'string'};
const integer = {type:'integer'};
const oneOf = (...values) => ({type:'string', enum:values});
const investigationInputs = {
  since:{type:'string',description:'ISO 8601 timestamp with a time zone. Period analyses default to the last 30 minutes.'},until:string,
  index:string,service:string,operation:string,environment:string,origin:string,destination:string,
  query:{type:'object',description:'Additional Query DSL filter applied to documents before reconstruction.'},
  compare:oneOf('previous','day','week'),previousSince:string,previousUntil:string,
  traceId:string,otherTraceId:string,spanId:string,limit:integer,
  fields:{type:'array',items:string},messageFields:{type:'array',items:string},
  businessField:string,businessValue:{type:['string','number']},dataViewId:string,space:string,
  aliases:{type:'object',additionalProperties:string},minutes:integer,weeks:integer,n:integer,maxN:integer,
  cohort:oneOf('slow','error'),slowMs:{type:'number'},minCount:integer,factor:{type:'number'},
  maxDocs:integer,maxPages:integer,maxSeconds:integer
};
const timeZone = {type:'string',description:'Response display zone: UTC, BRT (America/Sao_Paulo), or an IANA identifier.'};
function tool(name, description, properties, required = [], readOnlyHint = true) {
  return {name, description, inputSchema:{type:'object',properties:{timeZone,...properties},required,additionalProperties:false},annotations:{readOnlyHint}};
}
const catalog = [
  tool('setTimeZone','Change the display time zone for this session, or use scope=profile to save the user default across restarts.',{timeZone,scope:oneOf('session','profile')},['timeZone'],false),
  tool('manageRule','Create or update a Kibana alert rule with a native rule body, or enable/disable it by ID. space overrides KIBANA_SPACE. Actions on enabled rules may notify configured connectors.',{
    operation:oneOf('create','update','enable','disable'),space:string,id:string,body:{type:'object'}},['operation'],false),
  tool('manageDashboard','Create a Kibana dashboard or update saved object attributes in the selected space. Update requires id and the current version. On create use libraryPanels to arrange existing visualizations.',{
    operation:oneOf('create','update'),space:string,id:string,attributes:{type:'object'},references:{type:'array',items:{type:'object'}},version:string,
    libraryPanels:{type:'array',items:{type:'object',properties:{id:string,type:oneOf('lens','visualization','search','map')},required:['id','type']}}},['operation','attributes'],false),
  tool('investigate','Investigate latency, trace quality, regressions, span patterns, errors, messaging, metrics, and dependencies. Check complete and coverage before drawing conclusions. Supply traceId for waterfall, errorStory, and quality. For traceDiff, also supply otherTraceId.',{mode:oneOf(...modes),...investigationInputs},['mode']),
  tool('getDependencies','Explore callers and direct or indirect dependency paths. Use service and operation to select entry transactions, origin and destination to navigate the graph, and aliases for equivalent names.',investigationInputs),
  tool('analyzeDependencyImpact','Compare dependency edges and entry outcomes over time. Filter by destination and select a window and reference period to inspect changes, candidate retries, and fallbacks.',investigationInputs),
  tool('analyzeTrace','Analyze all matching documents by trace.id or transaction.id. Returns the longest spans in milliseconds and a chronological sequence with parentId links. Select extra metadata with fields. Pass nextOffset as offset to continue.',{id:string,kind:oneOf('trace','transaction'),index:string,top:integer,offset:integer,limit:integer,fields:{type:'array',items:string}},['id']),
  tool('inspect','Inspect cluster health, indices, aliases, mappings, and settings.',{resource:oneOf('health','indices','resolve','settings','mappings','cluster_settings'),index:string},['resource']),
  tool('kibana','Read Kibana resources in a space. Use rule_types, connectors and library items to prepare alert rules and dashboards. Supply id for one item.',{resource:oneOf('status','spaces','data_views','data_view','dashboards','dashboard','rules','rule','rule_types','connectors','library'),space:string,id:string,page:integer,perPage:integer},['resource']),
  tool('search','Run a Query DSL search with filters, aggregations, and field selection. Reduce size or narrow _source for large results.',{index:string,body:{type:'object'}},['index','body']),
  tool('logs','Read logs by time range, service, and phrase in message. Defaults to the last 15 minutes.',{index:string,since:string,until:string,service:string,text:string,size:integer}),
  tool('tracePage','Read full documents by trace.id or transaction.id. Repeat with the same filters and the returned cursor until cursor is null. To expand a transaction across services, look up its trace.id.',{kind:oneOf('trace','transaction'),id:string,index:string,size:integer,cursor:{type:'object',properties:{pit:string,after:{type:'array'}},required:['pit','after']}},['id']),
  tool('closeCursor','Release the point-in-time snapshot when stopping a paginated read early.',{pit:string},['pit'])
];
const resultText = (value, isError = false) => ({isError,content:[{type:'text',text:typeof value === 'string' ? value : JSON.stringify(value)}]});
async function dispatch(req) {
  switch (req.method) {
    case 'initialize': {
      const versions = ['2025-11-25','2025-06-18','2025-03-26','2024-11-05'];
      const requested = req.params?.protocolVersion;
      return {protocolVersion:versions.includes(requested) ? requested : versions[0],capabilities:{tools:{}},serverInfo:{name:'elastic-code-mode',version:'1.2.0'}};
    }
    case 'ping': return {};
    case 'tools/list': return {tools:catalog};
    case 'tools/call': {
      const {name,arguments:args = {}} = req.params || {};
      if (!catalog.some(t => t.name === name)) throw Error('Ferramenta desconhecida.');
      const handler = {investigate,getDependencies,analyzeDependencyImpact,manageDashboard,manageRule,setTimeZone}[name] ?? elastic[name];
      try {
        const zone=resolveZone(args.timeZone);
        const data=await handler(args);
        const response=resultText(displayResult(data,zone));
        response.content.push({type:'text',text:'Display time zone: '+zone+'. Raw cursors, sort keys, queries and editable object definitions retain their source values.'});
        return response;
      }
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
