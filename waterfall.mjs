import { nodes, roots, evidence, group, values } from './observations.mjs';
import { field } from './elastic.mjs';

export const signature = e => JSON.stringify([e.service,e.kind,e.type,e.subtype,e.name,e.target]);
export const summary = e => ({...evidence(e),service:e.service,operation:e.name,kind:e.kind,parent:e.parent,durationMs:e.duration,failed:e.failed,outcome:e.outcome});
export function hierarchy(rows) {
  const spans = nodes(rows);
  const byId = new Map(spans.filter(e => e.id).map(e => [e.id,e]));
  return {spans,byId,children:group(spans.filter(e => e.parent),e => e.parent)};
}
function timing(parent,children) {
  if (parent.duration === null || !Number.isFinite(parent.start)) return {ownMs:null,gaps:[]};
  let coveredUntil = parent.start;
  const gaps = [];
  const gap = (a,b) => gaps.push({fromMs:a-parent.start,toMs:b-parent.start,durationMs:b-a});
  let overlapMs = 0;
  for (const c of children) {
    const a = Math.max(c.start,parent.start), b = Math.min(c.end,parent.end);
    if (b <= a || !Number.isFinite(b-a)) continue;
    if (a > coveredUntil) gap(coveredUntil,a);
    overlapMs += Math.max(0,Math.min(b,coveredUntil)-a);
    coveredUntil = Math.max(coveredUntil,b);
  }
  if (coveredUntil < parent.end) gap(coveredUntil,parent.end);
  return {ownMs:gaps.reduce((n,g) => n+g.durationMs,0),overlapMs,gaps};
}
export function waterfall(rows,limit=100) {
  const {spans,byId,children} = hierarchy(rows);
  const first = spans.find(e => Number.isFinite(e.start))?.start;
  const issues = [];
  const seen = new Set();
  const lines = spans.map(e => {
    const parent = byId.get(e.parent);
    const flag = reason => issues.push({reason,...evidence(e)});
    if (!e.id) flag('missing_id');
    if (e.id && seen.has(e.id)) flag('duplicate_id');
    seen.add(e.id);
    if (e.parent && !parent) flag('missing_parent');
    if (!Number.isFinite(e.start)) flag('invalid_timestamp');
    if (e.duration === null) flag('missing_or_invalid_duration');
    if (parent && (e.start < parent.start || e.end > parent.end)) flag('outside_parent_interval');
    if (field(e.source,'transaction.span_count.dropped') > 0 || field(e.source,'transaction.sampled') === false) flag('incomplete_instrumentation');
    return {...summary(e),offsetMs:e.start-first,...timing(e,children.get(e.id) || [])};
  });
  const paths = roots(rows).map(root => {
    let current = root;
    const path = [], visited = new Set();
    while (current && !visited.has(current)) {
      visited.add(current);
      path.push(summary(current));
      const eligible = (children.get(current.id) || []).filter(c => c.duration !== null && c.start >= current.start && c.end <= current.end);
      current = eligible.reduce((last,c) => !last || c.end > last.end ? c : last,null);
    }
    return path;
  });
  return {total:lines.length,timeline:lines.slice(0,limit),longestUncovered:lines.flatMap(l => l.gaps.map(g => ({id:l.id,service:l.service,...g}))).sort((a,b)=>b.durationMs-a.durationMs).slice(0,limit),
    candidateCriticalChains:paths.slice(0,limit).map(p=>p.slice(0,limit)),criticalMethod:'Follows the last contained child to finish at each level. Verify waits and causal dependencies separately.',
    issueCount:issues.length,issues:issues.slice(0,limit)};
}
export function diffTraces(left,right,limit) {
  const before = group(nodes(left),signature), after = group(nodes(right),signature);
  const diff = [];
  for (const key of new Set([...before.keys(),...after.keys()])) {
    const a = before.get(key) || [], b = after.get(key) || [];
    for (let i=0;i<Math.max(a.length,b.length);i++) {
      const delta = Number.isFinite(a[i]?.duration) && Number.isFinite(b[i]?.duration) ? b[i].duration-a[i].duration : null;
      diff.push({operation:(b[i]||a[i]).name,occurrence:i+1,status:!a[i]?'added':!b[i]?'removed':'matched',
        before:a[i] && summary(a[i]),after:b[i] && summary(b[i]),deltaMs:delta});
    }
  }
  return {total:diff.length,changes:diff.sort((a,b)=>Math.abs(b.deltaMs || 0)-Math.abs(a.deltaMs || 0)).slice(0,limit)};
}
