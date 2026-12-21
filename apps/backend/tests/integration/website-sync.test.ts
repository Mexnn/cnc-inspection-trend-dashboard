import assert from 'node:assert/strict';
import {writeFileSync,existsSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {classifyWebsiteChoice,classifyWebsiteRow} from '../../src/config/website-sync-contract.js';
import { syntheticWebsiteSyncPlan } from '../harness/sync-evidence-fixture.js';
import {compareStation,stationReport,syncWebsiteStations} from '../../src/config/website-sync.js';
import {selectWebsiteLineage,type FactoryWebsiteSource,type WebsiteSqlClient} from '../../src/config/website-sync-source.js';
import {columnsSql,entrySql,keySql} from '../../src/config/station-schema.js';
import {openSyncCommitJournal} from '../../src/config/website-sync-journal.js';
import {probeSql} from '../../src/config/database-probe.js';
import {websiteVerificationIdentitySQL} from '../../src/config/website-connection-verification.js';
import type {LosslessRow} from '../../src/config/factory-latest-read.js';

const plans=syntheticWebsiteSyncPlan();
type Plan=(typeof plans)[number];
function completeRow(plan:(typeof plans)[number]){
  const row:LosslessRow=plan.columns.map(()=>null);
  row[plan.model]='Unlisted spelling 20 tonne – fixture';
  row[plan.serial]='fixture';
  row[plan.date]='2026-12-03 00:00:00';
  for(const point of plan.points){
    row[point.actual]=point.kind==='choice'?'1.0000000000':'0.0000000000';
    if(point.kind==='measurement'){row[point.std]='1–2';row[point.min]='1.0000000000';row[point.max]='2.0000000000';}
  }
  return row;
}

function version(plan:Plan,id:number,original:number,updated:string|null,registered='2026-12-03 00:00:00'){
  const row=completeRow(plan);
  row[0]=String(id);
  row[plan.registered]=registered;
  row[plan.updated]=updated;
  return {id,original,registered,updated,row,form:100,deleted:'0',editStatus:'4'};
}

function compareLineage(plan:Plan,docs:ReturnType<typeof version>[],stored:Map<number,LosslessRow>){
  const source=new Map([...selectWebsiteLineage(plan,docs)].map(entry=>[entry.id,entry]));
  const summary=stationReport(plan);
  return {changes:compareStation(plan,source,stored,summary),summary};
}

function earlierWebsiteCopy(plan:Plan,row:LosslessRow,updated:string|null){
  const copy=row.slice();
  copy[plan.updated]=updated;
  for(const name of ['edit_refer_status','sys_update_term','sys_update_user']){
    const index=plan.columns.findIndex(column=>column.name===name);
    assert.ok(index>=0);
    copy[index]=name==='edit_refer_status'?'4':'earlier '+name;
  }
  return copy;
}

test('direct reconciliation holds same-time differences and preserves a destination missing from the snapshot',()=>{
  const plan=plans[0];
  const document=version(plan,1,1,'2026-12-03 01:00:00');
  const entries=new Map([...selectWebsiteLineage(plan,[document])].map(entry=>[entry.id,entry]));
  const differing=document.row.slice();
  differing[plan.serial]='previous confirmed serial';
  const stored=new Map([[1,differing],[2,version(plan,2,2,'2026-12-03 00:00:01').row]]);
  const summary=stationReport(plan);
  const result=compareStation(plan,entries,stored,summary);
  assert.deepEqual(result.updated,[]);
  assert.deepEqual(result.removed,[]);
  assert.deepEqual(summary.holdReasons,{DESTINATION_TIME_CONFLICT:1,SOURCE_KEY_MISSING:1});
});

test('applies 14/35/22 station points to all nonblank models and accepts NG, zero, and out-of-bounds measurements',()=>{
  assert.deepEqual(plans.map(plan=>plan.columns.length),[78,161,86]);
  assert.deepEqual(plans.map(plan=>plan.points.length),[14,35,22]);
  for(const plan of plans){
    const row=completeRow(plan);
    assert.deepEqual(classifyWebsiteRow(plan,row,'0','4'),{eligible:true,removable:false,reasons:[]});
  }
});

test('interprets exact numeric one as OK and any other finite numeric Choice as NG',()=>{
  for(const raw of ['1','1.0000000000'])assert.equal(classifyWebsiteChoice(raw),'OK');
  for(const raw of ['0','2','3','-1','-0.5000000000','0.9999999999','1.0000000001','999999999.9999999999'])
    assert.equal(classifyWebsiteChoice(raw),'NG');
  assert.equal(classifyWebsiteChoice(null),'MISSING');
  for(const raw of ['','NaN','Infinity','-Infinity','foo','1\n'])assert.equal(classifyWebsiteChoice(raw),'INVALID');
});

test('applies the unified result rule to all 15 Choice bindings and retains their raw values',()=>{
  const choiceColumns={CENTER:[11,12,13,14,37,38,39],ARM:[81,82,85,86,89,90],BOOM:[89,90]};
  for(const plan of plans){
    const choices=plan.points.filter(point=>point.kind==='choice');
    assert.deepEqual(choices.map(point=>plan.columns[point.actual].name).sort(),
      choiceColumns[plan.station].map(id=>`cluster_1_${id}_n`).sort());
    for(const point of choices){
      const row=completeRow(plan);
      for(const raw of ['0','2','3','-1.5000000000','0.9999999999']){
        row[point.actual]=raw;
        assert.deepEqual(classifyWebsiteRow(plan,row,'0','4'),{eligible:true,removable:false,reasons:[]});
        assert.equal(row[point.actual],raw);
      }
      for(const raw of [null,'invalid','NaN','Infinity']){
        row[point.actual]=raw;
        assert.deepEqual(classifyWebsiteRow(plan,row,'0','4'),
          {eligible:false,removable:true,reasons:['RESULT_MISSING_OR_INVALID']});
      }
    }
  }
});

test('reports overlapping completeness failures and holds uncertain source status',()=>{
  const plan=plans[1],row=completeRow(plan);
  const measurement=plan.points.find(point=>point.kind==='measurement');
  const choice=plan.points.find(point=>point.kind==='choice');
  assert.ok(measurement&&choice);
  row[plan.model]='  ';row[plan.serial]=null;row[plan.date]='invalid date';
  row[measurement.actual]=null;row[measurement.std]=' ';row[measurement.min]=null;row[choice.actual]=null;
  assert.deepEqual(new Set(classifyWebsiteRow(plan,row,'0','4').reasons),new Set([
    'MODEL_MISSING','SERIAL_MISSING','INSPECTION_DATE_MISSING_OR_INVALID','RESULT_MISSING_OR_INVALID',
    'STANDARD_MISSING','BOUNDS_MISSING_OR_INVALID',
  ]));
  assert.ok(classifyWebsiteRow(plan,row,'0','4').removable);
  const invalid=completeRow(plan);
  invalid[choice.actual]='99';invalid[measurement.actual]='bad';invalid[measurement.std]='no tolerance';
  invalid[measurement.min]='3';invalid[measurement.max]='2';
  assert.deepEqual(new Set(classifyWebsiteRow(plan,invalid,'0','4').reasons),new Set([
    'RESULT_MISSING_OR_INVALID','STANDARD_INVALID','BOUNDS_MISSING_OR_INVALID',
  ]));
  assert.equal(classifyWebsiteRow(plan,invalid,'0','4').removable,true);
  assert.deepEqual(classifyWebsiteRow(plan,completeRow(plan),'1','7'),
    {eligible:false,removable:false,reasons:['SOURCE_STATUS_UNCERTAIN']});
});

test('retains aggregate eligibility and removal decisions for all three stations',()=>{
  for(const plan of plans){
    const row=completeRow(plan);
    for(const point of plan.points){
      row[point.actual]=null;
      if(point.kind==='measurement') row[point.std]=row[point.min]=row[point.max]=null;
    }
    assert.deepEqual(classifyWebsiteRow(plan,row,'0','0'),{
      eligible:false,removable:true,reasons:['RESULT_MISSING_OR_INVALID','STANDARD_MISSING','BOUNDS_MISSING_OR_INVALID'],
    });
    row[plan.model]=null;row[plan.serial]=' ';row[plan.date]='bad';
    assert.deepEqual(classifyWebsiteRow(plan,row,'1','7'),{
      eligible:false,removable:false,reasons:['SOURCE_STATUS_UNCERTAIN','MODEL_MISSING','SERIAL_MISSING',
        'INSPECTION_DATE_MISSING_OR_INVALID','RESULT_MISSING_OR_INVALID','STANDARD_MISSING','BOUNDS_MISSING_OR_INVALID'],
    });
  }
});

test('admits BOOM 13T form 1729 gap readings with blank STD and preserves source values',()=>{
  const plan=plans.find(item=>item.station==='BOOM')!;
  const gap=plan.points.find(point=>point.kind==='measurement'&&point.point==='b7_gap_lh');
  assert.ok(gap&&gap.kind==='measurement');
  const report={...version(plan,1,1,'2026-12-11 08:00:00'),form:1729};
  report.row[plan.model]='13T';
  report.row[gap.std]=null;
  const [selected]=selectWebsiteLineage(plan,[report]);
  assert.deepEqual(selected.selection,{eligible:true,removable:false,reasons:[]});
  assert.equal(selected.row[gap.std],null);

  assert.deepEqual(classifyWebsiteRow(plan,report.row,'0','4',1653).reasons,['STANDARD_MISSING']);
  report.row[plan.model]='20T';
  assert.deepEqual(classifyWebsiteRow(plan,report.row,'0','4',1729).reasons,['STANDARD_MISSING']);
  report.row[plan.model]='13T';
  report.row[gap.std]='missing standard';
  assert.deepEqual(classifyWebsiteRow(plan,report.row,'0','4',1729).reasons,['STANDARD_INVALID']);
  report.row[gap.std]=null;
  report.row[gap.actual]=null;
  report.row[gap.max]=null;
  assert.deepEqual(classifyWebsiteRow(plan,report.row,'0','4',1729).reasons,['RESULT_MISSING_OR_INVALID','BOUNDS_MISSING_OR_INVALID']);
});

test('uses each actual source ID once, keeps lineage reasons separate, and preserves hold and delete decisions',()=>{
  const [plan]=plans;
  const make=(id:number,updated:string,row=completeRow(plan))=>({id,original:123,registered:'2026-12-03 00:00:00',updated,
    row,form:1649,deleted:'0',editStatus:'0'});
  const old=make(123,'2026-12-03 00:00:00');
  const current=make(987,'2026-12-03 00:30:00');
  current.row[plan.points[0].actual]=null;
  current.row[plan.model]=null;
  for(const doc of [old,current]){
    doc.row[plan.registered]=doc.registered;
    doc.row[plan.updated]=doc.updated;
  }
  const decisions=[...selectWebsiteLineage(plan,[old,current])];
  assert.deepEqual(decisions.map(item=>[item.id,item.authoritative,item.selection.reasons]),[
    [123,false,['SUPERSEDED_SOURCE_VERSION']],[987,true,['MODEL_MISSING','RESULT_MISSING_OR_INVALID']],
  ]);
  const summary=stationReport(plan);
  const previous=current.row.slice();
  previous[plan.updated]='2026-12-03 00:15:00';
  const comparison=compareStation(plan,new Map(decisions.map(d=>[d.id,d])),new Map([[old.id,old.row],[current.id,previous],
    [1000,completeRow(plan)]]),summary);
  assert.deepEqual(comparison.removed,[123,987]);
  assert.equal(summary.held,1);
  assert.deepEqual(summary.holdReasons,{SOURCE_KEY_MISSING:1});
  const tied=[...selectWebsiteLineage(plan,[old,{...current,updated:old.updated}])];
  assert.ok(tied.every(entry=>!entry.selection.eligible&&!entry.selection.removable));
  assert.deepEqual(tied.flatMap(item=>item.selection.reasons),['SOURCE_IDENTITY_OR_TIME_UNRESOLVED','SOURCE_IDENTITY_OR_TIME_UNRESOLVED']);
});

for(const plan of plans){
  test(plan.station+' replaces verified older keys with the unique latest version, including an NG inspection',()=>{
    const root=version(plan,20,20,'2026-12-03 00:00:00');
    const old=version(plan,30,20,'2026-12-03 00:01:00');
    const latest=version(plan,10,20,'2026-12-03 00:01:00.000001');
    latest.row[plan.points.find(point=>point.kind==='choice')!.actual]='-2.0000000000';
    const docs=[latest,root,old];
    const earlierOld=earlierWebsiteCopy(plan,old.row,'2026-12-03 00:00:59');
    const prior=new Map([[root.id,root.row.slice()],[old.id,earlierOld]]);
    const first=compareLineage(plan,docs,prior);
    assert.deepEqual(first.changes,{
      inserted:[latest.row],updated:[],removed:[20,30],expected:new Map([[10,latest.row]]),
    });
    assert.equal(first.summary.held,0);
    assert.deepEqual(first.summary.removedReasons,{SUPERSEDED_SOURCE_VERSION:2});
    const alreadyPresent=compareLineage(plan,docs,new Map([...prior,[10,latest.row.slice()]]));
    assert.deepEqual(alreadyPresent.changes.removed,[20,30]);
    assert.deepEqual(alreadyPresent.changes.inserted,[]);
    assert.equal(alreadyPresent.summary.skip,1);
    const laggingWinner=latest.row.slice();
    laggingWinner[plan.updated]=old.updated;
    const update=compareLineage(plan,docs,new Map([...prior,[10,laggingWinner]]));
    assert.deepEqual(update.changes.updated,[latest.row]);
    assert.deepEqual(update.changes.removed,[20,30]);
    const rerun=compareLineage(plan,docs,first.changes.expected);
    assert.deepEqual(rerun.changes,{inserted:[],updated:[],removed:[],expected:first.changes.expected});
    assert.equal(rerun.summary.skip,1);
  });
}

test('keeps the old Website row when snapshot lineage, eligibility or destination evidence is uncertain',()=>{
  const plan=plans[1];
  const create=()=>[
    version(plan,1,1,'2026-12-03 00:00:00'),
    version(plan,2,1,'2026-12-03 00:10:00'),
  ] as const;
  const cases:Array<[string,(old:ReturnType<typeof version>,latest:ReturnType<typeof version>)=>void]>=[
    ['missing origin',(old,latest)=>{old.original=latest.original=999;}],
    ['different registration',(_,latest)=>{latest.row[plan.registered]=latest.registered='2026-12-02 00:00:00';}],
    ['invalid registration',(old,latest)=>{for(const doc of [old,latest])doc.row[plan.registered]=doc.registered='infinity';}],
    ['different form',(_,latest)=>{latest.form=200;}],
    ['tied update',(old,latest)=>{latest.row[plan.updated]=latest.updated=old.updated;}],
    ['invalid update',(old)=>{old.row[plan.updated]=old.updated='infinity';}],
    ['unknown old status',(old)=>{old.editStatus='9';}],
    ['unknown latest status',(_,latest)=>{latest.deleted='2';}],
  ];
  for(const [label,mutate] of cases){
    const [old,latest]=create();
    mutate(old,latest);
    const {changes,summary}=compareLineage(plan,[old,latest],new Map([[old.id,old.row.slice()]]));
    assert.deepEqual(changes.removed,[],label);
    assert.equal(summary.held,1,label);
    assert.equal(changes.expected.has(old.id),true,label);
  }
  const [old,latest]=create();
  const missingResult={...latest,row:latest.row.slice()};
  missingResult.row[plan.points[0].actual]=null;
  const confirmedIneligible=compareLineage(plan,[old,missingResult],new Map([[old.id,old.row]]));
  assert.deepEqual(confirmedIneligible.changes.removed,[old.id]);
  assert.deepEqual(confirmedIneligible.changes.inserted,[]);
  assert.equal(confirmedIneligible.summary.held,0);
  const earlier=earlierWebsiteCopy(plan,old.row,'2026-12-02 00:00:00');
  const withoutEligibleReplacement=compareLineage(plan,[old,missingResult],new Map([[old.id,earlier]]));
  assert.deepEqual(withoutEligibleReplacement.changes.removed,[old.id]);
  assert.deepEqual(withoutEligibleReplacement.summary.holdReasons,{});
  const separate=[...selectWebsiteLineage(plan,[old]),...selectWebsiteLineage(plan,[{...latest,original:latest.id}])];
  const separateSummary=stationReport(plan);
  const unrelated=compareStation(plan,new Map(separate.map(entry=>[entry.id,entry])),new Map([[old.id,old.row]]),separateSummary);
  assert.deepEqual(unrelated.removed,[]);
  assert.deepEqual(unrelated.inserted,[latest.row]);
  assert.equal(separateSummary.skip,1);
  const absent=compareLineage(plan,[latest],new Map([[old.id,old.row]]));
  assert.deepEqual(absent.changes.removed,[]);
  assert.deepEqual(absent.summary.holdReasons,{SOURCE_KEY_MISSING:1});
  const changedMeasurement=earlier.slice();
  changedMeasurement[plan.points[0].actual]='2';
  const changedOrigin=earlier.slice();
  const originIndex=plan.columns.findIndex(column=>column.name==='rep_top_org');
  assert.ok(originIndex>=0);
  changedOrigin[originIndex]='999';
  for(const altered of [changedMeasurement,changedOrigin,
    ...[old.updated,'2026-12-04 00:00:00',null].map(time=>earlierWebsiteCopy(plan,old.row,time))]){
    const {changes,summary}=compareLineage(plan,[old,latest],new Map([[old.id,altered]]));
    assert.deepEqual(changes.removed,[]);
    assert.deepEqual(summary.holdReasons,{SUPERSEDED_DESTINATION_MISMATCH:1});
  }
  for(const raw of [latest.updated,'2026-12-03 00:11:00',null]){
    const conflicting=latest.row.slice();
    conflicting[plan.updated]=raw;
    conflicting[plan.points[0].actual]='2';
    const {changes,summary}=compareLineage(plan,[old,latest],new Map([[old.id,old.row],[latest.id,conflicting]]));
    assert.deepEqual(changes.removed,[]);
    assert.ok(summary.held>0);
  }
});

const primaryKey={primary:true,unique:true,valid:true,partial:false,expression:false,columns:['rep_top_id']};
const result=(command:string,rows:unknown[]=[],names:string[]=[],rowCount=rows.length)=>
  ({command,rows,fields:names.map(name=>({name})),rowCount});
test('commits all station replacements together, with rollback and persisted readback verification',async t=>{
  const websiteConfig={target:'website' as const,database:'fixture_website',host:'127.0.0.1',port:2,login:'fixture',password:'unused'};
  const identity={expectedDatabaseOwner:'fixture',expectedDatabaseMarker:'fixture'};
  const cases=[
    {fault:'none',error:null},
    {fault:'lease lost',error:'SYNC2_FAILED'},
    {fault:'incomplete source',error:'DIRECT_FACTORY_SOURCE_INCOMPLETE'},
    {fault:'unverified source',error:'DIRECT_FACTORY_SOURCE_INCOMPLETE'},
    {fault:'held old version',error:null},
    {fault:'baseline changed once',error:null},
    {fault:'baseline changed twice',error:'SYNC2_WEBSITE_CHANGED_DURING_FACTORY_READ'},
    {fault:'baseline rollback unconfirmed',error:'SYNC2_WEBSITE_CHANGED_DURING_FACTORY_READ'},
    {fault:'replacement relation',error:'SYNC2_WEBSITE_RELATION_CHANGED_DURING_FACTORY_READ'},
    {fault:'baseline changed then relation replaced',error:'SYNC2_WEBSITE_RELATION_CHANGED_DURING_FACTORY_READ'},
    {fault:'mismatch at delete',error:'SYNC2_TARGETED_DELETE_MISMATCH'},
    {fault:'commit rollback',error:'SYNC2_COMMIT_UNCONFIRMED'},
    {fault:'commit lost',error:'SYNC2_FAILED'},
    {fault:'persisted parity',error:'SYNC2_WEBSITE_PERSISTED_PARITY_MISMATCH'},
    {fault:'protected parity',error:'SYNC2_PROTECTED_BASELINE_CHANGED'},
  ];
  for(const {fault,error} of cases){
    const dir=mkdtempSync(join(tmpdir(),'website-sync-fixture-'));
    t.after(()=>rmSync(dir,{recursive:true,force:true}));
    const checkpointPath=join(dir,'checkpoint.json'),journalPath=join(dir,'journal.json');
    const old=plans.map(plan=>version(plan,10,10,'2026-12-03 00:00:00'));
    const latest=plans.map(plan=>version(plan,20,10,'2026-12-03 00:10:00'));
    for(const [i,plan] of plans.entries()){
      for(const doc of [old[i],latest[i]]){
        doc.form=2001+i;
        doc.row[plan.columns.findIndex(column=>column.name==='def_top_id')]=String(doc.form);
      }
    }
    const initial=old.map(doc=>[doc.row.slice()]);
    initial[0][0]=earlierWebsiteCopy(plans[0],old[0].row,'2026-12-02 23:59:59');
    if(fault==='held old version')initial[1][0][plans[1].updated]='2026-12-03 00:11:00';
    const beforeSyncWrites=structuredClone(initial);
    let persisted=structuredClone(initial),rows=persisted,readOnly=true,committed=false,index=0,fetches=0,sourceReads=0,connections=0;
    const deletes:number[]=[],inserts:number[]=[];
    const source:FactoryWebsiteSource={
      report:{status:'COMPLETE',stage:'complete',error:null,identityVerified:fault!=='unverified source',
        snapshot:{startedAt:'2026-12-07 07:00:00',sha256:'1'.repeat(64),isolation:'repeatable read'},
        rollback:'CONFIRMED',close:'CONFIRMED',elapsedMs:0,workingBytesEstimated:0,
        stations:plans.map((plan,i)=>({station:plan.station,table:plan.table,columns:plan.columns.length,
          rows:2,eligible:1,excluded:1,endOfStream:fault!=='incomplete source'||i!==1,reasons:{},formCoverage:{}}))},
      tables:new Map(plans.map((plan,i)=>[plan.table,new Map([...selectWebsiteLineage(plan,[old[i],latest[i]])]
        .map(entry=>[entry.id,entry]))])),
    };
    const website={async connect(){connections++;},async end(){},async query(input:string|{text:string},params:LosslessRow=[]){
      const text=typeof input==='string'?input:input.text;
      const command=text.split(' ')[0];
      if(command==='BEGIN'){
        readOnly=text.endsWith('READ ONLY');
        rows=structuredClone(persisted);
      }
      if(text===probeSql)return result('SELECT',[{ok:1,database:websiteConfig.database,port:websiteConfig.port,
        address:websiteConfig.host,login:websiteConfig.login,role:websiteConfig.login,readOnly,tls:false}]);
      if(text===websiteVerificationIdentitySQL)return result('SELECT',[{owner:'fixture',marker:'fixture',
        database:websiteConfig.database,sessionLogin:websiteConfig.login,currentRole:websiteConfig.login}]);
      if(text.includes('pg_try_advisory_lock'))return result('SELECT',[{held:true}]);
      if(text.includes('pg_advisory_unlock'))return result('SELECT',[{released:true}]);
      if(text===entrySql){
        index=plans.findIndex(plan=>plan.table===params[0]);
        assert.ok(index>=0);
        const relationReplaced=index===0&&((fault==='replacement relation'&&!readOnly)||
          (fault==='baseline changed then relation replaced'&&connections===2));
        return result('SELECT',[{compatible:true,oid:String(relationReplaced?999:index+1)}]);
      }
      const plan=plans[index];
      if(text.startsWith('SELECT (c.relowner='))return result('SELECT',[{owner:true,guard:true}]);
      if(text===columnsSql)return result('SELECT',plan.columns.map(column=>({...column,hasValueRule:false})));
      if(text===keySql)return result('SELECT',[primaryKey]);
      if(text.startsWith('SELECT i.indisprimary'))return result('SELECT',[primaryKey,...plan.indexColumns.map(name=>
        ({primary:false,unique:false,valid:true,columns:[name]}))]);
      if(text.startsWith('SELECT c.oid::text'))return result('SELECT',[{relkind:'r',schema:params[0]}]);
      if(command==='DECLARE'){
        fetches=0;
        if(text.startsWith('DECLARE i_reporter_sync2 '))index=plans.findIndex(item=>text.includes('FROM ONLY '+item.relation+' '));
      }
      if(text.startsWith('FETCH')&&text.endsWith('_protected')){
        const hash=deletes.length===3&&fault==='protected parity'?'2':'1';
        return result('FETCH',fetches++===0?[{hash:hash.repeat(64)}]:[]);
      }
      if(command==='FETCH'){
        const visible=committed&&fault==='persisted parity'&&index===1?[]:rows[index];
        return result('FETCH',fetches++===0?visible:[],plan.columns.map(column=>column.name));
      }
      if(command==='INSERT'){
        index=plans.findIndex(item=>text.startsWith('INSERT INTO '+item.relation+' '));
        assert.ok(index>=0);
        assert.equal(readOnly,false);
        assert.deepEqual(params,latest[index].row);
        rows[index].push(params);
        inserts.push(index);
        return result('INSERT',[],[],1);
      }
      if(command==='DELETE'){
        assert.equal(readOnly,false);
        assert.equal(text,`DELETE FROM ONLY ${plan.relation} WHERE "rep_top_id"=$1::integer RETURNING "rep_top_id"`);
        assert.deepEqual(params,[10]);
        assert.ok(rows[index].some(row=>row[0]==='20'));
        if(fault==='mismatch at delete'&&index===1)return result('DELETE');
        rows[index]=rows[index].filter(row=>row[0]!=='10');
        deletes.push(index);
        return result('DELETE',[{rep_top_id:10}]);
      }
      if(text.startsWith('SELECT pg_catalog.txid_current()'))return result('SELECT',[{id:'100'}]);
      if(command==='ROLLBACK'&&!readOnly&&fault==='baseline rollback unconfirmed')return result('UNKNOWN');
      if(command==='COMMIT'){
        if(fault==='commit rollback')return result('ROLLBACK');
        if(fault==='commit lost')throw Error('fixture lost connection');
        committed=true;
        persisted=rows;
      }
      return result(command);
    }};
    const writtenForms=new Map<string,number[]>();
    const report=await syncWebsiteStations({plans,checkpointPath,journalPath,identity:()=>identity,
      onPersistedForms:(station,ids)=>writtenForms.set(station,ids),
      verify:async()=>{if(fault==='lease lost')throw Error('lost');},
      load:()=>websiteConfig,readSource:async()=>{
        sourceReads++;
        if(fault==='baseline changed twice'||(fault.startsWith('baseline')&&sourceReads===1)){
          const time='2026-12-02 23:59:5'+sourceReads;
          persisted[0][0][plans[0].updated]=time;
          beforeSyncWrites[0][0][plans[0].updated]=time;
        }
        return source;
      },
      createWebsiteClient:()=>website as unknown as WebsiteSqlClient});
    assert.equal(report.error,error,`${fault} at ${report.stage}`);
    if(fault==='none')assert.deepEqual([...writtenForms.values()],[[2001],[2002],[2003]]);
    assert.equal(connections,fault.startsWith('baseline changed')?2:1,fault);
    assert.equal(sourceReads,['baseline changed once','baseline changed twice'].includes(fault)?2:1,fault);
    const sourceBlocked=fault==='incomplete source'||fault==='unverified source';
    const stoppedBeforePreflight=sourceBlocked||fault==='baseline changed then relation replaced';
    assert.equal(report.protectedTables,stoppedBeforePreflight?0:11,fault);
    assert.equal(report.factoryWrites,0,fault);
    assert.equal(existsSync(checkpointPath),error===null,fault);
    assert.equal(existsSync(journalPath),['commit rollback','commit lost','persisted parity'].includes(fault),fault);
    if(fault==='held old version'){
      assert.equal(report.status,'PARTIAL');
      assert.equal(report.succeededAt,null);
      assert.deepEqual(deletes,[0,2]);
      assert.deepEqual(inserts,[0,2]);
      assert.deepEqual(persisted,[[latest[0].row],initial[1],[latest[2].row]]);
      assert.ok(report.stations.every(row=>row.persistedParity));
      continue;
    }
    assert.deepEqual(persisted,committed?latest.map(doc=>[doc.row]):beforeSyncWrites,fault);
    if(error===null){
      assert.equal(report.status,'COMPLETE');
      assert.deepEqual(deletes,[0,1,2]);
      assert.equal(report.protectedParity,true);
      assert.ok(report.stations.every(station=>station.deleteIneligible===1&&station.removedReadback===1&&station.persistedParity));
    }
    if(sourceBlocked||fault==='lease lost'||fault==='replacement relation'||(fault.startsWith('baseline')&&error))
      assert.deepEqual(inserts,[]);
    if(fault==='mismatch at delete'){
      assert.deepEqual(deletes,[0]);
      assert.equal(report.rollback,'CONFIRMED');
    }
  }
});

for(const plan of plans)test(plan.station+' deletion, restoration, corrections and isolated uncertainty',()=>{
  const old=version(plan,1,1,'2026-12-03 01:00:00');
  const newer=version(plan,1,1,'2026-12-03 02:00:00');
  const stored=new Map([[1,old.row]]);
  const deleted={...newer,deleted:'1',editStatus:'1'};
  const removal=compareLineage(plan,[deleted],stored);
  assert.deepEqual(removal.changes.removed,[1]);
  assert.deepEqual(removal.summary.removedReasons,{SOURCE_DELETED:1});
  assert.deepEqual(compareLineage(plan,[deleted],removal.changes.expected).changes.removed,[]);
  assert.deepEqual(compareLineage(plan,[newer],removal.changes.expected).changes.inserted,[newer.row]);
  newer.row[plan.model]='another model';
  newer.row[plan.serial]='corrected serial';
  assert.deepEqual(compareLineage(plan,[newer],stored).changes.updated,[newer.row]);
  const child=version(plan,2,1,'2026-12-03 03:00:00');
  const safe=version(plan,3,3,'2026-12-03 03:00:00');
  assert.deepEqual(compareLineage(plan,[newer,child],new Map([[1,newer.row]])).changes.inserted,[child.row]);
  assert.equal(compareLineage(plan,[old,{...child,deleted:'1'}],stored).changes.expected.size,0);
  assert.equal(compareLineage(plan,[child],new Map()).summary.held,1);
  const entries=[...selectWebsiteLineage(plan,[old,{...child,deleted:'9'}]),...selectWebsiteLineage(plan,[safe])];
  const partial=compareStation(plan,new Map(entries.map(entry=>[entry.id,entry])),stored,stationReport(plan));
  assert.deepEqual(partial.inserted,[safe.row]);
  assert.deepEqual(partial.expected,new Map([...stored,[3,safe.row]]));
  assert.deepEqual(compareStation(plan,new Map(),stored,stationReport(plan)).removed,[]);
  assert.deepEqual(compareStation(plan,new Map(),stored,stationReport(plan),new Set([1])).removed,[]);
  for(const [name,value] of Object.entries({deleted:'0',edit_refer_status:'1',def_top_id:'100'}))
    old.row[plan.columns.findIndex(column=>column.name===name)]=value;
  assert.deepEqual(compareStation(plan,new Map(),stored,stationReport(plan),new Set([1])).removed,[1]);
});

test('recovery never exposes the previous generation after an interrupted commit',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'website-recovery-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const config={target:'website' as const,database:'fixture_website',host:'127.0.0.1',port:2,login:'fixture',password:'unused'};
  const path=join(dir,'journal'),checkpoint=join(dir,'checkpoint');
  const journal=openSyncCommitJournal(config,path);
  writeFileSync(checkpoint,'old');
  for(const status of ['aborted','committed']){
    journal.record('123','a'.repeat(36));
    await assert.rejects(journal.reconcile(async()=>({rows:[]}),checkpoint),/PRIOR_COMMIT_UNRESOLVED/);
    assert.ok(existsSync(path));
    assert.equal(await journal.reconcile(async()=>({rows:[{status}]}),checkpoint),status);
    assert.equal(existsSync(checkpoint),status==='aborted');
    assert.ok(!existsSync(path));
  }
});
