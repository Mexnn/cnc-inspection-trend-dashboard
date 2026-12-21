import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDistributionRepository, distributionGroups, armDistributionGroups } from '../../src/modules/dashboard/distribution-repository.js';
import type { ReadDatabase } from '../../src/modules/dashboard/contracts.js';

test('CENTER group metadata comes only from mapped Measurement registry and has 7 separate components',()=>{
 assert.deepEqual(distributionGroups.map(g=>g.id),['c5','c6_1','c6_2','c7']);
 assert.deepEqual(distributionGroups.map(g=>g.components.map(p=>p.label)),[['X','Y'],['LH','RH'],['ความหนา'],['LH','RH']]);
 assert.equal(distributionGroups.flatMap(g=>g.components).length,7);
});
test('a single rolling SQL cohort query feeds ALL components with identical 30 report IDs',async()=>{
 const calls:{sql:string;args:unknown[]}[]=[];
 const ordered=Array.from({length:30},(_,i)=>({
  report_id:String(600+i),serial:'T26X'+String(100+i),registered_at_local:'2026-11-12T13:00:00.000000',inspected_on:'2026-11-10',
  ...Object.fromEntries(Array.from({length:7},(_,j)=>[
   ['a'+j,String(i+j*.1+2)],['lo'+j,'0'],['st'+j,'3'],['hi'+j,'20'],
  ]).flat()),
 }));
 const db:ReadDatabase={query:async<T extends object>(sql:string,args:unknown[])=>{
  calls.push({sql,args});return ordered as T[];
 }};
 const response=await createDistributionRepository(db).snapshot('center','20T_B165');
 assert.equal(calls.length,1);
 assert.deepEqual(calls[0].args,['20T_B165']);
 assert.doesNotMatch(calls[0].sql,/\$1::date|\$2::date/);
 assert.match(calls[0].sql,/SELECT DISTINCT ON \(BTRIM/);
 assert.match(calls[0].sql,/ORDER BY sys_regist_time DESC,rep_top_id DESC/);
 assert.match(calls[0].sql,/FROM ranked ORDER BY/);
 assert.match(calls[0].sql,/LIMIT 30/);
 assert.doesNotMatch(calls[0].sql,/INSERT|UPDATE|DELETE|TRUNCATE/i);
 const sourceIds=response.vehicles.map(v=>v.reportId);
 assert.equal(response.count,30);
 assert.equal(response.vehicles[0].inspectionDate,'2026-11-10');
 assert.match(calls[0].sql,/to_char\(src\."[^"]+",'YYYY-MM-DD'\) AS inspected_on/);
 for(const component of response.groups.flatMap(g=>g.components)){
  assert.deepEqual(component.samples.map(v=>v.reportId),sourceIds);
  assert.equal(new Set(component.samples.map(v=>v.reportId)).size,30);
 }
 assert.equal(response.groups[0].components.length,2);
 assert.notDeepEqual(response.groups[0].components[0].samples.map(x=>x.actual),
  response.groups[0].components[1].samples.map(x=>x.actual));
});
test('source incomplete day count stays truthful; no per-axis backfill',async()=>{
 const db:ReadDatabase={query:async<T extends object>()=>[
  {report_id:'11',serial:'T26011',registered_at_local:'2026-11-11T10:00:00.000000'}
 ] as T[]};
 const result=await createDistributionRepository(db).snapshot('center','MODEL');
 assert.equal(result.count,1);
 assert.ok(result.groups.every(g=>g.components.every(c=>c.samples.length===1)));
});


test('ARM groups map exactly 29 Measurement columns into 11 physical inspection groups',()=>{
 const repo=createDistributionRepository({query:async<T extends object>()=>[] as T[]});
 assert.deepEqual(armDistributionGroups.map(g=>g.id),Array.from({length:11},(_,i)=>'a'+(i+1)));
 assert.deepEqual(armDistributionGroups.map(g=>g.components.length),[4,4,4,4,4,1,1,1,2,2,2]);
 assert.deepEqual(repo.groups('center').map(g=>g.id),['c5','c6_1','c6_2','c7']);
 assert.deepEqual(repo.groups('arm').map(g=>g.id),armDistributionGroups.map(g=>g.id));
 assert.equal(new Set(armDistributionGroups.flatMap(g=>g.components.map(p=>p.id))).size,29);
});
test('ARM query uses its own read-only Source table and one 30-vehicle cohort for all 29 components',async()=>{
 const calls:{sql:string;args:unknown[]}[]=[];
 const rows=Array.from({length:30},(_,i)=>({
  report_id:String(2100+i),serial:'T26X'+String(300+i),registered_at_local:'2026-11-12T14:00:00.000000',
  ...Object.fromEntries(Array.from({length:29},(_,j)=>[
   ['a'+j,String(100+i*.01+j)],['lo'+j,'1'],['st'+j,'2'],['hi'+j,'3'],
  ]).flat()),
 }));
 const db:ReadDatabase={query:async<T extends object>(sql:string,args:unknown[])=>{
  calls.push({sql,args});return rows as T[];
 }};
 const snapshot=await createDistributionRepository(db).snapshot('arm','20T');
 assert.equal(snapshot.section,'arm');assert.equal(snapshot.count,30);assert.equal(calls.length,1);
 assert.match(calls[0].sql,/FROM public\.arm/);
 assert.match(calls[0].sql,/SELECT DISTINCT ON \(BTRIM/);
 assert.match(calls[0].sql,/LIMIT 30/);
 assert.doesNotMatch(calls[0].sql,/INSERT|UPDATE|DELETE|TRUNCATE/i);
 assert.deepEqual(calls[0].args,['20T']);
 const cohort=snapshot.vehicles.map(v=>v.reportId);
 assert.equal(new Set(cohort).size,30);
 const points=snapshot.groups.flatMap(g=>g.components);
 assert.equal(points.length,29);
 for(const item of points)assert.deepEqual(item.samples.map(s=>s.reportId),cohort);
 assert.equal(snapshot.groups[0].components.length,4);
});

test('latest Check Sheet for a Part No. defines each axis without bringing back superseded reports',async()=>{
 const calls:{sql:string;args:unknown[]}[]=[];
 const rows=[
  {report_id:'6',source_form:1729,spec0:'(9,11)',spec1:null,spec2:'(7,8)'},
  {report_id:'5',source_form:1729,spec0:'(9,11)',spec1:'(9,11)',spec2:'(7,8)'},
  {report_id:'4',source_form:1729,spec0:null,spec1:'(9,11)',spec2:'(7,8)'},
  {report_id:'3',source_form:1729,spec0:'(9,12)',spec1:'(9,11)',spec2:'(7,8)'},
  {report_id:'2',source_form:1729,spec0:'(9,11)',spec1:'(9,11)',spec2:'(7,8)'},
  {report_id:'1',source_form:1653,spec0:'(9,11)',spec1:'(9,11)',spec2:'(7,8)'},
 ].map(row=>({...row,serial:'TEST-'+row.report_id,registered_at_local:'2026-12-11T01:00:00.000000',
  lo0:'9.0000000000',hi0:'11.0000000000',lo2:'7',hi2:'8'}));
 const db:ReadDatabase={query:async<T extends object>(sql:string,args:unknown[])=>{
  calls.push({sql,args});return rows as T[];
 }};
 const snapshot=await createDistributionRepository(db).snapshot('boom','20T','Test-Part');
 assert.equal(calls.length,1);
 assert.deepEqual(calls[0].args,['20T','Test-Part']);
 assert.match(calls[0].sql,/UPPER\(BTRIM\("cluster_1_4_t"\)\)=UPPER\(\$2::text\)[\s\S]*LIMIT 30/);
 assert.match(calls[0].sql,/selected\.sys_regist_time DESC,selected\.rep_top_id DESC/);
 const [changed,missing,formChanged]=snapshot.groups.flatMap(group=>group.components);
 assert.deepEqual(changed.reference,{reportId:'6',min:'9.0000000000',max:'11.0000000000',excludedOlder:3});
 assert.deepEqual(changed.samples.map(sample=>sample.reportId),['6','5','4']);
 assert.deepEqual(missing.reference,{reportId:'6',min:null,max:null,excludedOlder:0});
 assert.deepEqual(missing.samples,[]);
 assert.deepEqual(formChanged.samples.map(sample=>sample.reportId),['6','5','4','3','2']);
 assert.equal(formChanged.reference?.excludedOlder,1);
});

test('Part No. choices collapse case variants in the database for every station',async()=>{
 const calls:{sql:string;args:unknown[]}[]=[];
 const repo=createDistributionRepository({query:async<T extends object>(sql:string,args:unknown[])=>{
  calls.push({sql,args});return [{part:'TEST-PART'}] as unknown as T[];
 }});
 for(const section of ['center','arm','boom'] as const){
  assert.deepEqual(await repo.parts(section,'TEST-MODEL'),['TEST-PART']);
 }
 assert.deepEqual(calls.map(call=>call.args),Array.from({length:3},()=>['TEST-MODEL']));
 assert.match(calls[0].sql,/SELECT DISTINCT UPPER\(BTRIM\("cluster_1_3_t"\)\) AS part FROM public\.center/);
 assert.match(calls[1].sql,/SELECT DISTINCT UPPER\(BTRIM\("cluster_1_4_t"\)\) AS part FROM public\.arm/);
 assert.match(calls[2].sql,/SELECT DISTINCT UPPER\(BTRIM\("cluster_1_4_t"\)\) AS part FROM public\.boom/);
});

test('automatic trend selection picks the latest Check Sheet Part No. before choosing unique vehicles',async()=>{
 const calls:{sql:string;args:unknown[]}[]=[];
 const repo=createDistributionRepository({query:async<T extends object>(sql:string,args:unknown[])=>{
  calls.push({sql,args});
  return [{report_id:'6',serial:'TEST-6',registered_at_local:'2026-12-11T01:00:00.000000',
   source_form:1729,part:'LATEST-PART',spec0:'(9,11)',lo0:'9',hi0:'11'}] as unknown as T[];
 }});
 const snapshot=await repo.snapshot('boom','20T',undefined,true);
 assert.equal(calls.length,1);
 assert.deepEqual(calls[0].args,['20T']);
 assert.match(calls[0].sql,/UPPER\(BTRIM\("cluster_1_4_t"\)\)=\(SELECT UPPER\(BTRIM\("cluster_1_4_t"\)\)[\s\S]*ORDER BY sys_regist_time DESC,rep_top_id DESC LIMIT 1\)/);
 assert.match(calls[0].sql,/DISTINCT ON \(BTRIM\("cluster_1_2_t"\)\)/);
 assert.match(calls[0].sql,/COALESCE\(def_top_id=1729,false\)\s+AND COALESCE\(BTRIM\("cluster_1_1_t"\),''\)='13T'/);
 assert.doesNotMatch(calls[0].sql,/\$2/);
 assert.equal(snapshot.part,'LATEST-PART');
 assert.deepEqual(snapshot.groups[0].components[0].reference,{reportId:'6',min:'9',max:'11',excludedOlder:0});
});
