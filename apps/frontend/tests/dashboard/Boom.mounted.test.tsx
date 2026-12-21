// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { dashboardService, DashboardError } from '../../src/features/dashboard/dashboard-service';
import { DashboardPage } from '../../src/features/dashboard/DashboardPage';
import { LiveDefectPage } from '../../src/features/live/LiveDefectPage';
import { DistributionPage } from '../../src/features/process-capability/DistributionPage';
import { writePreference } from '../../src/lib/ui-preferences';

const onExpired = () => {};
let host: HTMLDivElement;
let root: Root;

function setupAvailability(available: boolean) {
  vi.spyOn(dashboardService,'freshness').mockResolvedValue({status:'stale',version:null,last_confirmed_at:null});
  vi.spyOn(dashboardService,'sections').mockResolvedValue([
    { id:'center',label:'CENTER',available:true },
    { id:'arm',label:'ARM',available:true },
    { id:'boom',label:'BOOM',available },
  ]);
}
function choose(selector: string, value: string) {
  const select = host.querySelector<HTMLSelectElement>(selector)!;
  select.value = value;
  select.dispatchEvent(new Event('change',{bubbles:true}));
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true);
  vi.spyOn(document,'visibilityState','get').mockReturnValue('visible');
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  sessionStorage.clear();
});

it('uses the Website BOOM station in Detailed, Live and Distribution', async () => {
  setupAvailability(true);
  const live = vi.spyOn(dashboardService,'live').mockImplementation(async section => ({
    section,count:0,ok_count:0,ng_count:0,unknown_count:0,
    latest_registered_at_local:null,vehicles:[],top_defects:[],
  }));
  const groups = vi.spyOn(dashboardService,'distributionGroups');
  await act(async () => root.render(<DashboardPage onSessionExpired={onExpired}/>));
  expect(host.querySelector<HTMLOptionElement>('option[value=boom]')?.disabled).toBe(false);
  await act(async () => root.render(<DistributionPage onSessionExpired={onExpired}/>));
  expect(host.querySelector<HTMLOptionElement>('option[value=boom]')?.disabled).toBe(false);
  expect(groups).not.toHaveBeenCalled();
  await act(async () => root.render(<LiveDefectPage onSessionExpired={onExpired}/>));
  expect(host.querySelector('[aria-label="ไลน์ BOOM"]')).not.toBeNull();
  expect(live.mock.calls.map(([section])=>section)).toEqual(['center','arm','boom']);
});

it('shares the BOOM Live snapshot with its Ranking selection', async () => {
  setupAvailability(true);
  const live = vi.spyOn(dashboardService,'live').mockImplementation(async section => ({
    section,count:0,ok_count:0,ng_count:0,unknown_count:0,
    latest_registered_at_local:null,vehicles:[],top_defects:[],
  }));
  await act(async () => root.render(<LiveDefectPage onSessionExpired={onExpired}/>));
  expect(live.mock.calls.map(([section])=>section)).toEqual(['center','arm','boom']);
  expect(host.querySelector('.live-boom-placeholder')).toBeNull();
  const ranking = [...host.querySelectorAll('button')].find(button=>button.textContent==='BOOM')!;
  await act(async () => ranking.click());
  expect(ranking.getAttribute('aria-pressed')).toBe('true');
  expect(host.textContent).toContain('ยังไม่มีรายการตรวจครบของ BOOM');
});

it('allows the CENTER detailed path to load while BOOM is unavailable in the sections response',async()=>{
  setupAvailability(false);
  const months=vi.spyOn(dashboardService,'availableMonths').mockResolvedValue(['2026-01']);
  vi.spyOn(dashboardService,'points').mockResolvedValue([]);
  await act(async()=>root.render(<DashboardPage onSessionExpired={onExpired}/>));
  await act(async()=>choose('select[aria-label="Section"]','center'));
  expect(months).toHaveBeenCalledWith('center',expect.any(AbortSignal));
  expect(host.querySelector<HTMLOptionElement>('option[value=boom]')?.disabled).toBe(true);
  expect(dashboardService.sections).toHaveBeenCalledTimes(1);
});

it('selects a BOOM measurement directly and uses the latest Part No. returned by the Backend', async () => {
  setupAvailability(true);
  const group = {id:'b1',label:'QA point',components:[
    {id:'b1_lh_x',label:'LH · X'},{id:'b1_lh_y',label:'LH · Y'},{id:'b1_rh_x',label:'RH · X'},
  ]};
  vi.spyOn(dashboardService,'distributionGroups').mockResolvedValue([group]);
  vi.spyOn(dashboardService,'distributionModels').mockResolvedValue(['20T']);
  const ids = ['1','2','3'];
  vi.spyOn(dashboardService,'availableMonths').mockResolvedValue([]);
  vi.spyOn(dashboardService,'live').mockResolvedValue({
    section:'boom',count:30,ok_count:30,ng_count:0,unknown_count:0,latest_registered_at_local:null,top_defects:[],
    vehicles:Array.from({length:30},(_,i)=>({rep_top_id:String(i),serial:'S'+i,model:i?'20T':'13T',
      registered_at_local:'2026-12-22',inspection_date:i?'2026-12-21':'2026-12-18',status:'ok',defects:[],invalid_bounds:false})),
  });
  const api = vi.spyOn(dashboardService,'distribution').mockResolvedValue({
    section:'boom',model:'20T',part:'PART-A',count:ids.length,
    vehicles:ids.map(reportId=>({reportId,serial:'QA-'+reportId,registeredAt:'2026-01-01T08:00:00',inspectionDate:'2026-01-01'})),
    groups:[{...group,components:group.components.map(({id,label},axis)=>({
      id,label,reference:{reportId:'1',min:'9',max:'11',excludedOlder:axis===0?1:0},
      samples:(axis===0?ids.slice(0,2):ids).map((reportId,index)=>({
        reportId,actual:axis===1&&index===2?null:'10',min:'9',std:'10 mm',max:'11',unit:'mm',outcome:0,
      })),
    }))}],
  });
  await act(async () => root.render(<DistributionPage onSessionExpired={onExpired}/>));
  expect(host.querySelector<HTMLOptionElement>('option[value=boom]')?.disabled).toBe(false);
  await act(async () => choose('#pc-section','boom'));
  expect(host.querySelector('.calendar-trigger > span')?.firstChild?.textContent).toBe('ล่าสุด 30 คัน');
  expect(host.querySelector('.calendar-trigger small')?.textContent).toBe('18 – 21 ธ.ค. 2569');
  await act(async () => choose('#pc-model','20T'));
  expect(host.querySelector('.calendar-trigger > span')?.firstChild?.textContent).toBe('ล่าสุด 30 คัน');
  expect(host.querySelector('.calendar-trigger small')?.textContent).toBe('1 ม.ค. 2569');
  expect(api).toHaveBeenCalledTimes(1);
  expect(host.querySelector<HTMLSelectElement>('#pc-point')?.disabled).toBe(false);
  expect(host.querySelector('#pc-part')).toBeNull();
  await act(async () => choose('#pc-point','b1'));
  expect(host.textContent).toContain('Check Sheet อ้างอิง #1');
  expect(host.textContent).toContain('Part No. อ้างอิง PART-A');
  expect(host.textContent).toContain('ตัด Check Sheet ชุดเก่าออก 1 คัน');
  expect(host.textContent).toContain('รถที่เลือก 2/30 คัน · ข้อมูลที่ใช้ได้ 2/30 คัน');
  expect(host.querySelector('.pc-direction-chart')).toBeNull();
  expect(host.querySelector('.cohort')).toBeNull();
  expect(host.textContent).not.toContain('QA-1');
  expect(host.textContent).toContain('ยังยืนยันข้อมูลรุ่นล่าสุดไม่ได้');
  const axis = [...host.querySelectorAll('button')].find(button=>button.textContent==='LH · Y')!;
  await act(async () => axis.click());
  expect(host.textContent).not.toContain('MIN/MAX หรือหน่วยต่างกัน');
  expect(host.querySelector('.pc-direction-chart')).toBeNull();
  expect(host.textContent).toContain('ข้อมูลที่ใช้ได้ 2/30 คัน');
  expect(host.textContent).toContain('ต้องมีข้อมูลที่ใช้ได้อย่างน้อย 3 คันเพื่อสร้างกราฟ');
  const matchingAxis = [...host.querySelectorAll('button')].find(button=>button.textContent==='RH · X')!;
  await act(async () => matchingAxis.click());
  expect(host.querySelector('.pc-direction-wave')).not.toBeNull();
  expect(host.querySelector('.chart-card')?.getAttribute('data-direction')).toBe('middle');
  expect(host.textContent).not.toContain('ผลเบื้องต้น');
  expect(host.textContent).toContain('ข้อมูลที่ใช้ได้ 3/30 คัน');
  expect(host.textContent).not.toContain('ทุกแกนของจุดตรวจใช้รถชุดเดียวกัน');
  expect(host.textContent).not.toMatch(/QA-[123]/);
  expect(host.querySelectorAll('[data-category]')).toHaveLength(3);
  expect(api).toHaveBeenCalledTimes(1);
  expect(api).toHaveBeenCalledWith('boom','20T',expect.any(AbortSignal));
});

it('restores a saved model without requiring a legacy Part No. selection',async()=>{
  setupAvailability(true);
  writePreference('QA','distribution',{section:'arm',model:'35T',part:'LC12b10240F1',point:'',axis:''});
  vi.spyOn(dashboardService,'distributionModels').mockResolvedValue(['35T']);
  vi.spyOn(dashboardService,'distributionGroups').mockResolvedValue([]);
  const api=vi.spyOn(dashboardService,'distribution').mockResolvedValue({section:'arm',model:'35T',count:0,groups:[],vehicles:[]});
  await act(async()=>root.render(<DistributionPage userId="QA" onSessionExpired={onExpired}/>));
  expect(host.querySelector('#pc-part')).toBeNull();
  expect(host.querySelector<HTMLSelectElement>('#pc-model')?.value).toBe('35T');
  expect(api).toHaveBeenCalledWith('arm','35T',expect.any(AbortSignal));
});

it('shows stale freshness and reports an unavailable current filter in Detailed Analysis',async()=>{
  setupAvailability(true);
  writePreference('QA','detailed',{section:'boom',period:'day',from:'2026-01-01',to:'2026-01-01',model:'20T',point:'b7_pin'});
  vi.spyOn(dashboardService,'availableMonths').mockResolvedValue(['2026-01']);
  vi.spyOn(dashboardService,'points').mockResolvedValue([{point_id:'b7_pin',label:'QA Point',kind:'choice'}]);
  vi.spyOn(dashboardService,'models').mockResolvedValue(['20T']);
  vi.spyOn(dashboardService,'periodAvailability').mockResolvedValue({report_count:1,candidate_count:1,days_with_data:1,days_with_candidate:1});
  const result=vi.spyOn(dashboardService,'result').mockResolvedValue({section:'boom',date:'2026-01-01',model:'20T',
    point_id:'b7_pin',kind:'choice',count:0,items:[],
    summary:{ok_count:0,ng_count:0,valid_count:0,ok_percent:null,ng_percent:null},
  });
  await act(async()=>root.render(<DashboardPage userId="QA" onSessionExpired={onExpired}/>));
  expect(host.textContent).toContain('ยังยืนยันข้อมูลรุ่นล่าสุดไม่ได้');
  result.mockRejectedValue(new DashboardError(503,'DASHBOARD_DATA_UNAVAILABLE',null,'QA read failed'));
  await act(async()=>choose('select[aria-label="จุดตรวจ"]',''));
  await act(async()=>choose('select[aria-label="จุดตรวจ"]','b7_pin'));
  expect(host.textContent).toContain('DASHBOARD_DATA_UNAVAILABLE');
  expect(host.querySelector('.dashboard-result')).toBeNull();
  expect(host.querySelector<HTMLOptionElement>('option[value=boom]')?.disabled).toBe(false);
});

it('keeps the last BOOM Live snapshot when refreshing the same line fails',async()=>{
  setupAvailability(true);
  let reject=false;
  vi.spyOn(dashboardService,'live').mockImplementation(async section=>{
    if(section==='boom'&&reject)throw new DashboardError(503,'DASHBOARD_DATA_UNAVAILABLE',null,'QA read failed');
    return {section,count:0,ok_count:0,ng_count:0,unknown_count:0,
      latest_registered_at_local:null,vehicles:[],top_defects:[],
    };
  });
  await act(async()=>root.render(<LiveDefectPage onSessionExpired={onExpired}/>));
  const boom=host.querySelector('[aria-label="ไลน์ BOOM"]')!;
  expect(boom.textContent).toContain('Latest 0 / 30');
  reject=true;
  await act(async()=>host.querySelector<HTMLButtonElement>('.live-refresh-button')!.click());
  expect(host.querySelector('[aria-label="ไลน์ BOOM"]')).not.toBeNull();
  expect(boom.textContent).toContain('Latest 0 / 30');
  expect(boom.textContent).toContain('DASHBOARD_DATA_UNAVAILABLE');
  expect(boom.textContent).toContain('แสดงข้อมูลรอบก่อน');
});

it.each(['center','arm','boom'] as const)('isolates %s trend periods and discards late responses',async section=>{
  setupAvailability(true);
  const group={id:'g',label:'Fixture',components:[{id:'x',label:'X'},{id:'y',label:'Y'}]};
  vi.spyOn(dashboardService,'availableMonths').mockResolvedValue(['2026-01']);
  vi.spyOn(dashboardService,'calendarMonth').mockResolvedValue([{date:'2026-01-31',report_count:35,candidate_count:35}]);
  vi.spyOn(dashboardService,'distributionGroups').mockResolvedValue([group]);
  vi.spyOn(dashboardService,'distributionModels').mockResolvedValue(['M']);
  vi.spyOn(dashboardService,'modelsRange').mockResolvedValue(['M']);
  vi.spyOn(dashboardService,'models').mockResolvedValue(['M']);
  const snapshot=(count:number,part:string)=>{
    const vehicles=Array.from({length:count},(_,i)=>({serial:'S'+i,reportId:String(i),registeredAt:'2026-01-31',inspectionDate:i===5?'2026-01-18':'2026-01-21'}));
    const samples=vehicles.map(({reportId})=>({reportId,actual:'3',min:'1',max:'9',std:'5 mm',unit:'mm',outcome:0 as const}));
    return {section,model:'M',count,part,vehicles,groups:[{...group,components:group.components.map(c=>({...c,samples}))}]};
  };
  let finish=()=>{};
  const calls=vi.spyOn(dashboardService,'distribution').mockImplementation(async(_s,_m,_signal,range)=>{
    if(!range)return snapshot(30,'LATEST');
    if(range.from===range.to)return snapshot(0,'');
    if(range.to==='2026-02-01')return new Promise(resolve=>{finish=()=>resolve(snapshot(31,'OLD'));});
    return snapshot(35,'MONTH');
  });
  writePreference('QA','distribution',{section,model:'M',point:'g',axis:'y'});
  const mount=()=>act(async()=>root.render(<DistributionPage userId="QA" onSessionExpired={onExpired}/>));
  const click=(selector:string,label?:string)=>act(async()=>{
    const button=[...host.querySelectorAll<HTMLButtonElement>(selector)].find(b=>!label||b.textContent===label)!;
    button.click();
  });
  await mount();
  expect(host.textContent).toContain('30/30');
  expect(host.querySelector('.calendar-trigger small')?.textContent).toBe('18 – 21 ม.ค. 2569');
  await click('.calendar-trigger');
  await click('.period-options button','รายสัปดาห์');
  await click('.calendar-grid button','31');
  expect(calls.mock.calls.at(-1)?.[3]).toEqual({from:'2026-01-26',to:'2026-02-01'});
  await click('.calendar-trigger');
  await click('.period-options button','รายเดือน');
  await click('.calendar-current-month');
  await act(async()=>finish());
  expect(host.textContent).toContain('MONTH');
  expect(host.querySelector('.calendar-trigger small')).toBeNull();
  expect(host.textContent).toContain('35 คัน');
  expect(host.textContent).not.toContain('/30');
  expect(host.querySelector('.chart-card')?.getAttribute('data-axis')).toBe('Y');
  await act(async()=>root.render(<DashboardPage userId="QA" onSessionExpired={onExpired}/>));
  expect(host.querySelector('.calendar-trigger')?.textContent).not.toContain('รายเดือน');
  await mount();
  expect(host.textContent).toContain('MONTH');
  await click('.calendar-trigger');
  await click('.period-options button','รายวัน');
  await click('.calendar-grid button','31');
  expect(host.textContent).toContain('0/30');
  await click('.calendar-trigger');
  await click('.period-options button','ล่าสุด 30 คัน');
  expect(host.textContent).toContain('LATEST');
  expect(host.querySelector('.calendar-trigger small')?.textContent).toBe('18 – 21 ม.ค. 2569');
});
