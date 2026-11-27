import {field} from './elastic.mjs';
import {evidence,group,values,roots} from './observations.mjs';
import {summary} from './waterfall.mjs';
import {repetitions} from './patterns.mjs';
export function errorKey(e) {
  const ex=field(e.source,'error.exception');
  const exception=Array.isArray(ex)?ex[0]:ex;
  const frames=exception?.stacktrace || [];
  const msg=String(exception?.message || field(e.source,'error.message') || field(e.source,'message') || e.name || '')
    .replace(/\b[\da-f]{8}-[\da-f-]{27,}\b|\b\d+\b|\b[\da-f]{20,}\b/gi,'?');
  return field(e.source,'error.grouping_key') || JSON.stringify([exception?.type,msg,exception?.cause?.[0]?.type,
    frames.slice(0,3).map(f=>[f.module,f.function,f.filename])]);
}
export function errorHistory(rows,previous,limit) {
  const isError=e=>e.kind==='error'||e.failed||['error','fatal'].includes(String(field(e.source,'log.level')).toLowerCase());
  const groups=group(previous.filter(isError),errorKey);
  return [...group(rows.filter(isError),errorKey)].map(([key,r])=>{
    const old=groups.get(key)||[];
    return {signature:key,count:r.length,previous:old.length,status:old.length?'seen_in_reference':'absent_in_reference',
      firstObserved:evidence(old[0]||r[0]),lastObserved:evidence(r.at(-1)),versions:values(r,e=>e.version),services:values(r,e=>e.service),
      examples:r.slice(0,3).map(evidence),byHour:[...group(r,e=>e.at?.slice(0,13))].slice(0,limit).map(([hour,events])=>({hour,count:events.length,versions:values(events,e=>e.version)}))};
  }).sort((a,b)=>b.count-a.count).slice(0,limit);
}
export function story(rows,trace,logs,limit,spanId) {
  const r=rows.filter(e=>e.trace===trace);
  // O timestamp de uma transação é seu início. O resultado final é conhecido no encerramento.
  const failureAt=e=>['transaction','span'].includes(e.kind)&&e.duration!==null?e.end:e.start;
  const failureSummary=e=>({...summary(e),observedAt:new Date(failureAt(e)).toISOString(),
    timeBasis:['transaction','span'].includes(e.kind)&&e.duration!==null?'end_from_duration':'event_timestamp'});
  const failed=r.filter(e=>e.failed&&Number.isFinite(failureAt(e))).sort((a,b)=>failureAt(a)-failureAt(b));
  const firstFailure=failed[0];
  const focus=(spanId && r.find(e=>e.kind==='span'&&e.id===spanId)) || firstFailure || r[0];
  const matched=[];
  if(focus) for(const e of logs.filter(e=>e.kind==='log'||e.kind==='error')) {
    const span=field(e.source,'span.id');
    const basis=span && span===(spanId||field(focus.source,'span.id')) && e.trace===trace?'span_id':
      e.trace===trace?'trace_id':!e.trace && e.service && e.service===focus.service && Math.abs(e.start-focus.start)<=5000 &&
      (!e.instance||!focus.instance||e.instance===focus.instance)?'service_time_5s':null;
    if(basis) matched.push({basis,...summary(e),message:field(e.source,'message')||field(e.source,'error.message')});
  }
  const ranks={span_id:0,trace_id:1,service_time_5s:2};
  const successful=roots(r).filter(e=>e.outcome==='success'||(e.status>=200&&e.status<400&&!e.failed));
  const retries=repetitions(r,limit).filter(x=>x.retryCount);
  const siblings=group(r.filter(e=>e.kind==='span'&&e.parent),e=>e.parent);
  const fallbackCandidates=[];
  for (const calls of siblings.values()) {
    let lastFailure;
    for (const call of calls) {
      if (lastFailure && call.start>=lastFailure.end && call.outcome==='success' && call.target && lastFailure.target && call.target!==lastFailure.target) {
        fallbackCandidates.push({failed:summary(lastFailure),laterSuccess:summary(call)});
        lastFailure=null;
      }
      if(call.failed)lastFailure=call;
    }
  }
  return {trace,firstObservedFailure:firstFailure&&failureSummary(firstFailure),entryOutcomes:roots(r).map(summary),
    retries,fallbackCandidates:fallbackCandidates.slice(0,limit),maskedFailure:(failed.length>0||retries.length>0)&&successful.length>0,timeline:r.slice(0,limit).map(e=>({...summary(e),destination:e.target,status:e.status})),
    failurePropagation:failed.slice(0,limit).map(failureSummary),correlatedLogs:matched.sort((a,b)=>ranks[a.basis]-ranks[b.basis]).slice(0,limit)};
}
export function messageFlows(rows,fields,limit) {
  const groups=new Map();
  for(const e of rows) for(const key of fields) {
    const id=field(e.source,key);
    if(typeof id!=='string' && typeof id!=='number') continue;
    const k=JSON.stringify([key,id,e.env??null]);
    if(!groups.has(k)) groups.set(k,[]);
    groups.get(k).push(e);
  }
  const flows=[];
  for(const [k,r] of groups) {
    const attempts=r.map(e=>{
      const operation=String(field(e.source,'messaging.operation.type')||field(e.source,'messaging.operation')||field(e.source,'span.action')||e.type||'').toLowerCase();
      const role=/send|publish|produce/.test(operation)?'producer':/receive|consume|process/.test(operation)||e.kind==='transaction'&&e.type==='messaging'?'consumer':'event';
      return {...summary(e),role,destination:field(e.source,'messaging.destination.name')||field(e.source,'message.queue.name')||e.target,
        redelivered:field(e.source,'messaging.rabbitmq.message.redelivered')??field(e.source,'rabbitmq.redelivered'),start:e.start,end:e.end};
    });
    const producer=attempts.find(a=>a.role==='producer'),consumers=attempts.filter(a=>a.role==='consumer');
    flows.push({correlation:JSON.parse(k),traces:values(r,e=>e.trace),eventCount:r.length,consumptions:consumers.length,
      possibleDuplicate:consumers.length>1,explicitRedeliveries:attempts.filter(a=>a.redelivered===true).length,
      queueWaitMs:producer && producer.durationMs!==null && consumers[0]?.start>=producer.end?consumers[0].start-producer.end:null,
      processingMs:consumers.map(c=>c.durationMs),steps:attempts.slice(0,limit)});
  }
  return flows.sort((a,b)=>b.eventCount-a.eventCount).slice(0,limit);
}
