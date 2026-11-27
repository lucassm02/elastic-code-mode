import {group,roots,nodes,stats,evidence,quantile} from './observations.mjs';
import {transactions} from './periods.mjs';
import {hierarchy} from './waterfall.mjs';
import {field} from './elastic.mjs';

const token=e=>[e.service,e.name || e.type,e.target].filter(Boolean).join(' / ');
function normalizedOperation(e) {
  const sql=field(e.source,'span.db.statement') || field(e.source,'db.statement') || e.name || '';
  return sql.replace(/'(?:''|[^'])*'/g,'?').replace(/\b(?:\d+|[0-9a-f]{8}-[0-9a-f-]{27,})\b/gi,'?').replace(/\s+/g,' ').trim();
}
export function repetitions(rows,limit) {
  const spans=rows.filter(e=>e.kind==='span');
  const key=e=>JSON.stringify([e.trace,e.tx,e.parent,e.service,e.target,normalizedOperation(e)]);
  const repeated=[];
  for(const [k,r] of group(spans,key)) {
    if(r.length<2) continue;
    let end=-Infinity,occupiedMs=0,overlapping=0;
    const retries=[];
    for(let i=0;i<r.length;i++) {
      const e=r[i],p=r[i-1];
      if(e.start<end) overlapping++;
      if(Number.isFinite(e.duration)) {
        occupiedMs+=Math.max(0,e.end-Math.max(end,e.start));
        end=Math.max(end,e.end);
      }
      if(p && (p.failed || field(e.source,'http.request.resend_count')>0) && e.start>=p.end) {
        retries.push({previous:evidence(p),attempt:evidence(e),backoffMs:e.start-p.end,
          basis:field(e.source,'http.request.resend_count')>0?'resend_count':'failure followed by an equivalent operation',outcome:e.outcome});
      }
    }
    repeated.push({key:JSON.parse(k),count:r.length,overlapping,occupiedMs,retries:retries.slice(0,limit),retryCount:retries.length,
      first:evidence(r[0]),last:evidence(r.at(-1))});
  }
  return repeated.sort((a,b)=>b.count-a.count).slice(0,limit);
}
export function dbLoad(rows,limit) {
  const db=rows.filter(e=>e.kind==='span' && (e.type==='db'||field(e.source,'db.system')||field(e.source,'span.db')));
  return [...group(db,e=>JSON.stringify([e.service,e.target,normalizedOperation(e)]))].map(([k,r])=>({
    key:JSON.parse(k),...stats(r),summedSpanMs:r.reduce((n,e)=>n+(e.duration||0),0),
    traces:new Set(r.map(e=>e.trace)).size,example:evidence(r[0])
  })).sort((a,b)=>b.summedSpanMs-a.summedSpanMs).slice(0,limit);
}
function motifs(rows,n) {
  const h=hierarchy(rows), counts=new Map();
  function add(rel,list) {
    const key=JSON.stringify([rel,...list.map(token)]);
    const entry=counts.get(key)||{count:0,durationMs:0};
    entry.count++;
    entry.durationMs+=Math.max(0,Math.max(...list.map(e=>e.end))-Math.min(...list.map(e=>e.start)));
    counts.set(key,entry);
  }
  for(const leaf of h.spans) {
    if(leaf.kind!=='span') continue;
    let chain=[leaf], cursor=leaf;
    while(chain.length<n && (cursor=h.byId.get(cursor.parent)) && !chain.includes(cursor) && cursor.kind==='span') chain.push(cursor);
    if(chain.length===n) add('parent_chain',chain.reverse());
  }
  for(const children of h.children.values()) {
    let chain=[];
    for(const e of children) {
      if(e.kind!=='span'){chain=[];continue;}
      if(chain.length && e.start<chain.at(-1).end) chain=[];
      chain.push(e);
      if(chain.length>=n) {add('ordered_siblings',chain.slice(-n));chain.shift();}
    }
  }
  return counts;
}
export function patterns(rows,o) {
  const traces=[];
  for(const [id,r] of group(rows.filter(e=>e.trace),e=>e.trace)) {
    const entry=transactions(roots(r),o)[0] || transactions(r,o)[0];
    if(!entry || entry.duration===null) continue;
    const tree=hierarchy(r);
    const shape=tree.spans.map(e=>JSON.stringify([tree.byId.has(e.parent)?token(tree.byId.get(e.parent)):null,token(e)])).sort().join('\n');
    traces.push({id,r,entry,shape,sequence:tree.spans.map(token)});
  }
  const threshold=o.slowMs??quantile(traces.map(t=>t.entry.duration),.95);
  const troubled=t=>o.cohort==='error'?t.entry.failed:t.entry.duration>=threshold;
  const bad=traces.filter(troubled),good=traces.filter(t=>!troubled(t));
  const counts=new Map();
  for(const t of traces) for(let n=o.n;n<=(o.maxN??o.n);n++) for(const [pattern,m] of motifs(t.r,n)) {
    const item=counts.get(pattern)||{pattern:JSON.parse(pattern),affected:0,control:0,occurrences:0,elapsedMs:0,examples:[],controlExamples:[]};
    if(troubled(t)) item.affected++; else item.control++;
    item.occurrences+=m.count;
    item.elapsedMs+=m.durationMs;
    const sample=troubled(t)?item.examples:item.controlExamples;
    if(sample.length<3) sample.push(evidence(t.entry));
    counts.set(pattern,item);
  }
  const scored=[...counts.values()].map(i=>({...i,prevalenceDelta:bad.length&&good.length?i.affected/bad.length-i.control/good.length:null}));
  const shapes=[...group(traces,t=>t.shape)].map(([shape,t])=>({edges:shape.split('\n').slice(0,30).map(JSON.parse),...stats(t.map(x=>x.entry)),example:evidence(t[0].entry)})).sort((a,b)=>b.count-a.count);
  let divergence=null;
  if(bad.length && good.length) {
    const common=(list,i)=>[...group(list,t=>t.sequence[i]??'(fim)')].sort((a,b)=>b[1].length-a[1].length)[0];
    const depth=Math.max(...traces.map(t=>t.sequence.length));
    for(let i=0;i<=depth;i++) {
      const [a,ar]=common(bad,i),[b,br]=common(good,i);
      if(a!==b){divergence={position:i,affected:a,control:b,affectedCount:ar.length,controlCount:br.length,examples:[evidence(ar[0].entry),evidence(br[0].entry)]};break;}
    }
  }
  return {thresholdMs:threshold,affected:bad.length,control:good.length,
    frequent:scored.toSorted((a,b)=>b.occurrences-a.occurrences).slice(0,o.limit),
    distinctive:scored.toSorted((a,b)=>b.prevalenceDelta-a.prevalenceDelta).slice(0,o.limit),
    shapes:shapes.slice(0,o.limit),firstModalDivergence:divergence};
}
