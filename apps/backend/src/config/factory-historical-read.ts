import {createHash} from 'node:crypto';
import {performance} from 'node:perf_hooks';
import type {DatabaseConfig} from '../../../../config/database-config.mjs';
import {buildStationSchemaPlan} from './station-schema.js';
import {createReadOnlyClient,probeSql,verifyProbe} from './database-probe.js';
import {compareHistoricalColumns,historicalColumnsSql,historicalKeysSql,historicalRelationsSql,isHistoricalFamilyName,
  summarizeHistoricalError} from './factory-historical-inventory.js';
import {factoryLatestTargets,factoryReadBudgetMs,losslessTextTypes,factorySyncWorkBudgetMs,type LosslessRow} from './factory-latest-read.js';
import {type verifyHistoricalInventory} from './historical-backfill-readiness.js';
import {selectPostgresTransport} from './postgres-connection.js';
import {assembleFormMetadata, databaseOidSql, scopeIdentity} from './factory-form-metadata.js';
import type {Snapshot} from '../modules/form-monitor/metadata.js';

type Inventory=ReturnType<typeof verifyHistoricalInventory>;
type Form=Inventory['forms'][number];
type Station=Inventory['forms'][number]['station'];
type Plan=ReturnType<typeof buildStationSchemaPlan>;
type Target=Plan[number];
type Session=ReturnType<typeof createReadOnlyClient>;
type Cleanup='NOT_STARTED'|'UNCONFIRMED'|'CONFIRMED';
const q=(name:string)=>'"'+name.replaceAll('"','""')+'"';
const batchSize=100;
const retainedMemoryBudget=64*1024*1024;
const legacyForms=new Set([896,897,1464,1505,1463]);
const legacyArmAbsent=new Set(['cluster_1_171_t','cluster_1_172_t','cluster_1_173_t']);
const legacyCheckedDate=new Set([1464,1505,1463]);
const fieldPattern=/^cluster_(\d+)_(\d+)_([tnd])$/;

class BackfillError extends Error {}
function requireRead(value:unknown,code:string):asserts value{
  if(!value)throw new BackfillError(code);
}

export function canonicalLegacyValue(kind:string,input:string|null){
  if(input===null||input==='')return null;
  if(kind==='t')return input;
  if(input.trim()==='')return null;
  if(kind==='n'){
    const match=/^([+-]?)(\d{0,18})(?:\.(\d{0,18}))?$/.exec(input.trim());
    requireRead(match&&(match[2]||match[3]),'LEGACY_NUMERIC_FORMAT');
    const whole=match[2].replace(/^0+(?=\d)/,'')||'0';
    const fraction=(match[3]??'').replace(/0+$/,'');
    requireRead(whole.length<=9&&fraction.length<=10,'LEGACY_NUMERIC_PRECISION');
    return (match[1]==='-'&&(whole!=='0'||fraction)?'-':'')+whole+'.'+fraction.padEnd(10,'0');
  }
  const date=/^(\d{4})([-/])(\d{2})\2(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,6}))?)?)?$/.exec(input.trim());
  requireRead(kind==='d'&&date,'LEGACY_TIMESTAMP_FORMAT');
  const year=Number(date[1]),month=Number(date[3]),day=Number(date[4]);
  const leap=year%4===0&&(year%100!==0||year%400===0);
  const days=[31,leap?29:28,31,30,31,30,31,31,30,31,30,31];
  const hour=date[5]??'00',minute=date[6]??'00',second=date[7]??'00';
  requireRead(year>0&&month>=1&&month<=12&&day>=1&&day<=days[month-1]&&Number(hour)<24&&Number(minute)<60&&Number(second)<60,
    'LEGACY_TIMESTAMP_RANGE');
  const fraction=date[8]?.replace(/0+$/,'');
  return `${date[1]}-${date[3]}-${date[4]} ${hour}:${minute}:${second}${fraction?'.'+fraction:''}`;
}

type Document={station:Station;id:number;form:number;original:number;registered:string|null;updated:string|null;
  header:LosslessRow;row?:LosslessRow;ownProjection:boolean};

export function historicalTimestampKey(updated:string|null){
  if(!updated||!/^\d{4,6}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d{1,6})?$/.test(updated))return null;
  const [whole,fraction='']=updated.split('.');
  return whole.padStart(21,'0')+'.'+fraction.padEnd(6,'0');
}

export function selectHistoricalWinner(versions:ReadonlyArray<Pick<Document,'id'|'original'|'registered'|'updated'>>){
  requireRead(versions.length>0,'HISTORICAL_LINEAGE_EMPTY');
  if(versions.length===1)return versions[0].id;
  const first=versions[0];
  requireRead(first.registered&&versions.filter(version=>version.id===first.original).length===1&&
    versions.every(version=>version.original===first.original&&version.registered===first.registered),'HISTORICAL_IDENTITY_CONFLICT');
  let latest:string|null=null,winner=0,ties=0;
  for(const version of versions){
    const ordering=historicalTimestampKey(version.updated);
    requireRead(ordering,'HISTORICAL_TIMESTAMP_CONFLICT');
    if(latest===null||ordering>latest){latest=ordering;winner=version.id;ties=1;}
    else if(ordering===latest)ties++;
  }
  requireRead(ties===1,'HISTORICAL_TIMESTAMP_CONFLICT');
  return winner;
}

function integer(value:string|null){
  requireRead(value!==null&&/^-?\d+$/.test(value),'HISTORICAL_KEY_INVALID');
  const parsed=Number(value);
  requireRead(Number.isInteger(parsed)&&parsed>=-2147483648&&parsed<=2147483647,'HISTORICAL_KEY_INVALID');
  return parsed;
}

function modelLabel(station:Station,value:string|null){
  if(!value?.trim())return 'EMPTY';
  const capacity=/[0-9]{1,3}T/i.exec(value)?.[0].toUpperCase();
  const center=/B[0-9]{3}/i.exec(value)?.[0].toUpperCase();
  return capacity?(station==='CENTER'&&center?capacity+' '+center:capacity):'UNCLASSIFIED';
}

function stationFields(target:Target){
  return target.columns.flatMap((column,index)=>{
    const match=fieldPattern.exec(column.name);
    return match?[{name:column.name,index,sheet:Number(match[1]),cluster:Number(match[2]),kind:match[3]}]:[];
  });
}

async function rowsThroughCursor(session:Session,checkBudget:()=>void,select:string,consume:(rows:LosslessRow[])=>void){
  const cursor='i_reporter_history';
  checkBudget();
  requireRead((await session.query('DECLARE '+cursor+' NO SCROLL CURSOR FOR '+select)).command==='DECLARE','HISTORICAL_CURSOR_NOT_OPEN');
  for(;;){
    checkBudget();
    const result=await session.query<LosslessRow>({text:`FETCH FORWARD ${batchSize} FROM ${cursor}`,rowMode:'array',types:losslessTextTypes});
    requireRead(result.command==='FETCH','HISTORICAL_CURSOR_READ_FAILED');
    if(!result.rows.length)break;
    consume(result.rows);
  }
  checkBudget();
  requireRead((await session.query('CLOSE '+cursor)).command==='CLOSE','HISTORICAL_CURSOR_NOT_CLOSED');
}

function formProgress(form:Inventory['forms'][number]){
  return {station:form.station,formId:form.formId,revision:form.revision,relation:form.relation,
    mode:form.catalog?'PHYSICAL':'LOGICAL',physicalRows:0,logicalRows:0,sourceRowsRead:0,mirroredCopies:0,winningDocs:0,olderVersions:0,
    declaredColumns:form.catalog?form.columns.length:null,endOfStream:false,
    typedNullColumns:form.catalog?form.comparison.absent.map(column=>column.name):[],
    sourceOnlyColumns:form.catalog?form.comparison.sourceOnly.map(column=>column.name):[],
    sourceOnlyLogicalFields:[] as {sheet:number;cluster:number;type:string}[],
    models:{} as Record<string,number>};
}

export type PublishedKey={station:Station;id:number;root:number;form:number;registered:string|null;updated:string|null};

// Called only after full logical/header/physical/mirror parity. A missing revision can be
// superseded only by a proven newer winner, never by falling back to a surviving older one.
export async function provePublishedAbsence(missing:PublishedKey[],
  documents:Map<number,Pick<Document,'id'|'original'|'form'|'registered'|'updated'>>,
  query:(sql:string,values:unknown[])=>Promise<{rows:Record<string,unknown>[]}>) {
  const families=new Map<number,Array<Pick<Document,'id'|'original'|'form'|'registered'|'updated'>>>();
  for(const doc of documents.values()){
    const family=families.get(doc.original)??[];
    family.push(doc);
    families.set(doc.original,family);
  }
  const absent=new Set<number>();
  for(let offset=0;offset<missing.length;offset+=batchSize){
    const batch=missing.slice(offset,offset+batchSize);
    const {rows}=await query(`SELECT k.id,
      (SELECT count(*)::integer FROM public.rep_top h WHERE h.rep_top_id=k.root OR h.rep_top_org=k.root) AS members
      FROM unnest($1::integer[], $2::integer[]) AS k(id,root)
      WHERE NOT EXISTS (SELECT FROM public.rep_top h WHERE h.rep_top_id=k.id OR h.rep_top_org=k.id)
      AND NOT EXISTS (SELECT FROM public.rep_sheet s WHERE s.rep_top_id=k.id)
      AND (EXISTS (SELECT FROM public.rep_top h WHERE h.rep_top_id=k.root)
        OR NOT EXISTS (SELECT FROM public.rep_sheet s WHERE s.rep_top_id=k.root))`,
      [batch.map(key=>key.id),batch.map(key=>key.root)]);
    for(const row of rows){
      const key=batch.find(key=>key.id===row.id);
      requireRead(key,'HISTORICAL_ABSENCE_KEY_MISMATCH');
      const family=families.get(key.root)??[];
      if(row.members!==family.length||documents.has(key.id))continue;
      if(family.length){
        if(family.some(doc=>doc.form!==key.form||doc.registered!==key.registered))continue;
        let winner:number;
        try{winner=selectHistoricalWinner(family);}catch{continue;}
        const time=historicalTimestampKey(documents.get(winner)?.updated??null);
        const before=historicalTimestampKey(key.updated);
        if(!time||!before||time<=before||winner===key.root)continue;
      }
      absent.add(key.id);
    }
  }
  return absent;
}

export async function readHistoricalDocuments(config:DatabaseConfig,plan:Plan,inventory:Inventory,discover=false,observe=false,baseline?:PublishedKey[]){
  const start=performance.now();
  const documents=new Map<number,Document>();
  const winners=new Map<Station,LosslessRow[]>();
  const older=new Map<Station,Map<number,LosslessRow>>();
  const report={status:'BLOCKED',error:undefined as string|undefined,failedStep:'connect',identityVerified:false,
    snapshot:undefined as {startedAt:string;sha256:string;isolation:string}|undefined,
    rollback:'NOT_STARTED' as Cleanup,close:'NOT_STARTED' as Cleanup,elapsedMs:0,limits:{batchSize},
    coverage:[] as ReturnType<typeof formProgress>[],logicalCellsRead:0,workingBytesEstimated:0,
    scopeChanges:[] as {station:Station;formId:number;revision:number;change:string}[],
    scopeIssue:null as {relation:string;columns?:string[];missing?:string[];wrongType?:string[]}|null, metadata:null as Snapshot|null,
    verifiedDefinitions:new Set<number>(),absent:new Set<number>(),
    stations:[] as {station:Station;rowsExpected:string;rowsRead:string;columnsRead:number;endOfStream:boolean}[],
    winners,older};
  let client:Session|undefined;
  let began=false,retainedBytes=0;
  const workBudgetMs=discover?factorySyncWorkBudgetMs:factoryReadBudgetMs;
  const budget=()=>requireRead(performance.now()-start<workBudgetMs,'WORK_BUDGET');
  const addRow=(row:LosslessRow)=>{
    retainedBytes+=64+row.reduce((size,value)=>size+16+2*(value?.length??0),0);
    requireRead(retainedBytes<=retainedMemoryBudget,'HISTORICAL_MEMORY_BUDGET');
    return row;
  };
  try{
    requireRead(config.target==='factory','TARGET_MISMATCH');
    const transport=selectPostgresTransport('factory',config.host);
    const session=client=createReadOnlyClient(config,transport);
    const query=(sql:string,values?:unknown[])=>{budget();return session.query(sql,values);};
    await session.connect();
    began=true;
    requireRead((await query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')).command==='BEGIN','BEGIN_FAILED');
    const probe=await query(probeSql);
    const identity=verifyProbe(probe,config,transport);
    requireRead(identity==='OK',identity);
    report.identityVerified=true;
    await query('SET LOCAL search_path = pg_catalog');
    await query('SET LOCAL row_security = off');
    await query("SET LOCAL DateStyle TO 'ISO, YMD'");
    const {rows:[snapshot]}=await query(`SELECT transaction_timestamp()::text AS "startedAt",txid_current_snapshot()::text AS snapshot,
      current_setting('transaction_isolation') AS isolation${observe?', '+databaseOidSql:''}`);
    requireRead(snapshot?.startedAt&&snapshot.snapshot&&snapshot.isolation==='repeatable read','SNAPSHOT_UNCONFIRMED');
    report.snapshot={startedAt:snapshot.startedAt,sha256:createHash('sha256').update(snapshot.snapshot).digest('hex'),isolation:snapshot.isolation};

    report.failedStep='source-scope';
    const roots=factoryLatestTargets.map(target=>target.root);
    const ids=inventory.forms.map(form=>form.formId);
    const {rows:liveForms}=await query(`SELECT def_top_id AS id,def_top_org AS original,rev_no AS revision,${discover?'def_top_name':'NULL::text'} AS name,public_status::text AS publication,
      deleted::text FROM public.def_top WHERE def_top_id=ANY($1::integer[]) OR def_top_org=ANY($2::integer[])`,[ids,roots]);
    const drifted=inventory.forms.find(form=>{
      const actual=liveForms.find(row=>row.id===form.formId);
      const root=factoryLatestTargets.find(target=>target.station===form.station)?.root;
      return !actual||!(actual.id===root||actual.original===root)||actual.revision!==form.revision||
        actual.publication!==form.publication||actual.deleted!==form.deleted;
    });
    if(drifted)report.scopeIssue={relation:drifted.relation};
    requireRead((discover||liveForms.length===ids.length)&&!drifted,'HISTORICAL_FORM_SCOPE_DRIFT');
    const scopedForms=[...inventory.forms];
    const verifyDefinitions=new Set<number>();
    for(const form of liveForms.filter(row=>!ids.includes(row.id))){
      const family=factoryLatestTargets.find(target=>target.root===form.original);
      report.failedStep=`public.report_${Number.isInteger(form.id)?form.id:'unknown'}:form-discovery`;
      requireRead(discover&&family&&Number.isInteger(form.id)&&form.id>0&&Number.isInteger(form.revision)&&form.revision>0&&
        form.publication==='2'&&form.deleted==='0'&&isHistoricalFamilyName(family.station,form.name)&&
        !scopedForms.some(known=>known.formId===form.id||known.station===family.station&&known.revision===form.revision),
      'HISTORICAL_NEW_FORM_SCOPE_UNCONFIRMED');
      const comparison=compareHistoricalColumns([],plan.find(target=>target.station===family.station)!.columns);
      scopedForms.push({station:family.station,formId:form.id,revision:form.revision,publication:form.publication,deleted:form.deleted,
        baseline:false,relation:`public.report_${form.id}`,catalog:null,columns:[],keys:[],comparison});
      report.scopeChanges.push({station:family.station,formId:form.id,revision:form.revision,change:'NEW_APPROVED_FORM'});
    }
    const relations=scopedForms.map(form=>'report_'+form.formId);
    const {rows:liveRelations}=await query(historicalRelationsSql,[relations]);
    const {rows:liveColumns}=await query(historicalColumnsSql,[relations]);
    const {rows:liveKeys}=await query(historicalKeysSql,[relations]);
    if(observe){
      // Keep monitor-only metadata failures from poisoning the data reader transaction.
      await query('SAVEPOINT form_monitor_snapshot');
      try{
        await query("SET LOCAL statement_timeout = '2500ms'");
        await query("SET LOCAL work_mem = '4MB'");
        report.metadata=await assembleFormMetadata(query,inventory,scopeIdentity(config,probe.rows[0].address,snapshot.databaseOid),new Date(snapshot.startedAt).toISOString(),
          liveForms,liveRelations,liveColumns,liveKeys);
      }catch{
        report.metadata=null;
      }finally{
        await session.query('ROLLBACK TO SAVEPOINT form_monitor_snapshot');
      }
      await query('RELEASE SAVEPOINT form_monitor_snapshot');
    }
    for(const [index,form] of scopedForms.entries()){
      const name='report_'+form.formId;
      report.failedStep=`${form.relation}:catalog`;
      const actual=liveRelations.find(row=>row.table===name);
      if(!actual){requireRead(!form.catalog,'HISTORICAL_RELATION_SCOPE_DRIFT');continue;}
      requireRead((discover||form.catalog)&&actual.kind==='r'&&actual.persistence==='p'&&!actual.inherited,'HISTORICAL_RELATION_SCOPE_DRIFT');
      const columns=liveColumns.filter(row=>row.table===name);
      const sameLayout=columns.length===form.columns.length&&form.columns.every((column,i)=>column.name===columns[i].name&&
        column.type===columns[i].type&&column.position===columns[i].position&&column.nullable===columns[i].nullable);
      const target=plan.find(target=>target.station===form.station)!;
      const comparison=compareHistoricalColumns(columns as Form['columns'],target.columns);
      const headerAbsent=comparison.absent.filter(column=>!fieldPattern.test(column.name));
      if(comparison.incompatible.length||headerAbsent.length){
        report.scopeIssue={relation:form.relation,columns:[...comparison.incompatible,...headerAbsent].map(column=>column.name),
          missing:headerAbsent.map(column=>column.name),wrongType:comparison.incompatible.map(column=>column.name)};
        throw new BackfillError('HISTORICAL_SCHEMA_DRIFT');
      }
      const keys=liveKeys.filter(key=>key.table===name) as Form['keys'];
      requireRead(keys.some(key=>key.primary&&key.unique&&key.valid&&!key.partial&&!key.expression&&
        key.columns?.length===1&&key.columns[0]==='rep_top_id'),'HISTORICAL_KEY_UNCONFIRMED');
      if(!form.catalog||!sameLayout){
        requireRead(discover,'HISTORICAL_SCHEMA_DRIFT');
        scopedForms[index]={...form,catalog:actual as Form['catalog'],columns:columns as Form['columns'],keys,comparison};
        verifyDefinitions.add(form.formId);
        report.scopeChanges.push({station:form.station,formId:form.formId,revision:form.revision,
          change:form.catalog?'PHYSICAL_LAYOUT_CHANGE':'NEW_PHYSICAL_TABLE'});
      }
    }

    report.coverage=scopedForms.map(formProgress);
    const byForm=new Map(report.coverage.map(form=>[form.formId,form]));

    for(const target of plan){
      const forms=scopedForms.filter(form=>form.station===target.station);
      const headers=target.columns.filter(column=>!fieldPattern.test(column.name));
      const headerProjection=headers.map(column=>q(column.name)).join(', ');
      const headerIndex=(name:string)=>headers.findIndex(column=>column.name===name);
      const recordIndex=(name:string)=>target.columns.findIndex(column=>column.name===name);
      const fields=stationFields(target);
      const records=new Map<number,Document>();
      const lineages=new Map<number,Document[]>();
      const countByForm=new Map<number,number>();
      report.failedStep=target.station+':logical-headers';
      const scoped=forms.map(form=>form.formId);
      const {rows:logicalCounts}=await query(`SELECT def_top_id,count(*)::integer AS count FROM public.rep_top
        WHERE def_top_id=ANY($1::integer[]) GROUP BY def_top_id`,[scoped]);
      for(const row of logicalCounts)countByForm.set(row.def_top_id,row.count);
      await rowsThroughCursor(session,budget,`SELECT ${headerProjection} FROM public.rep_top
        WHERE def_top_id IN (${scoped.join(',')}) ORDER BY rep_top_id`,rows=>{
        for(const row of rows){
          requireRead(row.length===headers.length,'HISTORICAL_HEADER_PROJECTION_MISMATCH');
          const id=integer(row[headerIndex('rep_top_id')]);
          const form=integer(row[headerIndex('def_top_id')]);
          const rootValue=row[headerIndex('rep_top_org')];
          const original=rootValue===null||rootValue==='0'?id:integer(rootValue);
          requireRead(!documents.has(id)&&byForm.get(form)?.station===target.station,'HISTORICAL_DOCUMENT_KEY_COLLISION');
          const doc={station:target.station,id,form,original,registered:row[headerIndex('sys_regist_time')],
            updated:row[headerIndex('sys_update_time')],header:addRow(row),ownProjection:false};
          records.set(id,doc);
          documents.set(id,doc);
          const versions=lineages.get(original)??[];
          versions.push(doc);
          lineages.set(original,versions);
          byForm.get(form)!.logicalRows++;
        }
      });
      requireRead(forms.every(form=>byForm.get(form.formId)!.logicalRows===(countByForm.get(form.formId)??0)),
        'HISTORICAL_LOGICAL_COUNT_MISMATCH');

      if(discover){
        for(const form of forms){
          const prior=inventory.forms.find(known=>known.formId===form.formId);
          if(prior&&Number(prior.logical?.rows??0)===0&&byForm.get(form.formId)!.logicalRows>0)
            report.scopeChanges.push({station:form.station,formId:form.formId,revision:form.revision,change:'PREVIOUSLY_EMPTY_WITH_DATA'});
        }
      }

      const latestForm=factoryLatestTargets.find(item=>item.station===target.station)!.form;
      const checkDefinitions=async (form:Form)=>{
        report.failedStep=`${form.relation}:definition`;
        const observed=report.metadata?.forms.filter(value=>value.id===form.formId||value.id===latestForm);
        const definitions=observed?.every(value=>value.definitions!==null)
          ? observed.flatMap(value=>value.definitions!.map(definition=>({...definition,form:value.id})))
          : (await query(`SELECT s.def_top_id AS form,s.def_sheet_no AS sheet,s.def_sheet_id AS definition,c.cluster_id AS cluster,
          c.cluster_type AS type,c.cluster_name AS label,c.cell_addr AS address FROM public.def_sheet s
          JOIN public.def_cluster c USING(def_sheet_id) WHERE s.def_top_id=ANY($1::integer[])`,[[form.formId,latestForm]])).rows;
        requireRead(definitions.some(row=>row.form===form.formId),'HISTORICAL_FIELD_DEFINITION_UNAVAILABLE');
        if(discover&&!form.catalog){
          const latestFields=new Set(definitions.filter(row=>row.form===latestForm).map(row=>`${row.sheet}:${row.cluster}`));
          byForm.get(form.formId)!.sourceOnlyLogicalFields=definitions.filter(row=>row.form===form.formId&&
            !latestFields.has(`${row.sheet}:${row.cluster}`)).map(row=>({sheet:row.sheet,cluster:row.cluster,type:row.type}));
        }
        const fieldDefinitions=new Map<string,{type:string;sheet:number}>();
        const sourceFields=new Set(form.columns.map(column=>column.name));
        for(const field of fields){
          report.failedStep=`${form.relation}:definition:${field.name}`;
          const matches=definitions.filter(row=>row.sheet===field.sheet&&row.cluster===field.cluster);
          const current=matches.filter(row=>row.form===latestForm);
          const legacy=matches.filter(row=>row.form===form.formId);
          requireRead(current.length===1,'HISTORICAL_LATEST_DEFINITION_AMBIGUOUS');
          const absent=discover||target.station==='ARM'&&legacyArmAbsent.has(field.name);
          if(!legacy.length&&absent&&!sourceFields.has(field.name))continue;
          requireRead(legacy.length===1&&legacy[0].address===current[0].address&&legacy[0].label===current[0].label,
            'HISTORICAL_FIELD_MEANING_DRIFT');
          if(form.catalog&&!sourceFields.has(field.name)){
          report.scopeIssue={relation:form.relation,columns:[field.name],missing:[field.name]};
          throw new BackfillError('HISTORICAL_DEFINED_FIELD_WITHOUT_COLUMN');
        }
          const checkedDate=(discover||legacyCheckedDate.has(form.formId))&&field.name==='cluster_1_15_d'&&
            legacy[0].label==='Date_Checked by'&&legacy[0].type==='RegistrationDate'&&current[0].type==='Date';
          requireRead(legacy[0].type===current[0].type||checkedDate,'HISTORICAL_FIELD_TYPE_DRIFT');
          fieldDefinitions.set(field.name,{type:legacy[0].type,sheet:legacy[0].definition});
        }
        report.verifiedDefinitions.add(form.formId);
        return fieldDefinitions;
      };

      for(const form of forms.filter(form=>form.catalog)){
        const progress=byForm.get(form.formId)!;
        if(baseline||verifyDefinitions.has(form.formId))await checkDefinitions(form);
        report.failedStep=form.relation+':physical';
        const sourceNames=new Set(form.columns.map(column=>column.name));
        const select=target.columns.map(column=>sourceNames.has(column.name)?q(column.name):'NULL::'+column.type+' AS '+q(column.name));
        const {rows:[expected]}=await query('SELECT count(*)::integer AS count FROM ONLY '+form.relation);
        await rowsThroughCursor(session,budget,`SELECT ${select} FROM ONLY ${form.relation} ORDER BY rep_top_id`,rows=>{
          for(const row of rows){
            requireRead(row.length===target.count,'HISTORICAL_PHYSICAL_PROJECTION_MISMATCH');
            const id=integer(row[recordIndex('rep_top_id')]);
            const doc=records.get(id);
            requireRead(doc&&headers.every((header,i)=>row[recordIndex(header.name)]===doc.header[i]),'HISTORICAL_HEADER_PARITY_MISMATCH');
            if(doc.row)requireRead(row.every((value,i)=>value===doc.row?.[i]),'HISTORICAL_MIRRORED_COPY_CONFLICT');
            else doc.row=addRow(row);
            if(doc.form===form.formId){
              requireRead(!doc.ownProjection,'HISTORICAL_PHYSICAL_KEY_COLLISION');
              doc.ownProjection=true;
            }else{
              requireRead(discover||form.formId===1597&&[1507,1529,1559,1594].includes(doc.form),'HISTORICAL_UNREVIEWED_MIRROR');
              progress.mirroredCopies++;
            }
            progress.physicalRows++;
            progress.sourceRowsRead++;
          }
        });
        requireRead(progress.physicalRows===expected.count,'HISTORICAL_PHYSICAL_COUNT_MISMATCH');
        progress.endOfStream=true;
      }

      for(const form of forms.filter(form=>!form.catalog)){
        const progress=byForm.get(form.formId)!;
        const versionRows=[...records.values()].filter(doc=>doc.form===form.formId);
        report.failedStep=form.relation+':logical-payload';
        if(!versionRows.length){progress.endOfStream=true;continue;}
        requireRead(discover||legacyForms.has(form.formId),'HISTORICAL_LOGICAL_PROJECTION_UNREVIEWED');
        const fieldDefinitions=await checkDefinitions(form);
        progress.typedNullColumns=fields.filter(field=>!fieldDefinitions.has(field.name)).map(field=>field.name);
        report.failedStep=form.relation+':logical-payload';
        for(let offset=0;offset<versionRows.length;offset+=batchSize){
          const batch=versionRows.slice(offset,offset+batchSize);
          const {rows:cells}=await query(`SELECT d.id,s.rep_sheet_no AS sheet,s.def_sheet_id AS definition,
            c.cluster_id AS cluster,c.cluster_type AS type,c.input_value AS value
            FROM unnest($1::integer[]) d(id) JOIN LATERAL (SELECT rep_sheet_id,rep_sheet_no,def_sheet_id
              FROM public.rep_sheet WHERE rep_top_id=d.id OFFSET 0) s ON true
            LEFT JOIN LATERAL (SELECT cluster_id,cluster_type,input_value FROM public.rep_cluster WHERE rep_sheet_id=s.rep_sheet_id
              AND cluster_id=ANY($2::integer[]) OFFSET 0) c ON true ORDER BY d.id,s.rep_sheet_no,c.cluster_id`,
          [batch.map(doc=>doc.id),[...new Set(fields.map(field=>field.cluster))]]);
          report.logicalCellsRead+=cells.length;
          const cellsById=new Map<number,typeof cells>();
          for(const cell of cells){
            const documentCells=cellsById.get(cell.id)??[];
            documentCells.push(cell);
            cellsById.set(cell.id,documentCells);
          }
          for(const doc of batch){
            const saved=new Map<string,Record<string,unknown>>();
            const sheets=new Set<number>();
            const items=cellsById.get(doc.id)??[];
            for(const cell of items){
              sheets.add(cell.sheet);
              if(cell.cluster===null)continue;
              const key=cell.sheet+':'+cell.cluster;
              requireRead(!saved.has(key),'HISTORICAL_DUPLICATE_CELL');
              saved.set(key,cell);
            }
            requireRead(items.length>0&&sheets.size===Number(doc.header[headerIndex('rep_sheet_count')]),'HISTORICAL_SHEET_COUNT_MISMATCH');
            const row:LosslessRow=target.columns.map(({name})=>{
              const index=headerIndex(name);
              return index<0?null:doc.header[index];
            });
            for(const field of fields){
              const cell=saved.get(field.sheet+':'+field.cluster);
              const fieldDefinition=fieldDefinitions.get(field.name);
              if(!fieldDefinition){requireRead(!cell||!cell.value,'HISTORICAL_ABSENT_FIELD_HAS_VALUE');continue;}
              requireRead(cell&&cell.type===fieldDefinition.type&&cell.definition===fieldDefinition.sheet&&
                (cell.value===null||typeof cell.value==='string'),'HISTORICAL_CELL_UNCONFIRMED');
              row[field.index]=canonicalLegacyValue(field.kind,cell.value);
            }
            if(doc.row)requireRead(row.every((value,i)=>value===doc.row?.[i]),'HISTORICAL_MIRRORED_COPY_CONFLICT');
            else doc.row=addRow(row);
            doc.ownProjection=true;
            progress.sourceRowsRead++;
          }
        }
        requireRead(progress.sourceRowsRead===progress.logicalRows,'HISTORICAL_LOGICAL_PAYLOAD_COUNT_MISMATCH');
        progress.endOfStream=true;
      }

      report.failedStep=target.station+':winner-selection';
      const selected:LosslessRow[]=[];
      const prior=new Map<number,LosslessRow>();
      for(const versions of lineages.values()){
        let winner:number|null=null;
        try{winner=selectHistoricalWinner(versions);}
        catch(error){
          if(!baseline||!(error instanceof BackfillError))throw error;
          // Keep every payload for direct reconciliation. No arbitrary winner for ambiguous groups.
        }
        for(const doc of versions){
          requireRead(doc.ownProjection&&doc.row,'HISTORICAL_LOGICAL_VERSION_HAS_NO_PAYLOAD');
          const form=byForm.get(doc.form)!;
          const model=modelLabel(target.station,doc.row[recordIndex(target.station==='CENTER'?'cluster_1_0_t':'cluster_1_1_t')]);
          form.models[model]=(form.models[model]??0)+1;
          if(doc.id===winner){selected.push(doc.row);form.winningDocs++;}
          else{prior.set(doc.id,doc.row);form.olderVersions++;}
        }
      }
      selected.sort((a,b)=>integer(a[recordIndex('rep_top_id')])-integer(b[recordIndex('rep_top_id')]));
      winners.set(target.station,selected);
      older.set(target.station,prior);
      report.stations.push({station:target.station,rowsExpected:String(lineages.size),rowsRead:String(selected.length),
        columnsRead:target.count,endOfStream:true});
    }
    if(baseline){
      report.failedStep='published-key-coverage';
      requireRead(report.coverage.every(item=>item.endOfStream),'HISTORICAL_COVERAGE_INCOMPLETE');
      const roots=new Map<number,Station>();
      for(const doc of [...documents.values(),...baseline.map(key=>({...key,original:key.root}))]){
        for(const key of [doc.id,doc.original]){
          requireRead(!roots.has(key)||roots.get(key)===doc.station,'HISTORICAL_DOCUMENT_KEY_COLLISION');
          roots.set(key,doc.station);
        }
      }
      const missing=baseline.filter(key=>!documents.has(key.id)&&byForm.get(key.form)?.station===key.station&&
        key.id>0&&key.root>0&&historicalTimestampKey(key.registered)&&historicalTimestampKey(key.updated));
      report.absent=await provePublishedAbsence(missing,documents,query);
    }
    budget();
    report.status='COMPLETE';
    report.failedStep='complete';
  }catch(error){
    report.error=error instanceof BackfillError?error.message:summarizeHistoricalError(error);
  }finally{
    if(client){
      if(began){
        report.rollback='UNCONFIRMED';
        try{if((await client.query('ROLLBACK')).command==='ROLLBACK')report.rollback='CONFIRMED';}catch{/* Report unconfirmed. */}
      }
      report.close='UNCONFIRMED';
      try{await client.end();report.close='CONFIRMED';}catch{/* Report unconfirmed. */}
    }
  }
  if(report.rollback!=='CONFIRMED'||report.close!=='CONFIRMED'){
    report.status='BLOCKED';
    report.error??='FACTORY_CLEANUP_UNCONFIRMED';
  }
  report.elapsedMs=Math.round(performance.now()-start);
  report.workingBytesEstimated=retainedBytes;
  return report;
}
