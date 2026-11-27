import {setting} from './elastic.mjs';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {readFileSync, writeFileSync, renameSync, rmSync} from 'node:fs';

let sessionZone;
const preferenceFile = join(homedir(), '.elastic-code-mode-timezone.json');
function profileZone() {
  try { return JSON.parse(readFileSync(preferenceFile,'utf8')).timeZone; }
  catch (err) { if (err.code !== 'ENOENT') throw err; }
}
const stamp = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})/g;
const exact = new RegExp('^(?:'+stamp.source+')$');
const opaque = new Set(['cursor','sort','search_after','pit','query','params','actions','attributes','references','api_key']);

export function resolveZone(requested) {
  const zone = requested ?? sessionZone ?? profileZone() ?? setting('DISPLAY_TIME_ZONE') ?? 'UTC';
  if (typeof zone !== 'string' || !zone.trim()) throw Error('Specify UTC, BRT, or an IANA time zone.');
  const canonical = zone.toUpperCase()==='BRT' ? 'America/Sao_Paulo' : zone;
  return new Intl.DateTimeFormat('en',{timeZone:canonical}).resolvedOptions().timeZone;
}
export function setTimeZone({timeZone, scope = 'session'}) {
  if (!timeZone) throw Error('timeZone is required.');
  if (!['session','profile'].includes(scope)) throw Error('Choose session or profile.');
  const zone = resolveZone(timeZone);
  if (scope === 'profile') {
    const tmp = preferenceFile+'.'+randomUUID();
    try {
      writeFileSync(tmp,JSON.stringify({timeZone:zone})+'\n',{mode:0o600,flag:'wx'});
      renameSync(tmp,preferenceFile);
    } finally { rmSync(tmp,{force:true}); }
  }
  sessionZone = zone;
  return {timeZone:zone,scope};
}

export function displayResult(value, zone) {
  const formatter = new Intl.DateTimeFormat('en-GB',{timeZone:zone,year:'numeric',month:'2-digit',day:'2-digit',
    hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23',timeZoneName:'longOffset'});
  function convert(s) {
    if (zone === 'UTC' && s.endsWith('Z')) return s;
    const millis=Date.parse(s);
    if (!Number.isFinite(millis)) return s;
    const p=Object.fromEntries(formatter.formatToParts(millis).map(x=>[x.type,x.value]));
    const fraction=s.match(/\.\d+/)?.[0] || '';
    const offset=zone === 'UTC' ? 'Z' : p.timeZoneName.slice(3) || '+00:00';
    return p.year+'-'+p.month+'-'+p.day+'T'+p.hour+':'+p.minute+':'+p.second+fraction+offset;
  }
  function visit(v,k) {
    if (opaque.has(k)) return v;
    if (k==='markdown' && typeof v==='string') {
      return v.split('```').map((part,i)=>i%2?part:part.replace('UTC window from',zone+' window from').replace(stamp,convert)).join('```');
    }
    if (typeof v==='string') return exact.test(v)?convert(v):v;
    if (Array.isArray(v)) return v.map(x=>visit(x,''));
    if (v && typeof v==='object') return Object.fromEntries(Object.entries(v).map(([key,x])=>[key,visit(x,key)]));
    return v;
  }
  return visit(value,'');
}
