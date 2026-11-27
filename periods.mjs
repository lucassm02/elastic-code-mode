import {field} from './elastic.mjs';
import {group,stats,evidence,values,quantile} from './observations.mjs';

export function transactions(rows,o) {
  return rows.filter(e => e.kind==='transaction' && (!o.service || e.service===o.service) &&
    (!o.operation || e.name===o.operation) && (!o.environment || e.env===o.environment));
}
export const opKey = e => JSON.stringify([e.env,e.service,e.name]);
export function examples(rows) {
  const measured = rows.filter(e=>e.duration!==null).sort((a,b)=>a.duration-b.duration);
  const pick = q => measured.length ? evidence(measured[Math.ceil(q*measured.length)-1]) : null;
  const failure = rows.find(e=>e.failed);
  return {typical:pick(.5),p95:pick(.95),failure:failure && evidence(failure)};
}
export function periodDiff(now,prev,limit) {
  const a = group(now,opKey), b = group(prev,opKey);
  const changes = [];
  let mixMs=0, withinMs=0, comparable=0;
  const totalNow=now.filter(e=>e.duration!==null).length,totalPrev=prev.filter(e=>e.duration!==null).length;
  for (const k of new Set([...a.keys(),...b.keys()])) {
    const current=a.get(k)||[], prior=b.get(k)||[], n=stats(current), p=stats(prior);
    const share=now.length?current.length/now.length:0, oldShare=prev.length?prior.length/prev.length:0;
    const delta = n.meanMs!==null && p.meanMs!==null ? n.meanMs-p.meanMs : null;
    if (delta!==null) {
      comparable++;
      mixMs+=(n.measured/totalNow-p.measured/totalPrev)*p.meanMs;
      withinMs+=n.measured/totalNow*delta;
    }
    changes.push({operation:JSON.parse(k),current:n,previous:p,share,previousShare:oldShare,
      excessMs:delta===null?null:n.measured*delta,examples:examples(current),previousExamples:examples(prior)});
  }
  return {current:stats(now),previous:stats(prev),comparableOperations:comparable,mixEffectMs:mixMs,withinOperationEffectMs:withinMs,
    decomposition:'Contributions to mean latency for operations with measured durations in both periods.',
    operations:changes.sort((x,y)=>(y.excessMs??-Infinity)-(x.excessMs??-Infinity)).slice(0,limit)};
}
export function segmented(rows,key,limit) {
  return [...group(rows,key)].map(([key,r])=>({key, ...stats(r),examples:examples(r)})).sort((a,b)=>b.count-a.count).slice(0,limit);
}
export function versionComparison(rows,minutes,limit) {
  const byWindow=group(rows,e=>JSON.stringify([e.env,e.service,e.name,Math.floor(e.start/(minutes*60000))]));
  const overlaps=[];
  for(const [k,r] of byWindow) {
    if(values(r,e=>e.version).length<2)continue;
    const [environment,service,operation,bucket]=JSON.parse(k);
    overlaps.push({environment,service,operation,since:new Date(bucket*minutes*60000).toISOString(),
      versions:segmented(r,e=>e.version,limit)});
  }
  return {versions:segmented(rows,e=>JSON.stringify([e.env,e.service,e.name,e.version]),limit),
    simultaneousBucketCount:overlaps.length,simultaneous:overlaps.slice(0,limit)};
}
export function onset(rows,range,reference,minutes,minCount,factor) {
  const step=minutes*60000, baseline=stats(reference);
  const buckets=group(rows,e=>Math.floor((e.start-range.since)/step));
  let run=0, start=null;
  const series=[];
  for (let i=0;i<Math.ceil((range.until-range.since)/step);i++) {
    const items=buckets.get(i)||[], s=stats(items);
    const bad=s.count>=minCount && baseline.count>=minCount && (
      (baseline.p95>0 && s.p95>=baseline.p95*factor) || (s.errorRate>baseline.errorRate && s.errorRate>=Math.max(.01,baseline.errorRate*factor)));
    run=bad?run+1:0;
    if (run===2 && start===null) start=new Date(range.since+(i-1)*step).toISOString();
    series.push({at:new Date(range.since+i*step).toISOString(),...s,degraded:bad,examples:examples(items)});
  }
  return {start,baseline,series};
}
export function seasonal(rows,windows) {
  const samples=windows.map((w,i)=>({since:new Date(w.since).toISOString(),...stats(rows[i])}));
  const p=samples.map(s=>s.p95);
  return {samples,baselineP95:{low:quantile(p,.1),median:quantile(p,.5),high:quantile(p,.9)}};
}
export function metrics(rows,tx,range,minutes,fields,limit) {
  const step=minutes*60000;
  const bucket=e=>Math.floor((e.start-range.since)/step);
  const requests=group(tx,bucket);
  const result=[];
  for(const key of fields) {
    const available=rows.filter(e=>Number.isFinite(field(e.source,key)));
    const series=[...group(available,bucket)].map(([i,r])=>({at:new Date(range.since+i*step).toISOString(),
      metric:r.reduce((n,e)=>n+field(e.source,key),0)/r.length,p95:stats(requests.get(i)||[]).p95,
      samples:r.length,instances:values(r,e=>e.instance).slice(0,10)}));
    const pairs=series.filter(p=>p.p95!==null);
    let correlation=null;
    if(pairs.length>=3) {
      const avg=f=>pairs.reduce((n,p)=>n+p[f],0)/pairs.length, x=avg('metric'),y=avg('p95');
      let cov=0,vx=0,vy=0;
      for(const p of pairs){cov+=(p.metric-x)*(p.p95-y);vx+=(p.metric-x)**2;vy+=(p.p95-y)**2;}
      if(vx*vy>0) correlation=cov/Math.sqrt(vx*vy);
    }
    const peak=key=>pairs.length?pairs.reduce((a,b)=>b[key]>a[key]?b:a).at:null;
    const firstRise=key=>pairs.find((p,i)=>i>0 && pairs[i-1][key]>0 && p[key]>=1.5*pairs[i-1][key])?.at??null;
    result.push({field:key,correlation,metricPeak:peak('metric'),latencyPeak:peak('p95'),
      firstMetricRise50pct:firstRise('metric'),firstLatencyRise50pct:firstRise('p95'),bucketCount:series.length,series:series.slice(0,limit)});
  }
  return result;
}
