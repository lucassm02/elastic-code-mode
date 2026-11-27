import { es, indexPath, defaultIndices, field, durationMs } from './elastic.mjs';

export const group = (items, key) => {
  const groups = new Map();
  for (const item of items) {
    const k = key(item);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(item);
  }
  return groups;
};
export function quantile(values, fraction) {
  const sorted = values.filter(Number.isFinite).sort((a,b) => a-b);
  return sorted.length ? sorted[Math.ceil(fraction * sorted.length)-1] : null;
}
export const evidence = e => ({index:e.index, document:e.doc, trace:e.trace, id:e.id, at:e.at});
export const values = (rows, fn) => [...new Set(rows.map(fn).filter(v => v !== undefined && v !== null))];
export function normalize(hit) {
  const source = hit._source || {};
  const f = key => field(source,key);
  const kind = f('processor.event') || (f('log.level') || f('message') ? 'log' : 'other');
  const at = f('@timestamp');
  const base = Date.parse(at);
  const us = f('timestamp.us');
  const fraction = typeof at === 'string' && at.match(/\.(\d+)/)?.[1];
  const start = Number.isFinite(us) ? us/1000 : base + (fraction ? Number('0.' + (fraction.slice(3) || '0')) : 0);
  const duration = durationMs(source,kind);
  const name = f(kind+'.name');
  const spanType = f('span.type');
  const target = f('service.target.name') || f('span.destination.service.resource') || f('destination.address') || f('server.address') || f('url.domain');
  const outcome = f('event.outcome');
  const status = f('http.response.status_code');
  const failed = outcome === 'failure' || kind === 'error' || status >= 500;
  return {source,kind,at,start,duration,end:duration === null ? start : start+duration,
    id:f(kind+'.id'),trace:f('trace.id'),tx:f('transaction.id'),parent:f('parent.id'),
    service:f('service.name'),env:f('service.environment'),version:f('service.version'),name,
    type:f(kind+'.type'),subtype:f('span.subtype'),spanType,target,
    instance:f('service.node.name') || f('kubernetes.pod.name') || f('host.name'),
    outcome,failed,status,index:hit._index,doc:hit._id};
}
export const nodes = rows => rows.filter(e => e.kind === 'transaction' || e.kind === 'span');
export function roots(rows) {
  const transactions = rows.filter(e => e.kind === 'transaction');
  const ids = new Set(nodes(rows).map(e => e.id).filter(Boolean));
  return transactions.filter(e => !e.parent || !ids.has(e.parent));
}
export function stats(rows) {
  const durations = rows.map(e => e.duration).filter(Number.isFinite);
  const failures = rows.filter(e => e.failed).length;
  return {count:rows.length,measured:durations.length,failures,
    errorRate:rows.length ? failures/rows.length : null,
    meanMs:durations.length ? durations.reduce((a,b) => a+b,0)/durations.length : null,
    p50:quantile(durations,.5),p95:quantile(durations,.95),p99:quantile(durations,.99)};
}
export function integer(value, fallback, min, max, label) {
  const n = value ?? fallback;
  if (!Number.isInteger(n) || n < min || n > max) throw Error(label+' fora do intervalo '+min+'–'+max);
  return n;
}
export function windowOf(o) {
  const until = o.until === undefined ? Date.now() : Date.parse(o.until);
  const since = o.since === undefined ? until-1800000 : Date.parse(o.since);
  if (!Number.isFinite(until-since) || since >= until) throw Error('Informe since e until em ISO 8601, em ordem crescente.');
  return {since,until};
}
export async function collect(o, filter, range, budget) {
  const index = indexPath(o.index ?? defaultIndices());
  const clauses = [...filter];
  if (range) clauses.push({range:{'@timestamp':{gte:new Date(range.since).toISOString(),lt:new Date(range.until).toISOString()}}});
  const query = {bool:{filter:clauses}};
  const coverage = {index,query,selection:'ascending timestamp with _shard_doc as the tiebreaker',read:0,pages:0,eligible:null,complete:false};
  const rows = [];
  if (!budget.docs || !budget.pages || Date.now() >= budget.deadline) return {rows,coverage};
  const opened = await es('POST','/'+index+'/_pit?keep_alive=2m&ignore_unavailable=true');
  let pit = opened.id;
  if (!pit) throw Error('Resposta sem PIT.');
  try {
    if (opened._shards?.failed) throw Error('Falha parcial na abertura do PIT.');
    let after;
    while (budget.docs && budget.pages && Date.now() < budget.deadline) {
      const size = Math.min(500,budget.docs);
      const body = {size,query,pit:{id:pit,keep_alive:'2m'},track_total_hits:true,
        sort:[{'@timestamp':{order:'asc',format:'strict_date_optional_time_nanos',numeric_type:'date_nanos',unmapped_type:'date'}},'_shard_doc']};
      if (after) body.search_after = after;
      const res = await es('POST','/_search?allow_partial_search_results=false',body);
      pit = res.pit_id || pit;
      if (res.timed_out || res._shards?.failed) throw Error('O Elasticsearch retornou busca parcial.');
      const hits = res.hits.hits;
      coverage.eligible = res.hits.total?.value ?? res.hits.total;
      rows.push(...hits.map(normalize));
      budget.docs -= hits.length;
      budget.pages--;
      coverage.pages++;
      coverage.read = rows.length;
      if (hits.length < size || rows.length === coverage.eligible) {coverage.complete=true; break;}
      after = hits.at(-1).sort;
      if (!after) throw Error('Página sem cursor.');
    }
  } finally { await es('DELETE','/_pit',{id:pit}); }
  return {rows,coverage};
}
