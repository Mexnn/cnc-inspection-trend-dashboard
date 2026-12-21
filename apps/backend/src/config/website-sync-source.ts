import {performance} from 'node:perf_hooks';
import type {DatabaseConfig} from '../../../../config/database-config.mjs';
import type {createReadOnlyClient} from './database-probe.js';
import {type PublishedKey,historicalTimestampKey,readHistoricalDocuments,selectHistoricalWinner} from './factory-historical-read.js';
import {losslessTextTypes,type LosslessRow} from './factory-latest-read.js';
import {classifyWebsiteRow,hasKnownWebsiteStatus,requireWebsite,websiteProvenance,WebsiteSyncError,
  type Selection,type WebsiteStationPlan} from './website-sync-contract.js';
import type { Observation } from '../modules/form-monitor/schedule.js';
import type { Station, SyncEvidence } from '../modules/form-monitor/metadata.js';

export const websiteBatchSize=100;
export const websiteWorkBudgetMs=60_000;
export type WebsiteSqlClient=ReturnType<typeof createReadOnlyClient>;
export type Cleanup='NOT_STARTED'|'CONFIRMED'|'UNCONFIRMED';
export function openBoundedWebsiteSql(client:WebsiteSqlClient,started=performance.now()){
  const check=()=>requireWebsite(performance.now()-started<websiteWorkBudgetMs,'SYNC2_WORK_BUDGET');
  return {
    check,
    query(sql:string,values?:unknown[]){check();return client.query(sql,values);},
    rows(sql:string){check();return client.query<LosslessRow>({text:sql,rowMode:'array',types:losslessTextTypes});},
  };
}
export type WebsiteSql=ReturnType<typeof openBoundedWebsiteSql>;

export function websiteSyncError(error:unknown){
  if(error instanceof WebsiteSyncError)return error.message;
  const failure=error as NodeJS.ErrnoException|null;
  if(failure?.code&&(/^[A-Z0-9]{5}$/.test(failure.code)||
    ['ENOTFOUND','ECONNREFUSED','ECONNRESET','EHOSTUNREACH','ETIMEDOUT','ENETUNREACH'].includes(failure.code)))return failure.code;
  if(failure?.message&&/^(CONFIG_(MISSING|INVALID|DUPLICATE|CONFLICT)|WEBSITE_[A-Z_]+|SEC532_[A-Z_]+|PRIOR_COMMIT_UNRESOLVED|POSTGRES_(OVERRIDE|TRANSPORT)_REFUSED)$/.test(failure.message))
    return failure.message;
  return 'SYNC2_FAILED';
}

export function websiteRowKey(value:string|null){
  requireWebsite(value!==null&&/^-?\d+$/.test(value),'SYNC2_KEY_INVALID');
  const key=Number(value);
  requireWebsite(Number.isInteger(key)&&key>=-2147483648&&key<=2147483647,'SYNC2_KEY_INVALID');
  return key;
}

export async function streamWebsiteSql(sql:WebsiteSql,projection:string,relation:string,consume:(rows:LosslessRow[])=>void,
  fields?:readonly string[]){
  const cursor='i_reporter_sync2';
  requireWebsite((await sql.query(`DECLARE ${cursor} NO SCROLL CURSOR FOR SELECT ${projection} FROM ONLY ${relation} ORDER BY "rep_top_id"`)).command==='DECLARE',
    'SYNC2_CURSOR_NOT_OPEN');
  let count=0,lastKey=-Infinity;
  for(;;){
    const result=await sql.rows(`FETCH FORWARD ${websiteBatchSize} FROM ${cursor}`);
    requireWebsite(result.command==='FETCH'&&(!fields||result.fields.length===fields.length&&
      result.fields.every((field,i)=>field.name===fields[i])),'SYNC2_CURSOR_PROJECTION_MISMATCH');
    if(!result.rows.length)break;
    for(const row of result.rows){
      requireWebsite((!fields||row.length===fields.length)&&row.every(value=>value===null||typeof value==='string'),'SYNC2_ROW_SHAPE');
      const key=websiteRowKey(row[0]);
      requireWebsite(key>lastKey,'SYNC2_KEY_ORDER_MISMATCH');
      lastKey=key;
    }
    count+=result.rows.length;
    consume(result.rows);
  }
  requireWebsite((await sql.query('CLOSE '+cursor)).command==='CLOSE','SYNC2_CURSOR_NOT_CLOSED');
  return count;
}

type Document={id:number;original:number;registered:string|null;updated:string|null;row:LosslessRow;form:number|null;
  deleted:string|null;editStatus:string|null};
export type SourceEntry={id:number;row:LosslessRow;form:number|null;authoritative:boolean;selection:Selection;
  original?:number;replacementId?:number};
export function* selectWebsiteLineage(plan:WebsiteStationPlan,docs:Document[]){
  let winner:number|null=null;
  try{winner=selectHistoricalWinner(docs);}catch{/* Ambiguous lineages can never authorize deletion. */}
  if(!docs.every(doc=>doc.form===docs[0].form&&historicalTimestampKey(doc.registered))||
    !docs.some(doc=>doc.id===doc.original))winner=null;
  const latest=docs.find(doc=>doc.id===winner);
  const latestSelection=latest&&classifyWebsiteRow(plan,latest.row,latest.deleted,latest.editStatus,latest.form);
  const replacementId=latest&&(latestSelection?.eligible||latestSelection?.removable)&&
    docs.length>1&&historicalTimestampKey(latest.registered)&&
    docs.every(doc=>
      hasKnownWebsiteStatus(doc.deleted,doc.editStatus))?latest.id:undefined;
  for(const doc of docs){
    const authoritative=winner===doc.id;
    const code=winner===null?'SOURCE_IDENTITY_OR_TIME_UNRESOLVED':'SUPERSEDED_SOURCE_VERSION';
    const selection=authoritative&&latestSelection?latestSelection:
      {eligible:false,removable:false,reasons:[code]};
    const entry:SourceEntry={original:doc.original,id:doc.id,row:doc.row,form:doc.form,authoritative,selection};
    if(replacementId!==undefined&&!authoritative)entry.replacementId=replacementId;
    yield entry;
  }
}
function coverage(plan:WebsiteStationPlan){
  return {station:plan.station,table:plan.table,columns:plan.columns.length,rows:0,eligible:0,excluded:0,endOfStream:false,
    reasons:{} as Record<string,number>,
    formCoverage:{} as Record<string,{rows:number;eligible:number;excluded:number;reasons:Record<string,number>}>};
}

function recordLineages(plan:WebsiteStationPlan,lineages:Map<number,Document[]>,totals:ReturnType<typeof coverage>){
  const decisions=new Map<number,SourceEntry>();
  for(const docs of lineages.values()){
    for(const doc of selectWebsiteLineage(plan,docs)){
      const {selection}=doc;
      decisions.set(doc.id,doc);
      const key=String(doc.form??'UNAVAILABLE');
      const form=totals.formCoverage[key]??={rows:0,eligible:0,excluded:0,reasons:{}};
      form.rows++;
      if(selection.eligible){totals.eligible++;form.eligible++;}
      else{
        totals.excluded++;form.excluded++;
        for(const reason of selection.reasons){
          totals.reasons[reason]=(totals.reasons[reason]??0)+1;
          form.reasons[reason]=(form.reasons[reason]??0)+1;
        }
      }
    }
  }
  requireWebsite(totals.rows===totals.eligible+totals.excluded&&decisions.size===totals.rows,'SYNC2_ELIGIBILITY_COUNT_MISMATCH');
  return decisions;
}

type HistoricalRead=Awaited<ReturnType<typeof readHistoricalDocuments>>;
export type FactoryWebsiteSource={
  absent?:Set<number>;
  report:{
    status:HistoricalRead['status'];stage:HistoricalRead['failedStep'];error:string|null;
    identityVerified:boolean;snapshot:NonNullable<HistoricalRead['snapshot']>|null;
    rollback:HistoricalRead['rollback'];close:HistoricalRead['close'];
    elapsedMs:number;workingBytesEstimated:number;stations:ReturnType<typeof coverage>[];
    scopeChanges?:HistoricalRead['scopeChanges']; scopeIssue?:HistoricalRead['scopeIssue'];
  };
  tables:Map<string,Map<number,SourceEntry>>;
};

export async function readFactoryForWebsite(config:DatabaseConfig,plan:Parameters<typeof readHistoricalDocuments>[1],
  inventory:Parameters<typeof readHistoricalDocuments>[2],plans:WebsiteStationPlan[],
  monitor?: { wantsSyncMetadata(): boolean; offer(observation:Observation):void },baseline?:PublishedKey[]):Promise<FactoryWebsiteSource>{
  const read=await readHistoricalDocuments(config,plan,inventory,true,baseline!==undefined||monitor?.wantsSyncMetadata(),baseline);
  const tables=new Map<string,Map<number,SourceEntry>>();
  const stations=plans.map(coverage);
  const report={status:read.status,stage:read.failedStep,error:read.error??null,
    identityVerified:read.identityVerified,snapshot:read.snapshot??null,rollback:read.rollback,close:read.close,
    elapsedMs:read.elapsedMs,workingBytesEstimated:read.workingBytesEstimated,stations,
    scopeChanges:read.scopeChanges,scopeIssue:read.scopeIssue};
  const relation=read.scopeIssue?.relation??read.failedStep.match(/^public\.report_\d+/)?.[0];
  const id=relation?Number(relation.split('_').at(-1)):null;
  const blockedStation=read.metadata?.forms.find(form=>form.id===id)?.station;
  if(!report.scopeIssue&&relation&&read.error?.startsWith('HISTORICAL_'))report.scopeIssue={relation};
  const offer=()=>{
    if(!read.metadata||!read.identityVerified||read.rollback!=='CONFIRMED'||read.close!=='CONFIRMED')return;
    const evidence:Partial<Record<Station,SyncEvidence>>={};
    if(report.status==='COMPLETE'){
      for(const item of stations)evidence[item.station]={compatibility:'verified',issue:null,
        checkedForms:read.metadata.forms.filter(form=>form.station===item.station&&read.verifiedDefinitions.has(form.id)).map(form=>form.id)};
    }else if(blockedStation&&read.error&&/^HISTORICAL_(?:FORM|RELATION|SCHEMA|NEW_FORM|KEY|FIELD|DEFINED_FIELD)/.test(read.error)){
      evidence[blockedStation]={compatibility:'blocked',issue:read.error,checkedForms:id===null?[]:[id],
        ...(id!==null?{problem:{formId:id,missing:read.scopeIssue?.missing??[],wrongType:read.scopeIssue?.wrongType??[]}}:{})};
    }
    monitor?.offer({snapshot:read.metadata,evidence});
  };
  if(read.status!=='COMPLETE'){offer();return {report,tables};}
  try{
    for(const [i,destination] of plans.entries()){
      const source=plan.find(item=>item.station===destination.station)!;
      const progress=read.stations.find(item=>item.station===destination.station);
      const totals=stations[i];
      requireWebsite(progress?.endOfStream&&read.coverage.filter(form=>form.station===source.station).every(form=>form.endOfStream),
        'DIRECT_FACTORY_SOURCE_INCOMPLETE');
      const indices=new Map(source.columns.map((column,index)=>[column.name,index]));
      const lineage=new Map<number,Document[]>();
      const originals=read.older.get(source.station)!;
      for(const raw of [...read.winners.get(source.station)!,...originals.values()]){
        const row=destination.columns.map(column=>raw[indices.get(column.name)!]);
        requireWebsite(row.every(value=>value===null||typeof value==='string'),'DIRECT_FACTORY_ROW_SHAPE');
        const id=websiteRowKey(row[0]);
        const [form,original,deleted,editStatus]=websiteProvenance.map(name=>raw[indices.get(name)!]);
        const origin=original===null||original==='0'?id:websiteRowKey(original);
        const versions=lineage.get(origin)??[];
        versions.push({id,original:origin,row,form:websiteRowKey(form),registered:row[destination.registered],
          updated:row[destination.updated],deleted,editStatus});
        lineage.set(origin,versions);
      }
      requireWebsite(lineage.size===Number(progress.rowsExpected),'DIRECT_FACTORY_LINEAGE_COUNT_MISMATCH');
      totals.rows=Number(progress.rowsRead)+originals.size;
      tables.set(destination.table,recordLineages(destination,lineage,totals));
      totals.endOfStream=true;
    }
  }catch(error){
    report.status='BLOCKED';
    report.error=websiteSyncError(error);
  }
  offer();
  return {report,tables,absent:read.absent};
}
