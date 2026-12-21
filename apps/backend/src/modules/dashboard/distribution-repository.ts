import { registry, type Point, type Section } from './point-registry.js';
import { boomMapping } from './boom-mapping.js';
import { distributionPeriodSql, rollingDistributionSelectionSql } from './repository.js';
import type { ReadDatabase } from './contracts.js';
import {measurementOutcomeSql,measurementUnitSql,nonFinite} from './measurement-bounds.js';
import {inspection,modelSql,partNumberSql,quote,serialSql} from './observation-sql.js';

type Measurement=Extract<Point,{kind:'measurement'}>;
export type DistributionSection=Section;
type GroupDefinition={id:string;label:string;components:Array<{id:string;label:string}>};

const measurements:Record<Section,Measurement[]> = {
  center:registry.center.points.filter((p):p is Measurement=>p.kind==='measurement'),
  arm:registry.arm.points.filter((p):p is Measurement=>p.kind==='measurement'),
  boom:registry.boom.points.filter((p):p is Measurement=>p.kind==='measurement'),
};
function component(section:Section,id:string,label:string){
  if(!measurements[section].some(p=>p.point_id===id))
    throw new Error('Unmapped distribution measurement: '+section+'/'+id);
  return {id,label};
}
function pointLabel(section:Section,id:string){
  const p=measurements[section].find(point=>point.point_id===id);
  if(!p)throw new Error('Missing mapped source inspection: '+section+'/'+id);
  return p.label.split(' — ')[0];
}
export const distributionGroups:GroupDefinition[]=[
 {id:'c5',label:pointLabel('center','c5_x'),components:[component('center','c5_x','X'),component('center','c5_y','Y')]},
 {id:'c6_1',label:pointLabel('center','c6_1_lh'),components:[component('center','c6_1_lh','LH'),component('center','c6_1_rh','RH')]},
 {id:'c6_2',label:pointLabel('center','c6_2_thickness'),components:[component('center','c6_2_thickness','ความหนา')]},
 {id:'c7',label:pointLabel('center','c7_lh'),components:[component('center','c7_lh','LH'),component('center','c7_rh','RH')]},
];
export const armDistributionGroups:GroupDefinition[]=[
 ...['Top boss','Idler boss','Center boss','Bracket A','Bracket B'].map((_,i)=>{
  const id='a'+(i+1),first=id+'_lh_x';
  return {id,label:pointLabel('arm',first),components:[
   component('arm',id+'_lh_x','LH · X'),component('arm',id+'_lh_y','LH · Y'),
   component('arm',id+'_rh_x','RH · X'),component('arm',id+'_rh_y','RH · Y'),
  ]};
 }),
 ...[6,7,8].map(i=>{const id='a'+i+'_width';return {id:'a'+i,label:pointLabel('arm',id),components:[component('arm',id,'ความกว้าง')]};}),
 ...[9,10,11].map(i=>{const id='a'+i;return {id,label:pointLabel('arm',id+'_gap_lh'),components:[
  component('arm',id+'_gap_lh','LH'),component('arm',id+'_gap_rh','RH'),
 ]};}),
];
const boomGroups = new Map<string,GroupDefinition>();
for(const point of boomMapping){
 if(point.kind==='choice')continue;
 const group=boomGroups.get(point.group)??{id:point.group,label:point.label,components:[]};
 group.components.push(component('boom',point.id,point.component));
 boomGroups.set(point.group,group);
}
const groupsBySection = {center:distributionGroups,arm:armDistributionGroups,boom:[...boomGroups.values()]};
for(const section of ['center','arm','boom'] as const){
 const selected=groupsBySection[section].flatMap(g=>g.components.map(p=>p.id));
 const all=measurements[section].map(p=>p.point_id);
 if(selected.length!==all.length||new Set(selected).size!==all.length||all.some(id=>!selected.includes(id)))
  throw new Error('Distribution group/registry mismatch: '+section);
}

export type DistributionSnapshot={
 section:Section;model:string;count:number;part?:string;
 vehicles:Array<{reportId:string;serial:string;registeredAt:string;inspectionDate:string|null}>;
 groups:Array<{id:string;label:string;components:Array<{id:string;label:string;
  reference?:{reportId:string;min:string|null;max:string|null;excludedOlder:number};
  samples:Array<{reportId:string;actual:string|null;min:string|null;std:string|null;max:string|null;unit:'mm'|null;outcome:-1|0|1|null}>;
 }>;}>;
};
function specificationSql(point:Measurement){
 const min=quote(point.min),max=quote(point.max);
 return `CASE WHEN NOT ${nonFinite(point.min)} AND NOT ${nonFinite(point.max)} AND ${min}<=${max}
   THEN ROW(trim_scale(${min}),trim_scale(${max}))::text END`;
}
export function createDistributionRepository(db:ReadDatabase){
 return {
  groups:(section:Section)=>groupsBySection[section],
  async models(section:Section){
   const r=registry[section];
   const rows=await db.query<{model:string}>(`SELECT DISTINCT BTRIM(${quote(r.model)}) AS model FROM ${r.table} WHERE isfinite(sys_regist_time) AND NULLIF(BTRIM(${quote(r.model)}),'') IS NOT NULL AND NULLIF(BTRIM(${quote(r.serial)}),'') IS NOT NULL ORDER BY model`,[]);
   return rows.map(row=>row.model);
  },
  async parts(section:Section,model:string){
   const station=registry[section],part=partNumberSql(station);
   const rows=await db.query<{part:string}>(`SELECT DISTINCT ${part} AS part FROM ${station.table}
    WHERE isfinite(sys_regist_time) AND ${modelSql(station)}=$1
      AND NULLIF(${serialSql(station)},'') IS NOT NULL AND NULLIF(${part},'') IS NOT NULL ORDER BY part`,[model]);
   return rows.map(row=>row.part);
  },
  async snapshot(section:Section,model:string,part?:string,latestPart=false,range?:{from:string;to:string}):Promise<DistributionSnapshot>{
   const points=measurements[section];
   const useCurrentSpec=!!range||part!==undefined||latestPart;
   const projections=points.flatMap((point,i)=>[
    `${quote(point.actual)}::text AS a${i}`,
    `${quote(point.min)}::text AS lo${i}`,
    `${quote(point.std)}::text AS st${i}`,
    `${quote(point.max)}::text AS hi${i}`,
    `${measurementOutcomeSql(point)} AS outcome${i}`,
    `${measurementUnitSql(point)} AS unit${i}`,
    ...(useCurrentSpec?[`${specificationSql(point)} AS spec${i}`]:[]),
   ]);
   const sql=(range?distributionPeriodSql(section,range.from===range.to):rollingDistributionSelectionSql(section,part!==undefined?'explicit':latestPart?'latest':'all'))+
    ` SELECT selected.rep_top_id::text AS report_id,serial,to_char(selected.sys_regist_time,'YYYY-MM-DD"T"HH24:MI:SS.US') AS registered_at_local,
      to_char(src.${inspection(registry[section])},'YYYY-MM-DD') AS inspected_on,
      ${useCurrentSpec?`src.def_top_id AS source_form,${partNumberSql(registry[section])} AS part,`:''}${projections.join(',')}
      FROM selected JOIN ${registry[section].table} src ON src.rep_top_id=selected.rep_top_id
      ORDER BY ${range?'selected.inspection_date DESC,selected.sys_regist_time DESC NULLS LAST,selected.rep_top_id DESC':useCurrentSpec?'selected.sys_regist_time DESC,selected.rep_top_id DESC':'selected.sys_regist_time,selected.rep_top_id'}`;
   type Row={report_id:string;serial:string;registered_at_local:string;inspected_on:string|null;source_form?:number|null;part?:string}
    & Record<`a${number}`|`lo${number}`|`st${number}`|`hi${number}`|`spec${number}`,string|null>
    & Record<`outcome${number}`,-1|0|1|null>
    & Record<`unit${number}`,'mm'|null>;
   const rows=await db.query<Row>(sql,range?[model,range.from,range.to]:part===undefined?[model]:[model,part]);
   const latest=useCurrentSpec?rows[0]:undefined;
   const vehicles=rows.map(row=>({reportId:String(row.report_id),serial:String(row.serial),registeredAt:String(row.registered_at_local),inspectionDate:row.inspected_on??null}));
   const groups=this.groups(section).map(group=>({...group,components:group.components.map(component=>{
    const index=points.findIndex(point=>point.point_id===component.id);
    const key=`spec${index}` as const;
    const currentSpec=latest?.source_form!=null?latest[key]:null;
    // An older form or a different pair of limits ends this point's current run.
    // A missing pair can still count as incomplete while it is within that run.
    const boundary=currentSpec?rows.findIndex(row=>row.source_form!==latest?.source_form
      || (row[key]!=null && row[key]!==currentSpec)):-1;
    const currentRows=latest&&!currentSpec?[]:rows.slice(0,boundary===-1?rows.length:boundary);
    const reference=latest?{
     reportId:String(latest.report_id),min:currentSpec?latest[`lo${index}`]:null,
     max:currentSpec?latest[`hi${index}`]:null,excludedOlder:boundary===-1?0:rows.length-boundary,
    }:undefined;
    return {...component,...(reference?{reference}:{}),samples:currentRows.map(row=>({
     reportId:String(row.report_id),actual:row[`a${index}`],
     min:row[`lo${index}`],std:row[`st${index}`],max:row[`hi${index}`],
     unit:row[`unit${index}`],outcome:row[`outcome${index}`],
    }))};
   })}));
   return {section,model,count:vehicles.length,...(latest?.part?{part:latest.part}:{}),vehicles,groups};
  },
 };
}
