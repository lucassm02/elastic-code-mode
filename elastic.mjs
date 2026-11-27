import { readFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

// The configuration file lives outside the package. Environment variables take precedence.
const defaultFile = join(homedir(), '.elastic-code-mode.json');
const legacyFile = join(homedir(), '.elastic-reader.json');
const file = process.env.ELASTIC_CODE_MODE_CONFIG || process.env.ELASTIC_READER_CONFIG ||
  (existsSync(defaultFile) ? defaultFile : legacyFile);
const settings = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) : {};
const setting = name => process.env[name] ?? settings[name];
const defaultIndices = () => setting('APM_INDICES') || 'traces-apm*,apm-*,logs-*';

export function indexPath(value) {
  if (typeof value !== 'string' || !value.split(',').every(x => /^[a-z0-9.*_+-]+$/.test(x) && !['.', '..'].includes(x))) {
    throw Error('Informe índices, aliases ou padrões locais separados por vírgula.');
  }
  return value;
}

async function request(service, method, path, body) {
  const base = setting(service + '_URL');
  if (!base) throw Error('Configure ' + service + '_URL.');
  const url = new URL(base);
  if (url.username || url.password || url.search || url.hash) throw Error('Use uma URL base sem credenciais, query ou fragmento.');
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost','127.0.0.1','[::1]'].includes(url.hostname))) {
    throw Error('Use HTTPS para conexões remotas.');
  }
  const headers = { 'Content-Type': 'application/json', Accept: 'application/json' };
  const key = setting(service + '_API_KEY');
  const user = setting(service + '_USER');
  const password = setting(service + '_PASSWORD');
  if (key) headers.Authorization = 'ApiKey ' + key;
  else if (user && password) headers.Authorization = 'Basic ' + Buffer.from(user + ':' + password).toString('base64');
  let res;
  try {
    res = await fetch(url.href.replace(/\/$/, '') + path, {
      method, headers, redirect: 'error', signal: AbortSignal.timeout(60000),
      body: body === undefined ? undefined : JSON.stringify(body)
    });
  } catch (err) {
    throw Error(service + ': falha de conexão (' + (err.cause?.code || err.name) + '). Verifique URL, VPN e TLS.');
  }
  if (!res.ok) {
    const detail = await res.json().catch(() => ({}));
    throw Error(service + ' HTTP ' + res.status + ' ' + (detail.error?.type || detail.message || ''));
  }
  return res.json();
}
export const es = (method, path, body) => request('ELASTICSEARCH', method, path, body);
export {field, durationMs, defaultIndices, setting};
export function inspect({resource, index = '*'}) {
  const idx = indexPath(index);
  const routes = new Map(Object.entries({
    health: '/_cluster/health', cluster_settings: '/_cluster/settings?flat_settings=true',
    indices: '/_cat/indices/' + idx + '?format=json', mappings: '/' + idx + '/_mapping',
    settings: '/' + idx + '/_settings?flat_settings=true', resolve: '/_resolve/index/' + idx
  }));
  if (!routes.has(resource)) throw Error('Recurso de inspeção desconhecido.');
  return es('GET', routes.get(resource));
}
export function kibana({resource, space = setting('KIBANA_SPACE') || 'default', id}) {
  const segment = x => {
    if (typeof x !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(x)) throw Error('Identificador inválido.');
    return x;
  };
  const prefix = space === 'default' ? '' : '/s/' + segment(space);
  if (resource === 'status') return request('KIBANA','GET','/api/status');
  if (resource === 'spaces') return request('KIBANA','GET','/api/spaces/space');
  if (resource === 'data_views') return request('KIBANA','GET',prefix + '/api/data_views');
  if (resource === 'data_view') return request('KIBANA','GET',prefix + '/api/data_views/data_view/' + segment(id));
  throw Error('Recurso do Kibana desconhecido.');
}
export function search({index, body}) {
  if (!body || Array.isArray(body) || typeof body !== 'object') throw Error('Informe um objeto Query DSL.');
  return es('POST','/' + indexPath(index) + '/_search?allow_partial_search_results=false', body);
}
export function logs({index = 'logs-*', since = 'now-15m', until = 'now', service, text, size = 100} = {}) {
  const filter = [{range: {'@timestamp': {gte: since, lte: until}}}];
  if (service) filter.push({term: {'service.name': service}});
  if (text) filter.push({match_phrase: {message: text}});
  return search({index, body: {size, query: {bool: {filter}}, sort: [{'@timestamp':'desc'}]}});
}
export async function tracePage({id, kind = 'trace', index = defaultIndices(), size = 50, cursor}) {
  if (!['trace','transaction'].includes(kind) || typeof id !== 'string' || !id.trim()) throw Error('Informe kind e id.');
  if (!Number.isInteger(size) || size < 1 || size > 500) throw Error('size deve estar entre 1 e 500.');
  let pit = cursor?.pit;
  if (!pit) {
    const opened = await es('POST','/' + indexPath(index) + '/_pit?keep_alive=2m&ignore_unavailable=true');
    pit = opened.id;
    if (!pit) throw Error('Resposta sem PIT.');
    if (opened._shards?.failed > 0) {
      await closeCursor({pit});
      throw Error('Falha parcial ao abrir o PIT.');
    }
  }
  try {
    const result = await es('POST','/_search?allow_partial_search_results=false',{
      pit: {id:pit, keep_alive:'2m'}, size, query:{term:{[kind + '.id']:id}},
      sort:[{'@timestamp':{order:'asc',format:'strict_date_optional_time_nanos',numeric_type:'date_nanos',unmapped_type:'date'}},'_shard_doc'],
      ...(cursor && {search_after:cursor.after})
    });
    pit = result.pit_id || pit;
    if (result.timed_out || result._shards?.failed) throw Error('Consulta parcial. Repita a leitura.');
    const events = result.hits.hits;
    const next = events.length === size ? {pit, after:events.at(-1).sort} : null;
    if (!next) await closeCursor({pit});
    return {events, cursor:next};
  } catch (err) {
    await closeCursor({pit}).catch(() => {});
    throw err;
  }
}
export const closeCursor = ({pit}) => es('DELETE','/_pit',{id:pit});

// Agents can store dotted field names as literal keys or as nested objects.
function field(source, path) {
  if (source == null || typeof source !== 'object') return undefined;
  if (Object.hasOwn(source, path)) return source[path];
  const dot = path.indexOf('.');
  if (dot < 0) return undefined;
  const key = path.slice(0, dot);
  return Object.hasOwn(source, key) ? field(source[key], path.slice(dot + 1)) : undefined;
}

function durationMs(source, kind) {
  for (const [path, divisor] of [[kind + '.duration.us', 1000], ['event.duration', 1000000]]) {
    const value = field(source, path);
    if (Number.isFinite(value) && value >= 0) return value / divisor;
  }
  return null;
}

export async function analyzeTrace({id, kind = 'trace', index, top = 10, offset = 0, limit = 100, fields = []}) {
  if (!Number.isInteger(top) || top < 1 || top > 100 ||
      !Number.isSafeInteger(offset) || offset < 0 ||
      !Number.isInteger(limit) || limit < 0 || limit > 500) {
    throw Error('Informe top de 1 a 100, offset >= 0 e limit de 0 a 500.');
  }
  if (!Array.isArray(fields) || fields.length > 20 || fields.some(f => typeof f !== 'string' || !f.length)) {
    throw Error('Informe até 20 caminhos de metadados em fields.');
  }
  const ids = new Set();
  const sequence = [];
  const slowestSpans = [];
  const counts = {documents:0, transactions:0, spans:0, spansWithoutDuration:0};
  for await (const hit of events({id, kind, index})) {
    counts.documents++;
    const source = hit._source;
    const event = field(source, 'processor.event');
    if (event !== 'span' && event !== 'transaction') continue;
    const position = counts.transactions + counts.spans;
    const row = {
      position, event, id:field(source,event + '.id'), traceId:field(source,'trace.id'),
      transactionId:field(source,'transaction.id'), parentId:field(source,'parent.id'),
      start:field(source,'@timestamp'), service:field(source,'service.name'),
      name:field(source,event + '.name'), type:field(source,event + '.type'),
      subtype:field(source,'span.subtype'), action:field(source,'span.action'),
      outcome:field(source,'event.outcome'), durationMs:durationMs(source,event),
      metadata:Object.fromEntries(fields.map(path => [path,field(source,path)]).filter(([,v]) => v !== undefined))
    };
    if (row.id) ids.add(row.id);
    if (position >= offset && sequence.length < limit) sequence.push(row);
    if (event === 'transaction') {
      counts.transactions++;
      continue;
    }
    counts.spans++;
    if (row.durationMs === null) counts.spansWithoutDuration++;
    else if (slowestSpans.length < top || row.durationMs > slowestSpans.at(-1).durationMs) {
      slowestSpans.push(row);
      slowestSpans.sort((a,b) => b.durationMs - a.durationMs);
      if (slowestSpans.length > top) slowestSpans.pop();
    }
  }
  for (const row of [...sequence,...slowestSpans]) {
    row.parentStatus = row.parentId ? (ids.has(row.parentId) ? 'observed' : 'missing') : 'unspecified';
  }
  const end = offset + sequence.length;
  const nextOffset = limit && end < counts.transactions + counts.spans ? end : null;
  return {id,kind,counts,slowestSpans,sequence,nextOffset};
}
export async function* events(options) {
  let cursor;
  try {
    do {
      const page = await tracePage({...options,cursor});
      cursor = page.cursor;
      yield* page.events;
    } while (cursor);
  } finally {
    if (cursor) await closeCursor(cursor);
  }
}
