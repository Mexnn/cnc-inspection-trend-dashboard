import {randomUUID} from 'node:crypto';
import {closeSync,fsyncSync,mkdirSync,openSync,renameSync,writeFileSync} from 'node:fs';
import {dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {performance} from 'node:perf_hooks';
import {loadDatabaseConfig} from '../../../../config/database-config.mjs';
import {validateWebsiteConnectionConfig} from './config.js';
import {createReadOnlyClient,probeSql,verifyProbe} from './database-probe.js';
import {type PublishedKey,historicalTimestampKey} from './factory-historical-read.js';
import type {LosslessRow} from './factory-latest-read.js';
import {openSyncCommitJournal,websiteSyncPendingFile} from './website-sync-journal.js';
import {loadWebsiteRuntimeEnv} from './load-env.js';
import {selectPostgresTransport} from './postgres-connection.js';
import {projectWebsiteConnection} from './website-connection-policy.js';
import {websiteVerificationIdentitySQL} from './website-connection-verification.js';
import {classifyWebsiteRow,requireWebsite,type WebsiteStationPlan} from './website-sync-contract.js';
import {inspectWebsiteStation,protectedWebsiteSnapshot,websiteDestinationRows,websiteRowsDigest,
  writeWebsiteRows} from './website-sync-destination.js';
import {openBoundedWebsiteSql,websiteBatchSize,websiteSyncError,websiteWorkBudgetMs,
  type Cleanup,type FactoryWebsiteSource,type SourceEntry,type WebsiteSqlClient} from './website-sync-source.js';

export const checkpointFile=fileURLToPath(new URL('../../../../.secrets/website-sync-checkpoint.json',import.meta.url));
const websiteLock=[0x49525054,2];
type Config=ReturnType<typeof loadDatabaseConfig>;
type Identity={expectedDatabaseOwner:string;expectedDatabaseMarker:string};
export type WebsiteSyncOptions={load?:typeof loadDatabaseConfig;identity?:(config:Config)=>Identity;
  verify?:()=>Promise<void>;journalPath?:string;checkpointPath?:string;createWebsiteClient?:typeof createReadOnlyClient;
  onPersistedForms?:(station:WebsiteStationPlan['station'],forms:number[])=>void;
  plans:WebsiteStationPlan[];runId?:string;readSource:(plans:WebsiteStationPlan[],keys:PublishedKey[])=>Promise<FactoryWebsiteSource>};

export function canonicalIdentity(config:Config):Identity{
  const managed=validateWebsiteConnectionConfig(loadWebsiteRuntimeEnv());
  const target=projectWebsiteConnection(managed.databaseUrl);
  requireWebsite(target.host===config.host&&target.port===config.port&&target.database===config.database&&
    target.user===config.login&&target.password===config.password,'WEBSITE_APPROVED_TARGET_MISMATCH');
  requireWebsite(managed.expectedDatabaseOwner&&managed.expectedDatabaseMarker,'WEBSITE_IDENTITY_REFERENCE_REQUIRED');
  return {expectedDatabaseOwner:managed.expectedDatabaseOwner,expectedDatabaseMarker:managed.expectedDatabaseMarker};
}

export function stationReport(plan:WebsiteStationPlan){
  return {station:plan.station,table:plan.table,columns:plan.columns.length,initialRows:0,persistedRows:null as number|null,
    insert:0,update:0,skip:0,deleteIneligible:0,held:0,removedReasons:{} as Record<string,number>,
    holdReasons:{} as Record<string,number>,persistedParity:false,removedReadback:0};
}
const tally=(object:Record<string,number>,key:string)=>{object[key]=(object[key]??0)+1;};
const same=(row:LosslessRow,other:LosslessRow)=>row.length===other.length&&row.every((value,i)=>value===other[i]);
const editMetadataColumns=new Set(['sys_update_time','edit_refer_status','sys_update_term','sys_update_user']);

function matchesEarlierWebsiteCopy(plan:WebsiteStationPlan,source:LosslessRow,stored:LosslessRow){
  const sourceTime=historicalTimestampKey(source[plan.updated]);
  const storedTime=historicalTimestampKey(stored[plan.updated]);
  return Boolean(sourceTime&&storedTime&&sourceTime>storedTime&&source.length===plan.columns.length&&stored.length===source.length&&
    plan.columns.every((column,i)=>source[i]===stored[i]||editMetadataColumns.has(column.name)));
}

export function publishedKeys(plan:WebsiteStationPlan,rows:Map<number,LosslessRow>):PublishedKey[]{
  const origin=plan.columns.findIndex(c=>c.name==='rep_top_org'),form=plan.columns.findIndex(c=>c.name==='def_top_id');
  return [...rows].map(([id,row])=>({station:plan.station,id,root:Number(row[origin])||id,
    form:Number(row[form]),registered:row[plan.registered],updated:row[plan.updated]}));
}

export function compareStation(plan:WebsiteStationPlan,source:Map<number,SourceEntry>,stored:Map<number,LosslessRow>,
  summary:ReturnType<typeof stationReport>,absent=new Set<number>(),repeated=new Set<number>()){
  const inserted:LosslessRow[]=[],updated:LosslessRow[]=[],removed:number[]=[];
  const expected=new Map<number,LosslessRow>();
  const identity=['rep_top_org','def_top_id','sys_regist_time'].map(name=>plan.columns.findIndex(c=>c.name===name));
  // Connect both snapshots, including a changed parent, before authorizing any member.
  const parents=new Map<number,number>();
  function root(id:number){
    let key=id;
    while(parents.has(key))key=parents.get(key)!;
    if(key!==id)parents.set(id,key);
    return key;
  }
  function link(id:number,parent:number){
    const a=root(id),b=root(parent);
    if(a!==b)parents.set(a,b);
  }
  for(const doc of source.values())link(doc.id,doc.original??doc.id);
  for(const key of publishedKeys(plan,stored))link(key.id,key.root);
  const groups=new Map<number,number[]>();
  for(const id of new Set([...source.keys(),...stored.keys()])){
    const key=root(id),group=groups.get(key)??[];
    group.push(id);
    groups.set(key,group);
  }
  function conflict(id:number){
    const doc=source.get(id),prior=stored.get(id);
    if(!doc){
      if(!absent.has(id)||!prior)return 'SOURCE_KEY_MISSING';
      const field=(name:string)=>prior[plan.columns.findIndex(column=>column.name===name)];
      const eligible=classifyWebsiteRow(plan,prior,field('deleted'),field('edit_refer_status'),Number(field('def_top_id')));
      return eligible.eligible&&Number(prior[0])===id?null:'DESTINATION_IDENTITY_UNCERTAIN';
    }
    const {row,selection}=doc;
    if(!doc.authoritative){
      const latest=doc.replacementId===undefined?undefined:source.get(doc.replacementId);
      if(!latest?.authoritative||!(latest.selection.eligible||latest.selection.removable))return 'INELIGIBILITY_UNCERTAIN';
      if(!prior||same(row,prior)||matchesEarlierWebsiteCopy(plan,row,prior))return null;
      // A corrected historical copy requires complete immutable provenance as well as newer time.
      if(identity.some(i=>i<0||row[i]===null||row[i]!==prior[i])||
        Number(row[0])!==id||Number(row[identity[1]])!==doc.form)return 'SUPERSEDED_DESTINATION_MISMATCH';
    }else if(!selection.eligible&&!selection.removable)return 'INELIGIBILITY_UNCERTAIN';
    if(!prior||same(row,prior))return null;
    if(identity.some(i=>i<0||row[i]!==prior[i])||!historicalTimestampKey(row[plan.registered]))
      return 'DESTINATION_IDENTITY_UNCERTAIN';
    const time=historicalTimestampKey(row[plan.updated]),before=historicalTimestampKey(prior[plan.updated]);
    if(time&&before&&(time>before||time===before&&repeated.has(id)))return null;
    return doc.authoritative?'DESTINATION_TIME_CONFLICT':'SUPERSEDED_DESTINATION_MISMATCH';
  }
  for(const ids of groups.values()){
    const issue=ids.some(id=>!source.has(id)&&!absent.has(id))?'SOURCE_KEY_MISSING':
      ids.map(conflict).find(Boolean);
    if(issue){
      summary.held++;
      tally(summary.holdReasons,issue);
      for(const id of ids){
        const prior=stored.get(id);
        if(prior){expected.set(id,prior);summary.skip++;}
      }
      continue;
    }
    for(const id of ids){
      const doc=source.get(id),prior=stored.get(id);
      if(doc?.selection.eligible){
        expected.set(id,doc.row);
        if(!prior)inserted.push(doc.row);
        else if(same(doc.row,prior))summary.skip++;
        else updated.push(doc.row);
      }else if(prior){
        removed.push(id);
        for(const reason of doc?.selection.reasons??['SOURCE_ABSENT'])tally(summary.removedReasons,reason);
      }
    }
  }
  return {inserted,updated,removed,expected};
}

function writeWebsiteCheckpoint(file:string,record:object){
  mkdirSync(dirname(file),{recursive:true,mode:0o700});
  const temporary=file+'.'+randomUUID()+'.tmp';
  const descriptor=openSync(temporary,'wx',0o600);
  try{writeFileSync(descriptor,JSON.stringify(record)+'\n');fsyncSync(descriptor);}
  finally{closeSync(descriptor);}
  renameSync(temporary,file);
}

export async function syncWebsiteStations(options:WebsiteSyncOptions){
  const started=performance.now();
  const attempt={...options,runId:options.runId??randomUUID()};
  const baseline=new Map<string,{oid:string;digest:string}>();
  const first=await syncWebsiteStationsOnce(attempt,baseline);
  if(first.error!=='SYNC2_WEBSITE_CHANGED_DURING_FACTORY_READ'||first.commit!=='NOT_STARTED'||
    first.rollback!=='CONFIRMED'||first.websiteClose!=='CONFIRMED')return first;

  // A competing change invalidated the preflight baseline. Read both sides again before planning writes.
  const second=await syncWebsiteStationsOnce(attempt,baseline,false);
  return {...second,attemptedAt:first.attemptedAt,elapsedMs:Math.round(performance.now()-started)};
}

async function syncWebsiteStationsOnce(options:WebsiteSyncOptions&{runId:string},
  baseline:Map<string,{oid:string;digest:string}>,allowConfirmation=true){
  const started=performance.now();
  const report={runId:options.runId,attemptedAt:new Date().toISOString(),
    succeededAt:null as string|null,status:'BLOCKED',stage:'evidence',activeStation:null as string|null,error:null as string|null,
    source:null as FactoryWebsiteSource['report']|null,websiteIdentityVerified:false,
    commit:'NOT_STARTED' as Cleanup|'ROLLED_BACK',rollback:'NOT_STARTED' as Cleanup,readback:'NOT_STARTED' as Cleanup,
    readbackRollback:'NOT_STARTED' as Cleanup,websiteClose:'NOT_STARTED' as Cleanup,lock:'NOT_STARTED',lockRelease:'NOT_STARTED',
    previousCommit:null as string|null,checkpoint:'NOT_STARTED',protectedTables:0,protectedParity:false,
    protectedFingerprints:{before:null as string|null,after:null as string|null},destinationBoundaryVerified:false,
    factoryWrites:0,elapsedMs:0,batchSize:websiteBatchSize,workBudgetMs:websiteWorkBudgetMs,
    stations:[] as ReturnType<typeof stationReport>[]};
  let website:WebsiteSqlClient|undefined,locked=false,transaction:'none'|'write'|'readback'='none';
  try{
    const {plans}=options;
    requireWebsite(plans.length===3,'SYNC2_STATION_PLANS_REQUIRED');
    report.stations=plans.map(stationReport);
    const load=options.load??loadDatabaseConfig;
    const target=load('website');
    requireWebsite(target.target==='website','SYNC2_WEBSITE_TARGET_MISMATCH');
    const expectedIdentity=(options.identity??canonicalIdentity)(target);
    const transport=selectPostgresTransport('website',target.host);
    const session=website=(options.createWebsiteClient??createReadOnlyClient)(target,transport);
    let sql=openBoundedWebsiteSql(session,started);
    const prepare=async (readOnly:boolean)=>{
      const mode=readOnly?'READ ONLY':'READ WRITE';
      requireWebsite((await sql.query('BEGIN ISOLATION LEVEL REPEATABLE READ '+mode)).command==='BEGIN','SYNC2_WEBSITE_BEGIN_FAILED');
      // LOCK precedes the first snapshot-acquiring query in the write transaction.
      if(!readOnly)for(const plan of plans)await sql.query('LOCK TABLE ONLY '+plan.relation+' IN SHARE ROW EXCLUSIVE MODE');
      requireWebsite(verifyProbe(await sql.query(probeSql),target,transport,readOnly)==='OK','SYNC2_WEBSITE_IDENTITY_MISMATCH');
      const {rows:[identity]}=await sql.query(websiteVerificationIdentitySQL);
      requireWebsite(identity?.owner===expectedIdentity.expectedDatabaseOwner&&identity.marker===expectedIdentity.expectedDatabaseMarker&&
        identity.database===target.database&&identity.sessionLogin===target.login&&identity.currentRole===target.login,
      'SYNC2_WEBSITE_APPROVED_IDENTITY_MISMATCH');
      await sql.query('SET LOCAL search_path = pg_catalog');
      await sql.query('SET LOCAL row_security = off');
      await sql.query("SET LOCAL DateStyle TO 'ISO, YMD'");
    };

    report.stage='website-connect';
    await session.connect();
    transaction='write';
    await prepare(true);
    report.websiteIdentityVerified=true;
    report.stage='website-serialization';
    const {rows:[lock]}=await sql.query('SELECT pg_catalog.pg_try_advisory_lock($1::integer,$2::integer) AS held',websiteLock);
    locked=lock?.held===true;
    report.lock=locked?'ACQUIRED':'BUSY';
    requireWebsite(locked,'SYNC2_ALREADY_RUNNING');
    const journal=openSyncCommitJournal(target,options.journalPath??websiteSyncPendingFile);
    report.stage='website-commit-reconciliation';
    report.previousCommit=await journal.reconcile(sql.query,options.checkpointPath??checkpointFile);
    report.stage='website-baseline';
    const keys:PublishedKey[]=[],priorRows=new Map<string,Map<number,LosslessRow>>();
    for(const plan of plans){
      report.activeStation=plan.station;
      await sql.query('LOCK TABLE ONLY '+plan.relation+' IN ACCESS SHARE MODE');
      const oid=await inspectWebsiteStation(sql,plan);
      const previous=baseline.get(plan.table);
      requireWebsite(!previous||oid===previous.oid,'SYNC2_WEBSITE_RELATION_CHANGED_DURING_FACTORY_READ');
      const rows=await websiteDestinationRows(sql,plan);
      keys.push(...publishedKeys(plan,rows));
      priorRows.set(plan.table,rows);
      baseline.set(plan.table,{oid,digest:websiteRowsDigest(rows)});
    }
    requireWebsite((await sql.query('ROLLBACK')).command==='ROLLBACK','SYNC2_BASELINE_ROLLBACK_UNCONFIRMED');
    transaction='none';

    report.stage='source-snapshot';
    report.activeStation=null;
    const read=async()=>{
      const source=await options.readSource(plans,keys);
      report.source=source.report;
      requireWebsite(source.report.status==='COMPLETE'&&source.report.snapshot&&source.report.identityVerified&&
        source.report.rollback==='CONFIRMED'&&source.report.close==='CONFIRMED'&&source.report.stations.length===plans.length&&
        plans.every((plan,i)=>source.report.stations[i].station===plan.station&&source.report.stations[i].endOfStream&&source.tables.has(plan.table)),
        source.report.error??'DIRECT_FACTORY_SOURCE_INCOMPLETE');
      return source;
    };
    let source=await read();
    const repeated=new Set<number>();
    const tied=plans.flatMap(plan=>[...source.tables.get(plan.table)!.values()].filter(doc=>{
      const prior=priorRows.get(plan.table)!.get(doc.id);
      return prior&&doc.authoritative&&(doc.selection.eligible||doc.selection.removable)&&!same(prior,doc.row)&&
        historicalTimestampKey(prior[plan.updated])&&prior[plan.updated]===doc.row[plan.updated]&&
        prior[plan.registered]===doc.row[plan.registered];
    }).map(doc=>({plan,doc})));
    if(allowConfirmation&&tied.length){
      sql.check();
      source=await read();
      sql.check();
      for(const {plan,doc} of tied){
        const fresh=source.tables.get(plan.table)!.get(doc.id);
        if(fresh?.authoritative&&fresh.original===doc.original&&same(fresh.row,doc.row))repeated.add(doc.id);
      }
    }
    priorRows.clear();
    report.stage='website-write-preflight';
    sql=openBoundedWebsiteSql(session);
    transaction='write';
    await prepare(false);
    const protectedBefore=await protectedWebsiteSnapshot(sql);
    report.protectedTables=protectedBefore.count;
    report.protectedFingerprints.before=protectedBefore.sha256;
    const prepared=[];
    for(const [i,plan] of plans.entries()){
      const summary=report.stations[i];
      report.activeStation=plan.station;
      const previous=baseline.get(plan.table)!;
      const oid=await inspectWebsiteStation(sql,plan);
      requireWebsite(oid===previous.oid,'SYNC2_WEBSITE_RELATION_CHANGED_DURING_FACTORY_READ');
      const rows=await websiteDestinationRows(sql,plan);
      requireWebsite(websiteRowsDigest(rows)===previous.digest,'SYNC2_WEBSITE_CHANGED_DURING_FACTORY_READ');
      summary.initialRows=rows.size;
      const entries=source.tables.get(plan.table)!;
      const changes=compareStation(plan,entries,rows,summary,source.absent,repeated);
      requireWebsite(entries.size===source.report.stations[i].rows&&
        [...entries.values()].filter(entry=>entry.selection.eligible).length===source.report.stations[i].eligible,'SYNC2_ELIGIBLE_COUNT_MISMATCH');
      prepared.push({plan,summary,oid,changes});
    }
    requireWebsite((await protectedWebsiteSnapshot(sql)).sha256===protectedBefore.sha256,'SYNC2_PROTECTED_BASELINE_CHANGED');
    report.destinationBoundaryVerified=true;
    report.activeStation=null;
    const partial=prepared.some(record=>record.summary.held>0);
    await options.verify?.();
    let wrote=false;
    for(const {plan,summary,changes} of prepared){
      report.activeStation=plan.station;
      report.stage='website-write';
      await writeWebsiteRows(sql,plan,changes.inserted,false);
      await writeWebsiteRows(sql,plan,changes.updated,true);
      summary.insert=changes.inserted.length;
      summary.update=changes.updated.length;
      for(const id of changes.removed){
        const removal=await sql.query(`DELETE FROM ONLY ${plan.relation} WHERE "rep_top_id"=$1::integer RETURNING "rep_top_id"`,[id]);
        requireWebsite(removal.command==='DELETE'&&removal.rowCount===1&&removal.rows[0]?.rep_top_id===id,
          'SYNC2_TARGETED_DELETE_MISMATCH');
        summary.deleteIneligible++;
      }
      wrote ||= Boolean(summary.insert||summary.update||summary.deleteIneligible);
      requireWebsite(summary.initialRows+summary.insert-summary.deleteIneligible===changes.expected.size&&
        summary.insert+summary.update+summary.skip===changes.expected.size,'SYNC2_WEBSITE_ACTION_COUNT_MISMATCH');
      const actual=await websiteDestinationRows(sql,plan);
      requireWebsite(websiteRowsDigest(actual)===websiteRowsDigest(changes.expected),'SYNC2_WEBSITE_PRECOMMIT_PARITY_MISMATCH');
    }

    report.activeStation=null;
    report.stage='website-commit';
    report.protectedFingerprints.after=(await protectedWebsiteSnapshot(sql)).sha256;
    report.protectedParity=report.protectedFingerprints.after===protectedBefore.sha256;
    requireWebsite(report.protectedParity,'SYNC2_PROTECTED_BASELINE_CHANGED');
    await options.verify?.();
    if(wrote){
      const {rows:[xact]}=await sql.query('SELECT pg_catalog.txid_current()::text AS id');
      requireWebsite(typeof xact?.id==='string'&&/^\d+$/.test(xact.id),'SYNC2_TRANSACTION_ID_UNCONFIRMED');
      try{journal.record(xact.id,report.runId);}catch{requireWebsite(false,'SYNC2_COMMIT_JOURNAL_FAILED');}
    }
    sql.check();
    report.commit='UNCONFIRMED';
    const commit=await session.query('COMMIT');
    transaction='none';
    if(commit.command==='ROLLBACK'){report.commit='ROLLED_BACK';report.rollback='CONFIRMED';}
    requireWebsite(commit.command==='COMMIT','SYNC2_COMMIT_UNCONFIRMED');
    report.commit='CONFIRMED';

    report.stage='website-persisted-readback';
    report.readback='UNCONFIRMED';
    sql=openBoundedWebsiteSql(session);
    transaction='readback';
    await prepare(true);
    for(const {plan,summary,oid,changes} of prepared){
      report.activeStation=plan.station;
      await sql.query('LOCK TABLE ONLY '+plan.relation+' IN ACCESS SHARE MODE');
      const current=await inspectWebsiteStation(sql,plan);
      requireWebsite(current===oid,'SYNC2_WEBSITE_PERSISTED_LAYOUT_MISMATCH');
      const rows=await websiteDestinationRows(sql,plan);
      summary.persistedRows=rows.size;
      summary.removedReadback=changes.removed.filter(id=>!rows.has(id)).length;
      summary.persistedParity=rows.size===changes.expected.size&&websiteRowsDigest(rows)===websiteRowsDigest(changes.expected)&&
        summary.removedReadback===summary.deleteIneligible;
      requireWebsite(summary.persistedParity,'SYNC2_WEBSITE_PERSISTED_PARITY_MISMATCH');
      if(options.onPersistedForms){
        const index=plan.columns.findIndex(column=>column.name==='def_top_id');
        const written=new Set<number>();
        for(const group of [changes.inserted,changes.updated]){
          for(const row of group)if(index>=0&&row[index])written.add(Number(row[index]));
        }
        options.onPersistedForms(plan.station,[...written]);
      }
    }
    report.activeStation=null;
    requireWebsite((await sql.query('ROLLBACK')).command==='ROLLBACK','SYNC2_READBACK_END_UNCONFIRMED');
    report.readback='CONFIRMED';
    report.readbackRollback='CONFIRMED';
    transaction='none';
    report.stage='checkpoint';
    try{
      writeWebsiteCheckpoint(options.checkpointPath??checkpointFile,{...(partial&&{outcome:'PARTIAL',
        digest:prepared.map(record=>websiteRowsDigest(record.changes.expected)).join('.')}),runId:report.runId,source:source.report.snapshot,
        persistedAt:new Date().toISOString(),stations:report.stations.map(row=>({station:row.station,rows:row.persistedRows}))});
      if(wrote)journal.clear();
      report.checkpoint='CONFIRMED';
    }catch{requireWebsite(false,'SYNC2_CHECKPOINT_FAILED');}
  }catch(error){report.error=websiteSyncError(error);}
  finally{
    if(website){
      if(transaction!=='none'&&report.commit!=='UNCONFIRMED'){
        const field=transaction==='write'?'rollback':'readbackRollback';
        report[field]='UNCONFIRMED';
        try{if((await website.query('ROLLBACK')).command==='ROLLBACK')report[field]='CONFIRMED';}catch{/* Preserve incomplete cleanup. */}
      }
      if(locked&&report.commit!=='UNCONFIRMED'){
        try{
          const {rows:[release]}=await website.query('SELECT pg_catalog.pg_advisory_unlock($1::integer,$2::integer) AS released',websiteLock);
          if(release?.released===true)report.lockRelease='CONFIRMED';
        }catch{/* The connection close also releases the lock. */}
      }
      report.websiteClose='UNCONFIRMED';
      try{await website.end();report.websiteClose='CONFIRMED';}catch{/* Preserve incomplete cleanup. */}
      if(locked&&report.lockRelease!=='CONFIRMED')report.lockRelease=report.websiteClose==='CONFIRMED'?'SESSION_CLOSED':'UNCONFIRMED';
    }
  }
  if(!report.error&&report.commit==='CONFIRMED'&&report.readback==='CONFIRMED'&&
    report.checkpoint==='CONFIRMED'&&report.websiteClose==='CONFIRMED'){
    const partial=report.stations.some(row=>row.held>0);
    report.status=partial?'PARTIAL':'COMPLETE';report.stage='complete';
    if(!partial)report.succeededAt=new Date().toISOString();
  }else if(report.commit==='CONFIRMED'||report.commit==='UNCONFIRMED'||report.rollback==='UNCONFIRMED'){
    report.status='INCOMPLETE';report.error??='SYNC2_CLEANUP_UNCONFIRMED';
  }else if(report.error==='SYNC2_ALREADY_RUNNING')report.status='BUSY';
  else if(report.source?.status==='COMPLETE')report.status='FAILED';
  report.elapsedMs=Math.round(performance.now()-started);
  return report;
}
