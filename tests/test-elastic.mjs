import assert from 'node:assert/strict';
import http from 'node:http';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';
const calls = [];
const mock = http.createServer(async (req,res) => {
  let input = '';
  for await (const part of req) input += part;
  const body = input ? JSON.parse(input) : {};
  calls.push({path:req.url,body,method:req.method,auth:req.headers.authorization});
  let result = {ok:true};
  if (req.url.includes('/_pit?')) result = {id:'p1'};
  if (req.url.startsWith('/_search?')) {
    const after = body.search_after;
    result = {pit_id:after ? 'p3':'p2',hits:{hits:after ? [] : [{sort:['time',1],_source:{message:'teste'}}]}};
    if (body.query.bool) {
      const docs=[
        {'@timestamp':'2026-11-26T12:00:00Z','processor.event':'transaction','transaction.id':'root','transaction.name':'Pay','service.name':'Gateway','trace.id':'mcp','transaction.duration.us':100000},
        {'@timestamp':'2026-11-26T12:00:00.010Z','processor.event':'span','span.id':'s','transaction.id':'root','parent.id':'root','span.name':'Charge','service.name':'Gateway','trace.id':'mcp','span.duration.us':20000,'service.target.name':'Provider'}
      ];
      result.hits={total:{value:docs.length},hits:docs.map((_source,i)=>({_source,_id:String(i),_index:'test',sort:[_source['@timestamp'],i]}))};
    }
    if (body.query.term?.['trace.id'] === 'waterfall') {
      const documents = after ? [
        {'processor.event':'span','span.id':'s2','parent.id':'external','event.duration':4500000,'span.type':'external'},
        {'processor.event':'span','span.id':'s3','parent.id':'s2'}
      ] : [
        {processor:{event:'transaction'},transaction:{id:'tx',type:'request',duration:{us:12000}}},
        {processor:{event:'span'},span:{id:'s1',type:'db',subtype:'sql',duration:{us:1250}},parent:{id:'tx'},labels:{region:'br'}},
        ...Array.from({length:48},() => ({'processor.event':'log','span.id':'s1'}))
      ];
      result.hits.hits = documents.map((_source,i) => ({_source,sort:['time',i]}));
    }
  }
  res.end(JSON.stringify(result));
});
mock.listen(0,'127.0.0.1');
await once(mock,'listening');
const url = 'http://127.0.0.1:' + mock.address().port;
const serverPath = fileURLToPath(new URL('../server.mjs', import.meta.url));
const server = spawn(process.execPath,[serverPath],{env:{...process.env,ELASTICSEARCH_URL:url,KIBANA_URL:url,ELASTICSEARCH_API_KEY:'mock-es',KIBANA_API_KEY:'mock-kb'}});
const lines = createInterface({input:server.stdout})[Symbol.asyncIterator]();
let id = 0;
async function rpc(method,params) {
  server.stdin.write(JSON.stringify({jsonrpc:'2.0',id:++id,method,params})+'\n');
  const response = JSON.parse((await lines.next()).value);
  assert.equal(id,response.id);
  return response.result;
}
async function call(name,args) {
  const result = await rpc('tools/call',{name,arguments:args});
  assert.equal(result.isError,false,result.content[0].text);
  return JSON.parse(result.content[0].text);
}
try {
  assert.equal((await rpc('initialize',{protocolVersion:'2025-06-18'})).protocolVersion,'2025-06-18');
  assert.equal((await rpc('tools/list')).tools.length,10);
  assert.equal((await call('investigate',{mode:'waterfall',traceId:'mcp'})).result.timeline[0].ownMs,80);
  assert.equal((await call('getDependencies',{destination:'Provider'})).result.edges[0].from,'Gateway');
  assert.equal((await call('analyzeDependencyImpact',{destination:'Provider'})).result.exposedEntries,1);
  const analyzed = await call('analyzeTrace',{id:'waterfall',limit:2,fields:['labels.region']});
  assert.deepEqual(analyzed.counts,{documents:52,spans:3,transactions:1,spansWithoutDuration:1});
  assert.deepEqual(analyzed.slowestSpans.map(s => [s.id,s.durationMs]),[['s2',4.5],['s1',1.25]]);
  assert.equal(analyzed.slowestSpans[0].parentStatus,'missing');
  assert.equal(analyzed.sequence[0].type,'request');
  assert.equal(analyzed.sequence[1].parentStatus,'observed');
  assert.equal(analyzed.sequence[1].subtype,'sql');
  assert.deepEqual(analyzed.sequence[1].metadata,{'labels.region':'br'});
  assert.equal(analyzed.nextOffset,2);
  const tail = await call('analyzeTrace',{id:'waterfall',offset:2});
  assert.deepEqual(tail.sequence.map(s => s.id),['s2','s3']);
  assert.equal(tail.nextOffset,null);
  await call('logs',{service:'checkout',text:'erro'});
  assert.equal(calls.at(-1).body.query.bool.filter[1].term['service.name'],'checkout');
  assert.equal(calls.at(-1).auth,'ApiKey mock-es');
  await call('kibana',{resource:'data_views',space:'suporte'});
  assert.equal(calls.at(-1).path,'/s/suporte/api/data_views');
  assert.equal(calls.at(-1).auth,'ApiKey mock-kb');
  await call('inspect',{resource:'mappings',index:'logs-*'});
  assert.equal(calls.at(-1).path,'/logs-*/_mapping');
  const options = {id:'abc',kind:'transaction',size:1};
  const first = await call('tracePage',options);
  assert.equal(first.events[0]._source.message,'teste');
  assert.equal(calls.at(-1).body.query.term['transaction.id'],'abc');
  assert.equal(first.cursor.pit,'p2');
  const last = await call('tracePage',{...options,cursor:first.cursor});
  assert.equal(last.cursor,null);
  assert.deepEqual(calls.at(-2).body.search_after,['time',1]);
  assert.deepEqual(calls.at(-1).body,{id:'p3'});
  const count = calls.length;
  assert.equal((await rpc('tools/call',{name:'search',arguments:{index:'../_security',body:{}}})).isError,true);
  assert.equal(calls.length,count);
  process.env.ELASTICSEARCH_URL=url;
  const {events} = await import('../elastic.mjs');
  for await (const event of events({id:'abc',size:1})) { assert.ok(event._source); break; }
  assert.equal(calls.at(-1).method,'DELETE');
  assert.deepEqual(calls.at(-1).body,{id:'p2'});
  console.log('OK: MCP, logs, Kibana Space, mappings, autenticação, paginação, validação de índice e encerramento antecipado.');
} finally {
  server.stdin.end();
  mock.close();
}
