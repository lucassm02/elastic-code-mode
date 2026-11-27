import {field,setting,indexPath,defaultIndices,es} from './elastic.mjs';
import {collect,integer,windowOf,evidence,values,group,stats} from './observations.mjs';
import {waterfall,diffTraces,summary} from './waterfall.mjs';
import {transactions,periodDiff,seasonal,segmented,onset,metrics,examples,opKey,versionComparison} from './periods.mjs';
import {patterns,repetitions,dbLoad} from './patterns.mjs';
import {story,errorHistory,messageFlows} from './history.mjs';
import {dependencies,impact} from './dependencies.mjs';

const traceModes=['waterfall','traceDiff','errorStory','quality'];
const paired=new Set(['period','onset','errors','impact','report','database','dependenciesDiff']);
export const modes=[...traceModes,'period','baseline','onset','versions','instances','metrics','patterns','repetitions','database','errors','masked','messages','business','fields','examples','dependencies','impact','dependenciesDiff','report'];
const iso=n=>new Date(n).toISOString();
function validate(input) {
  if(!modes.includes(input.mode)) throw Error('Modo desconhecido.');
  const o={...input};
  o.limit=integer(o.limit,25,1,250,'limit');
  o.minutes=integer(o.minutes,5,1,1440,'minutes');
  o.n=integer(o.n,3,2,12,'n');
  o.maxN=integer(o.maxN,o.n,o.n,12,'maxN');
  o.weeks=integer(o.weeks,3,1,8,'weeks');
  o.minCount=integer(o.minCount,5,1,100000,'minCount');
  for(const k of ['fields','messageFields']) if(o[k] && (!Array.isArray(o[k])||o[k].length>32||o[k].some(x=>typeof x!=='string'||!x.length)))throw Error(k+' deve ser uma lista de até 32 campos.');
  if(o.factor!==undefined&&(!Number.isFinite(o.factor)||o.factor<=1))throw Error('factor deve ser maior que 1.');
  if(o.slowMs!==undefined&&(!Number.isFinite(o.slowMs)||o.slowMs<0))throw Error('slowMs inválido.');
  if(o.aliases && (typeof o.aliases!=='object'||Array.isArray(o.aliases)||Object.values(o.aliases).some(x=>typeof x!=='string')))throw Error('aliases deve mapear nomes para nomes.');
  if(traceModes.includes(o.mode)&&!o.traceId)throw Error('Informe traceId.');
  if(o.mode==='traceDiff'&&!o.otherTraceId)throw Error('Informe otherTraceId.');
  if(o.mode==='business'&&(!o.businessField || o.businessValue===undefined))throw Error('Informe businessField e businessValue.');
  return o;
}
function markdown(report,o,coverage) {
  const esc=v=>String(v??'—').replace(/[\r\n|]/g,' ').replace(/[`<>]/g,'');
  const lines=['# Investigação de '+esc(o.operation||o.service||'APM'),'',
    'Janela UTC de '+report.since+' até '+report.until+'.','',
    '| Operação | Volume atual / anterior | p95 atual / anterior (ms) | Falhas atuais / anteriores |',
    '| --- | --- | --- | --- |'];
  for(const op of report.period.operations) lines.push('| '+esc(op.operation.join(' / '))+' | '+op.current.count+' / '+op.previous.count+' | '+esc(op.current.p95)+' / '+esc(op.previous.p95)+' | '+op.current.failures+' / '+op.previous.failures+' |');
  lines.push('','## Evidências','');
  for(const e of report.evidence)lines.push('- '+esc(e.trace)+' · '+esc(e.index)+' / '+esc(e.document)+(e.link?' · [Abrir documento]('+e.link+')':''));
  lines.push('','## Interpretação','',report.interpretation,'','Próxima consulta sugerida: '+report.next,'','## Consultas e cobertura','','```json',JSON.stringify({filters:o,coverage},null,2),'```');
  return lines.join('\n');
}
function documentLink(e,view) {
  const url=setting('KIBANA_URL');
  if(!view||!url||!e.index||!e.document)return;
  const base=new URL(url);
  if(!['https:','http:'].includes(base.protocol)||base.username||base.password)return;
  const space=setting('KIBANA_SPACE');
  return base.href.replace(/\/$/,'')+(space&&space!=='default'?'/s/'+encodeURIComponent(space):'')+'/app/discover#/doc/'+[view,e.index].map(encodeURIComponent).join('/')+'?id='+encodeURIComponent(e.document);
}
export async function investigate(input) {
  const o=validate(input),range=windowOf(o),coverage=[];
  const deadline=Date.now()+integer(o.maxSeconds,45,1,600,'maxSeconds')*1000;
  const maxDocs=integer(o.maxDocs,5000,1,100000,'maxDocs'),maxPages=integer(o.maxPages,30,1,1000,'maxPages');
  const slices=o.mode==='baseline'?o.weeks+1:paired.has(o.mode)||['business','errorStory'].includes(o.mode)?2:1;
  let remainingDocs=maxDocs,remainingPages=maxPages;
  async function read(filters,window,label,slicesLeft=1) {
    const budget={docs:Math.ceil(remainingDocs/slicesLeft),pages:Math.ceil(remainingPages/slicesLeft),deadline};
    const data=await collect(o,filters,window,budget);
    remainingDocs-=data.rows.length;remainingPages-=data.coverage.pages;
    coverage.push({label,...data.coverage,observedTraces:values(data.rows,e=>e.trace).length});
    return data.rows;
  }
  const absolute=!!(o.since||o.until), bounded=traceModes.includes(o.mode)&&!absolute?null:range;
  const term=(k,v)=>({term:{[k]:v}});
  const filters=[];
  if(traceModes.includes(o.mode))filters.push({terms:{'trace.id':[o.traceId,...(o.mode==='traceDiff'?[o.otherTraceId]:[])]}});
  if(o.mode==='business')filters.push(term(o.businessField,o.businessValue));
  if(['period','baseline','onset','versions','instances','report'].includes(o.mode)){
    filters.push(term('processor.event','transaction'));
    if(o.service)filters.push(term('service.name',o.service));
    if(o.operation)filters.push(term('transaction.name',o.operation));
    if(o.environment)filters.push(term('service.environment',o.environment));
  }
  if(o.query)filters.push(o.query);
  const all=await read(filters,bounded,'principal',slices);
  const scoped=rows=>rows.filter(e=>(!o.service||e.service===o.service)&&(!o.environment||e.env===o.environment));
  const tx=transactions(all,o);
  const selected= new Set(tx.map(e=>e.trace).filter(Boolean));
  const related=(o.service||o.operation||o.environment)?all.filter(e=>selected.has(e.trace)):all;
  let previous=[],priorRange;
  if(paired.has(o.mode)) {
    const width=range.until-range.since;
    const shift={day:86400000,week:604800000,previous:width}[o.compare||'previous'];
    if(!Number.isFinite(shift))throw Error('compare inválido.');
    priorRange=o.previousSince||o.previousUntil?windowOf({since:o.previousSince||iso(Date.parse(o.previousUntil)-width),until:o.previousUntil||iso(Date.parse(o.previousSince)+width)}):{since:range.since-shift,until:range.until-shift};
    previous=await read(filters,priorRange,'referência');
  }
  const old=transactions(previous,o);
  let result;
  switch(o.mode) {
    case 'waterfall': case 'quality':
      result=waterfall(all,o.limit);break;
    case 'traceDiff':
      result=diffTraces(all.filter(e=>e.trace===o.traceId),all.filter(e=>e.trace===o.otherTraceId),o.limit);break;
    case 'period':result=periodDiff(tx,old,o.limit);break;
    case 'baseline': {
      const windows=[],samples=[];
      for(let i=1;i<=o.weeks;i++){
        const w={since:range.since-i*604800000,until:range.until-i*604800000};
        windows.push(w);samples.push(transactions(await read(filters,w,'semana -'+i,o.weeks-i+1),o));
      }
      result={current:stats(tx),...seasonal(samples,windows)};break;
    }
    case 'onset':
      if((range.until-range.since)/(o.minutes*60000)>5000)throw Error('Aumente minutes para obter até 5000 intervalos.');
      result=onset(tx,range,old,o.minutes,o.minCount,o.factor??1.5);break;
    case 'versions':result=versionComparison(tx,o.minutes,o.limit);break;
    case 'instances':result=segmented(tx,e=>JSON.stringify([e.env,e.service,e.name,o.fields?.length?o.fields.map(k=>field(e.source,k)):e.instance]),o.limit);break;
    case 'metrics':result=metrics(scoped(all),tx,range,o.minutes,o.fields||['system.cpu.total.norm.pct','jvm.memory.heap.used','system.memory.actual.used.pct'],o.limit);break;
    case 'patterns':result=patterns(related,o);break;
    case 'repetitions':result=repetitions(related,o.limit);break;
    case 'database': {
      const previousIds=new Set(old.map(e=>e.trace));
      result={current:dbLoad(related,o.limit),previous:dbLoad((o.operation||o.service||o.environment)?previous.filter(e=>previousIds.has(e.trace)):previous,o.limit)};break;
    }
    case 'errorStory': {
      const focus=all.find(e=>o.spanId?e.id===o.spanId:e.failed)||all[0];
      let nearby=[];
      if(focus?.service&&Number.isFinite(focus.start))nearby=await read([term('service.name',focus.service),{bool:{must_not:[{exists:{field:'trace.id'}}]}}],{since:focus.start-5000,until:focus.start+5001},'proximidade');
      result=story(all,o.traceId,[...all,...nearby],o.limit,o.spanId);break;
    }
    case 'errors': {
      const oldIds=new Set(old.map(t=>t.trace));
      result=errorHistory(scoped(o.operation?related:all),scoped(o.operation?previous.filter(e=>oldIds.has(e.trace)):previous),o.limit);break;
    }
    case 'masked': {
      const items=[];
      for(const [id,r] of group(related.filter(e=>e.trace),e=>e.trace)){
        const s=story(r,id,r,3);if(s.maskedFailure)items.push(s);
      }
      result={count:items.length,examples:items.slice(0,o.limit)};break;
    }
    case 'messages': {
      const fields=o.messageFields||['messaging.message.id','message.id','messaging.message.conversation_id'];
      const explicitLinks=[];
      const byTrace=group(all.filter(e=>e.trace),e=>e.trace);
      for(const e of related){
        const links=field(e.source,'span.links')||field(e.source,'transaction.links')||field(e.source,'links');
        if(Array.isArray(links))for(const link of links){
          const linkedTrace=field(link,'trace.id')??link.trace_id, linkedSpan=field(link,'span.id')??link.span_id;
          const target=byTrace.get(linkedTrace)?.find(x=>x.id===linkedSpan && ['span','transaction'].includes(x.kind));
          explicitLinks.push({source:summary(e),linkedTrace,linkedSpan,target:target&&summary(target),basis:'span_link'});
        }
      }
      result={flows:messageFlows(related,fields,o.limit),explicitLinks:explicitLinks.slice(0,o.limit)};break;
    }
    case 'business': {
      const ids=values(all,e=>e.trace);
      const expanded=ids.length?await read([{terms:{'trace.id':ids.slice(0,1000)}}],range,'traces vinculadas'):[];
      result={field:o.businessField,value:o.businessValue,traceIds:ids,expandedTraceIds:ids.slice(0,1000),matches:all.slice(0,o.limit).map(evidence),timeline:expanded.slice(0,o.limit).map(summary)};break;
    }
    case 'fields': {
      const keys=o.fields||['transaction.type','span.type','span.subtype','service.version','service.target.name'];
      const caps=await es('POST','/'+indexPath(o.index??defaultIndices())+'/_field_caps?fields='+encodeURIComponent(keys.join(',')));
      const r=scoped(o.operation?related:all);
      result=keys.map(k=>{const present=r.filter(e=>field(e.source,k)!=null);return {field:k,types:caps.fields?.[k]||{},present:present.length,documents:r.length,
        examples:values(present,e=>field(e.source,k)).slice(0,10)};});break;
    }
    case 'examples':result={...examples(tx),perOperation:segmented(tx,opKey,o.limit),perShape:patterns(related,o).shapes};break;
    case 'dependencies':result=dependencies(all,o);break;
    case 'dependenciesDiff':case 'impact':result=impact(all,previous,o);break;
    case 'report': {
      const period=periodDiff(tx,old,o.limit);
      const items=period.operations.flatMap(op=>Object.values(op.examples)).filter(Boolean).slice(0,o.limit);
      result={since:iso(range.since),until:iso(range.until),period,evidence:items.map(e=>({...e,link:documentLink(e,o.dataViewId)})),
        interpretation:coverage.every(c=>c.complete)?'Comparação dos documentos presentes nas janelas consultadas. Correlação temporal requer confirmação por trace.':'A consulta atingiu o orçamento. As estatísticas descrevem a parcela lida.',
        next:'Compare uma trace próxima do p95 com uma típica usando traceDiff.'};
      result.markdown=markdown(result,o,coverage);break;
    }
  }
  return {mode:o.mode,window:bounded&&{since:iso(bounded.since),until:iso(bounded.until)},reference:priorRange&&{since:iso(priorRange.since),until:iso(priorRange.until)},
    complete:coverage.every(c=>c.complete),coverage,result};
}
export const getDependencies=o=>investigate({...o,mode:'dependencies'});
export const analyzeDependencyImpact=o=>investigate({...o,mode:'impact'});
