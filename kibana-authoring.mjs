import {randomUUID} from 'node:crypto';
import {kibanaRequest, segment, setting} from './elastic.mjs';

function destination(resource, space) {
  const access = setting('KIBANA_WRITE_ACCESS') ?? 'read';
  if (access !== 'all' && access !== resource) {
    throw Error('Writing '+resource+' requires KIBANA_WRITE_ACCESS='+resource+' or all. Current setting: '+access);
  }
  return segment(space ?? (setting('KIBANA_SPACE') || 'default'));
}

function record(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('Expected an object for '+label+'.');
  return value;
}

export async function manageRule({operation, space, id, body}) {
  space = destination('rules', space);
  const ruleId = segment(operation === 'create' ? (id ?? randomUUID()) : id);
  const path = '/api/alerting/rule/'+ruleId;
  if (operation === 'enable' || operation === 'disable') {
    await kibanaRequest(space,'POST',path+'/_'+operation);
    return {space,id:ruleId,enabled:operation==='enable'};
  }
  if (!['create','update'].includes(operation)) throw Error('Unknown rule operation.');
  record(body,'body');
  const rule = await kibanaRequest(space,operation==='create'?'POST':'PUT',path,body);
  return {space,id:ruleId,rule};
}

export async function manageDashboard({operation, space, id, attributes, references, version, libraryPanels}) {
  space = destination('dashboards', space);
  if (!['create','update'].includes(operation)) throw Error('Unknown dashboard operation.');
  const create = operation === 'create';
  const dashboardId = segment(create ? (id ?? randomUUID()) : id);
  const attrs = {...record(attributes,'attributes')};
  if (create && (typeof attrs.title !== 'string' || !attrs.title.trim())) throw Error('A dashboard title is required.');
  if (!create && (typeof version !== 'string' || !version)) throw Error('Read the dashboard first and pass its saved object version.');
  if (references !== undefined && !Array.isArray(references)) throw Error('references must be an array.');
  if (libraryPanels !== undefined) {
    if (!create || !Array.isArray(libraryPanels) || attrs.panelsJSON !== undefined || references !== undefined) {
      throw Error('Use libraryPanels when creating a dashboard, or provide panelsJSON and references directly.');
    }
    references = [];
    const panels = libraryPanels.map((p,i) => {
      record(p,'library panel');
      const panelIndex = String(i+1), panelRefName = 'panel_'+panelIndex;
      if (!['lens','visualization','search','map'].includes(p.type)) throw Error('Unsupported library panel type.');
      references.push({name:panelRefName,type:p.type,id:segment(p.id)});
      return {panelIndex,panelRefName,type:p.type,embeddableConfig:{},
        gridData:{i:panelIndex,x:(i%2)*24,y:Math.floor(i/2)*15,w:24,h:15}};
    });
    attrs.panelsJSON = JSON.stringify(panels);
  }
  if (create) attrs.panelsJSON ??= '[]';
  if (attrs.panelsJSON !== undefined && !Array.isArray(JSON.parse(attrs.panelsJSON))) throw Error('panelsJSON must encode an array.');
  const payload = {attributes:attrs, ...(references!==undefined && {references}), ...(!create && {version})};
  const dashboard = await kibanaRequest(space,create?'POST':'PUT','/api/saved_objects/dashboard/'+dashboardId,payload);
  return {space,id:dashboardId,dashboard};
}
