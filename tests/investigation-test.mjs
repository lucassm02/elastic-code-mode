import assert from 'node:assert/strict';
import {investigate,modes} from '../investigate.mjs';
import {field} from '../elastic.mjs';
import {normalize} from '../observations.mjs';
import {onset,periodDiff,metrics,versionComparison,seasonal} from '../periods.mjs';
import {waterfall} from '../waterfall.mjs';
import {dependencies} from '../dependencies.mjs';
process.env.ELASTICSEARCH_URL='http://localhost:9200';
const t=Date.parse('2026-11-26T12:00:00Z');
const hits=[];
function add(trace,ms,kind,id,service,name,duration,parent,more={}) {
  const source={'@timestamp':new Date(t+ms).toISOString(),'trace.id':trace,'processor.event':kind,
    [kind+'.id']:id,'service.name':service,'service.environment':'prod','service.version':'v2',
    [kind+'.name']:name,[kind+'.duration.us']:duration*1000,'event.outcome':'success','parent.id':parent,...more};
  hits.push({_source:source,_id:'d'+hits.length,_index:'observability-test'});
}
function transaction(trace,start,duration,slow) {
  add(trace,start,'transaction','root','Gateway','Pay',duration,null,{'order.id':'order-'+trace,'system.cpu.total.norm.pct':slow?.9:.2});
  const span=(offset,id,name,ms,to,failed)=>add(trace,start+offset,'span',id,'Gateway',name,ms,'root',{'transaction.id':'root','span.type':'external','service.target.name':to,'event.outcome':failed?'failure':'success'});
  span(2,'a','Auth',10,'A',slow);
  add(trace,start+3,'transaction','recv','A','authorize',7,'a');
  add(trace,start+4,'span','sql','A','SELECT 1',3,'recv',{'transaction.id':'recv','span.type':'db','service.target.name':'sql'});
  if(slow){
    span(20,'b','Auth',20,'A',false);
    span(45,'c','Fallback',10,'B',false);
    add(trace,start+5,'error','err','A','timeout',0,'recv',{'error.grouping_key':'timeout','span.id':'a'});
    add(trace,start+6,'log','log','A','warning',0,'recv',{'message':'retry','span.id':'a'});
  }
}
transaction('fast',0,30,false);transaction('slow',60000,100,true);transaction('prior',-60000,32,false);
add('m1',90000,'span','prod','Gateway','publish',2,'root',{'messaging.operation':'publish','message.id':'m'});
add('m2',90012,'transaction','job','Worker','receive',8,null,{'messaging.operation':'process','message.id':'m','span.links':[{'trace.id':'m1','span.id':'prod'}]});
const ranges=new Map();let counter=0,closed=0;
function ok(body){return new Response(JSON.stringify(body),{headers:{'content-type':'application/json'}});}
function matches(hit,f){
  if(f.range){const v=Date.parse(hit._source['@timestamp']);const b=f.range['@timestamp'];return v>=Date.parse(b.gte)&&v<Date.parse(b.lt);}
  if(f.term||f.terms){const [k,v]=Object.entries(f.term||f.terms)[0];return [].concat(v).includes(field(hit._source,k));}
  if(f.bool?.must_not)return !f.bool.must_not.some(c=>matches(hit,c));
  if(f.exists)return field(hit._source,f.exists.field)!=null;
  return true;
}
globalThis.fetch=async (url,opt)=>{
  const path=new URL(url).pathname,body=opt.body&&JSON.parse(opt.body);
  if(path.endsWith('_field_caps'))return ok({fields:{'span.type':{keyword:{searchable:true}}}});
  if(opt.method==='DELETE'){closed++;return ok({succeeded:true});}
  if(path.endsWith('_pit'))return ok({id:'pit'+ ++counter});
  assert.equal(path,'/_search');
  const r=hits.filter(h=>body.query.bool.filter.every(f=>matches(h,f))).sort((a,b)=>a._source['@timestamp'].localeCompare(b._source['@timestamp']));
  const start=body.search_after?.[1]+1||0;
  return ok({hits:{total:{value:r.length},hits:r.slice(start,start+body.size).map((h,i)=>({...h,sort:[h._source['@timestamp'],start+i]}))}});
};
const options={since:new Date(t).toISOString(),until:new Date(t+120000).toISOString(),traceId:'slow',otherTraceId:'fast',businessField:'order.id',businessValue:'order-slow',fields:['span.type'],minutes:1,slowMs:80,n:2};
const results={};
for(const mode of modes) {
  const r=await investigate({...options,mode});
  assert.equal(r.complete,true,mode);
  results[mode]=r.result;
}
const root=results.waterfall.timeline.find(x=>x.id==='root');
assert.equal(root.ownMs,60);
assert.equal(results.period.previous.count,2);
assert.equal(results.patterns.affected,1);
assert.ok(results.patterns.frequent.length);
assert.ok(results.traceDiff.changes.some(x=>x.status==='removed'));
assert.ok(results.dependencies.observedPaths.some(p=>p.services.join('/')==='Gateway/A/sql'));
assert.ok(results.impact.retryCandidates>0);
assert.ok(results.impact.fallbackCandidates>0);
assert.equal(results.errorStory.maskedFailure,true);
assert.equal(results.errors[0].count,1);
assert.equal(results.messages.flows[0].queueWaitMs,10);
assert.equal(results.messages.explicitLinks[0].linkedTrace,'m1');
assert.ok(results.business.timeline.length>1);
assert.ok(results.fields[0].types.keyword);
assert.ok(results.report.markdown.includes('Consultas e cobertura'));
assert.ok(results.database.current.length);
assert.ok(results.repetitions[0].retries.length);
assert.ok(results.masked.examples.some(e=>e.trace==='slow'));
assert.equal(results.messages.explicitLinks[0].target.service,'Gateway');
assert.equal(results.dependencies.asyncPaths[0].waitMs,10);
assert.equal(results.baseline.samples.length,3);
assert.ok(results.examples.p95.trace);
assert.ok(results.instances.length);
assert.ok(results.versions.versions.length);
assert.equal(results.errorStory.correlatedLogs[0].basis,'span_id');
assert.ok(results.dependenciesDiff.changes.some(x=>x.change==='new'));
assert.ok(results.impact.previousEntryResults.exposedEntries);
const datum=(ms,duration,patch={})=>({...normalize(hits[0]),start:t+ms,at:new Date(t+ms).toISOString(),duration,...patch});
const old=[datum(0,10)];
const samples=[datum(0,10),datum(60000,30),datum(120000,50)];
const onsetResult=onset(samples,{since:t,until:t+180000},old,1,1,1.5);
assert.equal(onsetResult.start,new Date(t+60000).toISOString());
assert.equal(periodDiff(samples,old,5).operations[0].excessMs,60);
assert.equal(seasonal([old,samples],[{since:t},{since:t}]).baselineP95.high,50);
const metricRows=samples.map(e=>({...e,source:{cpu:e.duration/100}}));
assert.ok(metrics(metricRows,samples,{since:t},1,['cpu'],10)[0].correlation>.999);
assert.equal(versionComparison([samples[0],{...samples[0],version:'v3'}],1,10).simultaneousBucketCount,1);
const rootRow=datum(0,100,{end:t+100});
const child=(id,start,end)=>({...rootRow,kind:'span',id,parent:'root',start:t+start,end:t+end,duration:end-start});
const wf=waterfall([rootRow,child('x',1,61),child('y',10,70),child('orphan',20,30)].map(e=>e.id==='orphan'?{...e,parent:'absent'}:e));
assert.equal(wf.timeline[0].ownMs,31);
assert.equal(wf.timeline[0].overlapMs,51);
assert.ok(wf.issues.some(i=>i.reason==='missing_parent'));
assert.equal(wf.candidateCriticalChains[0].at(-1).id,'y');
const query=await investigate({...options,mode:'dependencies',origin:'Gateway',destination:'sql'});
assert.ok(query.result.observedPaths.some(p=>p.services.length===3));
const noJointTrace=[...hits.filter(h=>h._source['trace.id']==='slow' && h._source['span.id']!=='sql'),
  ...hits.filter(h=>h._source['trace.id']==='fast' && h._source['span.id']==='sql')].map(normalize);
const composed=dependencies(noJointTrace,{origin:'Gateway',destination:'sql',limit:10});
assert.equal(composed.observedPaths.length,0);
assert.ok(composed.composedPaths.some(p=>p.services.length===3));
const partial=await investigate({...options,mode:'period',maxDocs:2});
assert.equal(partial.complete,false);
assert.equal(partial.coverage.reduce((n,c)=>n+c.read,0),2);
assert.equal(closed,counter);
console.log('OK: '+modes.length+' modos, vínculos observados, ranking, comparações, mensageria, limite global e encerramento dos PITs.');
