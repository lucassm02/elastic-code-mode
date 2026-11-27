import {field} from './elastic.mjs';
import {group,evidence,stats,values,nodes,roots} from './observations.mjs';
import {hierarchy,summary} from './waterfall.mjs';
import {messageFlows} from './history.mjs';

function canonical(name,aliases) {
  if(!name) return null;
  return aliases && Object.hasOwn(aliases,name)?aliases[name]:name;
}
function external(e) {
  return field(e.source,'service.target.type')||e.subtype||e.type||'external';
}
export function dependencyData(rows,o,includePaths=true) {
  const calls=[], journeys=[];
  const byTrace=group(rows.filter(e=>e.trace),e=>e.trace);
  for(const [trace,r] of byTrace) {
    const h=hierarchy(r);
    const entries=o.operation || o.service ? r.filter(e=>e.kind==='transaction' &&
      (!o.operation||e.name===o.operation) && (!o.service||e.service===o.service) && (!o.environment||e.env===o.environment)):roots(r);
    const entriesById=new Map(entries.filter(e=>e.id).map(e=>[e.id,e]));
    const entryFor=e=>{
      const visited=new Set();
      while(e && !visited.has(e)){
        if(entriesById.has(e.id)) return entriesById.get(e.id);
        visited.add(e);e=h.byId.get(e.parent);
      }
    };
    const traceCalls=[];
    for(const e of h.spans) {
      const parent=h.byId.get(e.parent);
      const receiver=e.kind==='span'?(h.children.get(e.id)||[]).find(c=>c.kind==='transaction'):null;
      const direct=e.kind==='transaction'&&parent?.kind==='transaction'&&e.service!==parent.service;
      if(!direct && (e.kind!=='span'||(!receiver&&!e.target))) continue;
      const from=canonical(direct?parent.service:e.service,o.aliases),to=canonical(receiver?.service || (direct?e.service:e.target),o.aliases);
      if(!from||!to) continue;
      const entry=entryFor(e);
      if((o.operation||o.service)&&!entry) continue;
      const env=(direct?parent.env:e.env)||entry?.env;
      if(o.environment&&env!==o.environment) continue;
      const callee=receiver||(direct?e:null);
      const call={from,to,environment:env??null,destinationEnvironment:callee?.env??env??null,
        originalTarget:e.target||callee?.service,type:callee?'service':external(e),sourceOperation:(direct?parent.name:h.byId.get(e.tx)?.name)||entry?.name,
        entry:entry&&summary(entry),entryOutcome:entry?.outcome,source:summary(e),receiver:callee&&summary(callee),
        basis:callee?'parent_id':'exit_span_target',deltaMs:receiver?.duration!=null&&e.duration!==null?e.duration-receiver.duration:null,
        duration:e.duration,failed:e.failed||Boolean(callee?.failed),trace,start:e.start,end:e.end,tx:e.tx,parent:e.parent,id:e.id,
        name:e.name,service:e.service,outcome:e.outcome,doc:e.doc,index:e.index,at:e.at};
      calls.push(call);traceCalls.push(call);
    }
    if (!includePaths) continue;
    const byNode=new Map(traceCalls.map(c=>[c.id,c]));
    for(const last of traceCalls) {
      let cursor=h.byId.get(last.id);
      const path=[],seen=new Set();
      while(cursor&&!seen.has(cursor)){
        seen.add(cursor);
        const edge=byNode.get(cursor.id);
        if(edge) path.push(edge);
        cursor=h.byId.get(cursor.parent);
      }
      path.reverse();
      if(path.length && (!o.origin||path.some(c=>c.from===o.origin)) && (!o.destination||last.to===o.destination)){
        const pos=o.origin?path.findIndex(c=>c.from===o.origin):0;
        const route=path.slice(pos);
        if(route.every((c,i)=>!i||c.from===route[i-1].to))
          journeys.push({trace,services:[route[0].from,...route.map(c=>c.to)],evidence:route.map(c=>c.source)});
      }
    }
  }
  return {calls,journeys};
}
const edgeKey=c=>JSON.stringify([c.environment,c.from,c.destinationEnvironment,c.to,c.sourceOperation]);
const eligible=(c,o)=>(!o.origin||c.from===o.origin)&&(!o.destination||c.to===o.destination);
function makeEdges(calls,o) {
  return [...group(calls.filter(c=>eligible(c,o)),edgeKey)].map(([key,r])=>({
    key:JSON.parse(key),from:r[0].from,to:r[0].to,type:r[0].type,sourceOperation:r[0].sourceOperation,
    ...stats(r),traces:values(r,c=>c.trace).length,aliases:values(r,c=>c.originalTarget),examples:r.slice(0,3).map(c=>({basis:c.basis,caller:c.source,receiver:c.receiver,deltaMs:c.deltaMs}))
  })).sort((a,b)=>b.count-a.count);
}
export function dependencies(rows,o) {
  const {calls,journeys}=dependencyData(rows,o);
  const edges=makeEdges(calls,o);
  const filtered=calls.filter(c=>eligible(c,o));
  const byEntry=group(filtered,c=>JSON.stringify([c.trace,c.entry?.id]));
  const allEntries=rows.filter(e=>e.kind==='transaction'&&(!o.service||e.service===o.service)&&(!o.operation||e.name===o.operation)&&(!o.environment||e.env===o.environment));
  const exposed=[...byEntry.values()].filter(r=>r[0].entry);
  const relationships=[];
  for(const r of byEntry.values()) {
    for(let i=1;i<r.length;i++) {
      const a=r[i-1],b=r[i];
      relationships.push({first:a.to,second:b.to,relation:a.end>b.start?'overlap':'ordered',trace:a.trace,evidence:[a.source,b.source]});
      if(relationships.length>=o.limit) break;
    }
    if(relationships.length>=o.limit) break;
  }
  const observed=journeys.sort((a,b)=>b.services.length-a.services.length);
  const pathGroups=group(observed,p=>JSON.stringify(p.services));
  const routes=[...pathGroups.values()].slice(0,o.limit).map(r=>({...r[0],traces:values(r,e=>e.trace).length}));
  // Composed paths use environment-scoped nodes. Only observed paths carry a trace ID as evidence.
  const composed=[];
  let examinedEdges=0;
  if(o.origin&&o.destination) {
    const outgoing=group(calls,c=>JSON.stringify([c.environment,c.from]));
    function visit(env,name,path,seen) {
      if(path.length>5||composed.length>=o.limit||examinedEdges>=5000)return;
      for(const r of group(outgoing.get(JSON.stringify([env,name]))||[],c=>JSON.stringify([c.destinationEnvironment,c.to])).values()) {
        if(++examinedEdges>5000 || composed.length>=o.limit)break;
        const c=r[0],key=JSON.stringify([c.destinationEnvironment,c.to]);
        if(seen.has(key))continue;
        const next=[...path,c.to];
        if(c.to===o.destination){if(!pathGroups.has(JSON.stringify(next)))composed.push({services:next,basis:'aggregated edges'});}
        else visit(c.destinationEnvironment,c.to,next,new Set([...seen,key]));
      }
    }
    for(const env of values(calls.filter(c=>c.from===o.origin),c=>c.environment??'')) visit(env||null,o.origin,[o.origin],new Set());
  }
  const messageFields=o.messageFields||['messaging.message.id','message.id','messaging.message.conversation_id'];
  const asyncPaths=[];
  for(const flow of messageFlows(rows.filter(e=>!o.environment||e.env===o.environment),messageFields,Math.max(o.limit,100))){
    const producers=flow.steps.filter(s=>s.role==='producer');
    for(const consumer of flow.steps.filter(s=>s.role==='consumer')){
      const producer=producers.filter(p=>p.start<=consumer.start).at(-1);
      if(!producer)continue;
      const from=canonical(producer.service,o.aliases),to=canonical(consumer.service,o.aliases);
      if(!eligible({from,to},o)||(o.service&&![producer.service,consumer.service].includes(o.service))||
        (o.operation&&![producer.operation,consumer.operation].includes(o.operation)))continue;
      asyncPaths.push({from,queue:producer.destination||consumer.destination,to,correlation:flow.correlation,
        producer,consumer,waitMs:producer.durationMs!==null&&producer.end<=consumer.start?consumer.start-producer.end:null});
      if(asyncPaths.length>=o.limit)break;
    }
    if(asyncPaths.length>=o.limit)break;
  }
  return {totalEdges:edges.length,edges:edges.slice(0,o.limit),observedPaths:routes,composedPaths:composed,asyncPaths,
    composedSearch:{maxHops:5,examinedEdges,edgeBudgetReached:examinedEdges>=5000},
    conditionalUsage:{eligibleTransactions:allEntries.length,linkedEntries:exposed.length,callsPerLinkedEntry:exposed.length?exposed.reduce((n,r)=>n+r.length,0)/exposed.length:null},
    ordering:relationships};
}
function entryOutcomes(calls,o) {
  const outcomes=[];
  for(const r of group(calls,c=>JSON.stringify([c.trace,c.entry?.id])).values()) {
    const hits=r.filter(c=>eligible(c,o));if(!hits.length)continue;
    const failed=hits.find(c=>c.failed);
    const later=failed?r.filter(c=>c.start>=failed.end&&c!==failed&&!c.failed&&c.outcome==='success'&&c.from===failed.from&&c.parent===failed.parent):[];
    const retry=later.find(c=>c.to===failed?.to&&c.name===failed?.name);
    const fallback=later.find(c=>c.to!==failed?.to);
    outcomes.push({trace:r[0].trace,entry:r[0].entry,entryOutcome:r[0].entryOutcome,failedCall:failed?.source,
      calls:hits.length,retryCandidate:retry?.source,fallbackCandidate:fallback?.source});
  }
  return outcomes;
}
function outcomeCounts(outcomes) {
  return {exposedEntries:outcomes.filter(x=>x.entry).length,exposedTraces:values(outcomes,x=>x.trace).length,
    failedEntries:outcomes.filter(x=>x.entry?.failed).length,recoveredEntries:outcomes.filter(x=>x.failedCall&&x.entryOutcome==='success').length,
    retryCandidates:outcomes.filter(x=>x.retryCandidate).length,fallbackCandidates:outcomes.filter(x=>x.fallbackCandidate).length};
}
export function impact(rows,prev,o) {
  const now=dependencyData(rows,o,false).calls, old=dependencyData(prev,o,false).calls;
  const outcomes=entryOutcomes(now,o),oldOutcomes=entryOutcomes(old,o);
  const a=makeEdges(now,o), b=makeEdges(old,o);
  const diff=[];
  const cur=new Map(a.map(e=>[JSON.stringify(e.key),e])),prior=new Map(b.map(e=>[JSON.stringify(e.key),e]));
  for(const k of new Set([...cur.keys(),...prior.keys()])) {
    const current=cur.get(k),previous=prior.get(k);
    diff.push({key:JSON.parse(k),change:!previous?'new':!current?'absent':'present',current,previous,deltaCalls:(current?.count||0)-(previous?.count||0)});
  }
  const changes=diff.sort((x,y)=>Math.abs(y.deltaCalls)-Math.abs(x.deltaCalls)).slice(0,o.limit);
  const buckets=group(now.filter(c=>eligible(c,o)),c=>Math.floor(c.start/(o.minutes*60000)));
  const entryBuckets=group(outcomes.filter(x=>x.entry),x=>Math.floor(Date.parse(x.entry.at)/(o.minutes*60000)));
  const incident=[...new Set([...buckets.keys(),...entryBuckets.keys()])].sort((a,b)=>a-b).map(i=>{
    const r=buckets.get(i)||[],entry=entryBuckets.get(i)||[];
    return {since:new Date(i*o.minutes*60000).toISOString(),...stats(r),entryResults:outcomeCounts(entry),
      entryP95:stats(entry.map(x=>({duration:x.entry.durationMs,failed:x.entry.failed}))).p95,
      byDestination:values(r,c=>c.to).slice(0,o.limit),example:r.find(c=>c.failed)?.source||r[0]?.source||entry[0]?.entry};
  });
  return {changes,...outcomeCounts(outcomes),previousEntryResults:outcomeCounts(oldOutcomes),
    operations:[...group(outcomes,x=>JSON.stringify([x.entry?.service,x.entry?.operation]))].map(([operation,r])=>({operation:JSON.parse(operation),entries:r.length,failures:r.filter(x=>x.entry?.failed).length})).slice(0,o.limit),
    examples:outcomes.slice(0,o.limit),incident:incident.slice(0,o.limit)};
}
