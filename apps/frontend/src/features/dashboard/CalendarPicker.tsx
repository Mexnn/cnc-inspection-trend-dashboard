import { useEffect, useRef, useState } from 'react';
import { CalendarDays, ChevronDown, ChevronLeft, ChevronRight } from 'lucide-react';
import { dashboardService } from './dashboard-service';
import type { CalendarDay, PeriodMode, SectionId } from './dashboard-types';
import { inspectionYearOffset, thaiInspectionDate as thaiDate, thaiInspectionYear, validDate } from '../../lib/calendar-date';
import { FilterSelect } from '../../components/FilterSelect';

type Props = {
 section: SectionId | ''; months: string[]; period: PeriodMode; from: string; to: string;
 onRange: (mode: PeriodMode, from: string, to: string) => void;
 onSessionExpired: () => void;
 onLatest?:()=>void;
 latestSummary?: { label:string; dates:string };
 dayOnly?: boolean;
 generation?:number;
};
export const calendarLabels: Record<PeriodMode, string> = {
 day: 'รายวัน', week: 'รายสัปดาห์', month: 'รายเดือน', custom: 'กำหนดเอง',
};
const monthNames = ['มกราคม','กุมภาพันธ์','มีนาคม','เมษายน','พฤษภาคม','มิถุนายน',
 'กรกฎาคม','สิงหาคม','กันยายน','ตุลาคม','พฤศจิกายน','ธันวาคม'];
const asISO = (d: Date) => d.toISOString().slice(0,10);
const bangkokMonth = new Intl.DateTimeFormat('sv-SE', { timeZone:'Asia/Bangkok', year:'numeric', month:'2-digit' });
const changeMonth = (month: string, step: number) => {
 const [year,number] = month.split('-').map(Number);
 return asISO(new Date(Date.UTC(year,number-1+step,1))).slice(0,7);
};
export const weekRange = (day: string): [string,string] => {
 const year = Number(day.slice(0,4));
 const offset = inspectionYearOffset(year);
 const civilKey = String(year-offset).padStart(4,'0') + day.slice(4);
 const useCivil = offset !== 0 && validDate(civilKey);
 const start = new Date((useCivil?civilKey:day)+'T00:00:00Z');
 start.setUTCDate(start.getUTCDate() - ((start.getUTCDay()+6)%7));
 const storedKey = (date:Date, adjustment:number) => {
  if(!useCivil)return asISO(date);
  const key=()=>String(date.getUTCFullYear()+offset)+asISO(date).slice(4);
  if(!validDate(key()))date.setUTCDate(date.getUTCDate()+adjustment);
  return key();
 };
 const from = storedKey(new Date(start),1);
 start.setUTCDate(start.getUTCDate()+6);
 return [from,storedKey(start,-1)];
};
export function calendarRange(mode: PeriodMode, anchor: string, start: string, end: string): [string,string] {
 if (mode==='custom') return [start,end];
 if (!anchor) return ['',''];
 if (mode==='day') return [anchor,anchor];
 if (mode==='week') return weekRange(anchor);
 const first = anchor.slice(0,7)+'-01';
 const [year,month] = first.split('-').map(Number);
 return [first,asISO(new Date(Date.UTC(year,month,0)))];
}
export function validCalendarRange(from:string,to:string):boolean {
 if(!validDate(from)||!validDate(to))return false;
 const duration=(Date.parse(to+'T00:00:00Z')-Date.parse(from+'T00:00:00Z'))/86400000;
 return duration>=0 && duration<366;
}
export function calendarAction(mode:PeriodMode,date:string,start:string,chooseEnd:boolean,ready:boolean):
 {kind:'blocked'}|{kind:'start';from:string}|{kind:'apply';from:string;to:string} {
 if(!ready||!validDate(date))return {kind:'blocked'};
 if(mode==='custom'&&(!chooseEnd||!start||date<start))return {kind:'start',from:date};
 const [from,to]=calendarRange(mode,date,start,date);
 return validCalendarRange(from,to)?{kind:'apply',from,to}:{kind:'blocked'};
}
export function CalendarPicker(p: Props) {
 // A different station must not inherit an open dialog, draft range or pending calendar read.
 return <StationCalendarPicker key={p.section} {...p}/>;
}
function StationCalendarPicker(p: Props) {
 const [open,setOpen] = useState(false);
 const [mode,setMode] = useState<PeriodMode>(p.period);
 const [anchor,setAnchor] = useState(p.from);
 const [start,setStart] = useState(p.from);
 const [end,setEnd] = useState(p.to);
 const [chooseEnd,setChooseEnd] = useState(false);
 const [inspected,setInspected] = useState('');
 const [visibleMonth,setVisibleMonth] = useState('');
 const [days,setDays] = useState<CalendarDay[]>([]);
 const [loading,setLoading] = useState(false);
 const [loadError,setLoadError] = useState(false);
 const [retry,setRetry] = useState(0);
  const [loadedMonth,setLoadedMonth] = useState('');
  const [editedStart,setEditedStart] = useState(false);
  const [editedEnd,setEditedEnd] = useState(false);
  const appliedRef = useRef(false);
 const controlRef = useRef<HTMLDivElement>(null);
 const triggerRef = useRef<HTMLButtonElement>(null);
 const openedWithSection = open && Boolean(p.section) && Boolean(visibleMonth);
 useEffect(()=>{
  if (!open) return;
  const onMouse = (e: MouseEvent) => {
   if (controlRef.current && !controlRef.current.contains(e.target as Node)) setOpen(false);
  };
  const onKey = (e: KeyboardEvent) => { if(e.key==='Escape') {setOpen(false);triggerRef.current?.focus();} };
  document.addEventListener('mousedown',onMouse);
  document.addEventListener('keydown',onKey);
  return ()=>{ document.removeEventListener('mousedown',onMouse);document.removeEventListener('keydown',onKey); };
 },[open]);
 useEffect(()=>{
  if (!openedWithSection) return;
  const controller = new AbortController();
  let active = true;
   setLoading(true);setLoadError(false);
  void dashboardService.calendarMonth(p.section as SectionId,visibleMonth,controller.signal).then(data=>{
    if (active) {setDays(data);setLoadedMonth(visibleMonth);}
  }).catch((e: unknown)=>{
   if (!active || controller.signal.aborted) return;
   if (e instanceof Error && 'status' in e && e.status===401) p.onSessionExpired();
   setLoadError(true);
  }).finally(()=>{if(active)setLoading(false);});
  return ()=>{active=false;controller.abort();};
 },[openedWithSection,p.section,visibleMonth,retry,p.onSessionExpired,p.generation]);
 const openPicker = () => {
  if (open) {setOpen(false);return;}
  setMode(p.dayOnly?'day':p.period);setAnchor(p.from);setStart(p.from);setEnd(p.to);
   setChooseEnd(false);setInspected('');setEditedStart(p.period==='custom' && validDate(p.from));setEditedEnd(p.period==='custom' && validDate(p.to));setLoadedMonth('');appliedRef.current=false;
  setVisibleMonth(p.from.slice(0,7)||p.months[0]||bangkokMonth.format(new Date()));
  setOpen(true);
 };
 const [rangeFrom,rangeTo] = calendarRange(mode,anchor,start,end);
  const valid = validCalendarRange(rangeFrom,rangeTo);
  const ready = Boolean(openedWithSection && loadedMonth===visibleMonth && !loading && !loadError);
 const [year,month] = visibleMonth ? visibleMonth.split('-').map(Number) : [2000,1];
 const storedDays = new Date(Date.UTC(year,month,0)).getUTCDate();
 const civilYear = year-inspectionYearOffset(year);
 const civilDays = new Date(Date.UTC(civilYear,month,0)).getUTCDate();
 const leading = (new Date(Date.UTC(civilYear,month-1,1)).getUTCDay()+6)%7;
 const availableYears = [...new Set(p.months.map(value=>value.slice(0,4)))];
 const visibleYear = visibleMonth.slice(0,4);
 const yearMonths = p.months.filter(value=>value.startsWith(`${visibleYear}-`));
 const daysByDate = new Map((loadedMonth===visibleMonth?days:[]).map(item=>[item.date,item]));
 const selectedDay = daysByDate.get(inspected);
  const apply = (from:string,to:string) => {
   if(!ready||appliedRef.current||!validCalendarRange(from,to))return;
   appliedRef.current=true;p.onRange(mode,from,to);setOpen(false);triggerRef.current?.focus();
  };
  const choose = (date: string) => {
   const action=calendarAction(mode,date,start,chooseEnd,ready);
   if(action.kind==='blocked')return;
   setInspected(date);
   if(action.kind==='start'){setStart(action.from);setEnd('');setChooseEnd(true);setEditedStart(true);setEditedEnd(false);}
   else apply(action.from,action.to);
  };
 const display = p.from ? `${calendarLabels[p.period]} · ${thaiDate(p.from)}${p.from!==p.to?' – '+thaiDate(p.to):''}`:p.onLatest?'ล่าสุด 30 คัน':'เลือกวันที่';
 const summary = !p.from && p.onLatest ? p.latestSummary : undefined;
 return <div className="calendar-control" ref={controlRef}>
  <button ref={triggerRef} type="button" className="calendar-trigger admin-select-trigger" disabled={!p.section}
   aria-label="เลือกช่วงเวลาการตรวจ" aria-haspopup="dialog" aria-expanded={open} onClick={openPicker}
   aria-description={summary ? [summary.label, summary.dates].filter(Boolean).join(' ') : undefined}>
   <CalendarDays size={17} aria-hidden="true"/>
   <span>{summary?.label ?? display}{summary?.dates && <small>{summary.dates}</small>}</span>
   <ChevronDown size={16} aria-hidden="true"/>
  </button>
  {open && <div className="calendar-popover" role="dialog" aria-label="เลือกวันที่และช่วงเวลา">
   <strong>เลือกช่วงเวลาการตรวจ</strong>
   {!p.dayOnly && <div className="period-options" role="group" aria-label="รูปแบบช่วงเวลา">
    {p.onLatest&&<button type="button" onClick={()=>{p.onLatest?.();setOpen(false);triggerRef.current?.focus();}}>ล่าสุด 30 คัน</button>}
    {(['day','week','month','custom'] as const).filter(item=>!p.onLatest||item!=='custom').map(item=>
     <button type="button" key={item} className={mode===item?'selected':''}
      aria-pressed={mode===item} onClick={()=>{if(item!==mode && item==='custom'){setStart('');setEnd('');setEditedStart(false);setEditedEnd(false);}setMode(item);setChooseEnd(false);}}>{calendarLabels[item]}</button>)}
   </div>}
   <div className="calendar-month-toolbar">
    <button type="button" aria-label="เดือนก่อนหน้า" onClick={()=>setVisibleMonth(changeMonth(visibleMonth,-1))}><ChevronLeft size={18}/></button>
    <strong>{monthNames[month-1]} {thaiInspectionYear(year)}</strong>
    <button type="button" aria-label="เดือนถัดไป" onClick={()=>setVisibleMonth(changeMonth(visibleMonth,1))}><ChevronRight size={18}/></button>
   </div>
   <div className="calendar-jump-controls">
    <label className="calendar-month-jump">ปีที่มีข้อมูล
     <FilterSelect aria-label="ปีที่มีข้อมูล" value={availableYears.includes(visibleYear)?visibleYear:''} disabled={!availableYears.length}
      onChange={event=>{
       const nextYear=event.target.value;
       const sameMonth=nextYear+visibleMonth.slice(4);
       const next=p.months.includes(sameMonth)?sameMonth:p.months.find(value=>value.startsWith(`${nextYear}-`));
       if(next)setVisibleMonth(next);
      }}>
      <option value="">เลือกปี</option>
      {availableYears.map(value=><option key={value} value={value}>{thaiInspectionYear(Number(value))}{availableYears.some(other=>other!==value&&thaiInspectionYear(Number(other))===thaiInspectionYear(Number(value)))?` (${value})`:''}</option>)}
     </FilterSelect>
    </label>
    <label className="calendar-month-jump">เดือนที่มีข้อมูล
     <FilterSelect aria-label="เดือนที่มีข้อมูล" value={yearMonths.includes(visibleMonth)?visibleMonth:''} disabled={!yearMonths.length}
      onChange={event=>{if(event.target.value)setVisibleMonth(event.target.value);}}>
      <option value="">เลือกเดือน</option>
      {yearMonths.map(value=><option key={value} value={value}>{monthNames[Number(value.slice(5))-1]}</option>)}
     </FilterSelect>
    </label>
   </div>
   {loadError && <div className="calendar-data-status" role="alert">
     ตรวจสอบข้อมูลในฐานข้อมูลไม่ได้ วันที่ในปฏิทินจึงยังไม่สามารถระบุสถานะได้
     <button type="button" onClick={()=>setRetry(v=>v+1)}>ลองอีกครั้ง</button>
    </div>}
   <div className="calendar-grid" role="group" aria-label="วันที่ที่มีและไม่มีข้อมูลในฐานข้อมูล">
    {['จ','อ','พ','พฤ','ศ','ส','อา'].map(d=><span key={d} className="calendar-weekday">{d}</span>)}
    {Array.from({length:leading},(_,i)=><span key={'offset'+i} aria-hidden="true"/>)}
    {Array.from({length:Math.max(storedDays,civilDays)},(_,i)=>{
     const date = visibleMonth+'-'+String(i+1).padStart(2,'0');
     const day = daysByDate.get(date);
     const outsideCivilMonth=i>=civilDays;
     if(outsideCivilMonth&&!day)return null;
     if(i>=storedDays)return <button type="button" key={date} data-status="empty" disabled
      aria-label={`${i+1}/${month} ${thaiInspectionYear(year)}: ไม่มีคีย์วันที่นี้ในฐานข้อมูล`}><span>{i+1}</span><i aria-hidden="true"/></button>;
     const state = loadError?'unknown':loading?'loading':!day?'empty':day.candidate_count?'available':'incomplete';
     return <button type="button" key={date} data-calendar-date={date} data-status={state}
      aria-pressed={Boolean(valid && date>=rangeFrom && date<=rangeTo)}
      aria-label={`${thaiDate(date)}${outsideCivilMonth?' ตามวันที่บันทึก':''}: ${loadError?'ยังตรวจสอบข้อมูลไม่ได้':loading?'กำลังตรวจสอบ':day?`มีบันทึก ${day.report_count} รายการ${!day.candidate_count?' แต่ Model หรือ Serial ไม่พร้อม':''}`:'ไม่มีข้อมูลบันทึก'}`}
       disabled={!ready} onClick={()=>choose(date)}>
      <span>{i+1}</span><i aria-hidden="true"/>
     </button>;
    })}
   </div>
   <div className="calendar-legend">
    {loadError ? <span><i className="unknown"/>ยังไม่ทราบสถานะข้อมูลของวัน</span> : <>
     <span><i className="available"/>มีข้อมูลบันทึก</span>
     <span><i className="incomplete"/>มีบันทึก แต่ Model/Serial ไม่พร้อม</span>
     <span><i className="missing-day"/>ไม่มีบันทึก</span>
    </>}
   </div>
   {loading && <p className="calendar-data-status" role="status">กำลังตรวจสอบวันจาก PostgreSQL…</p>}
   {!loading&&!loadError&&days.length===0 && <p className="calendar-data-status" role="status">ไม่พบข้อมูลบันทึกในเดือนนี้</p>}
   {!loading&&!loadError&&inspected.startsWith(visibleMonth) && <p className="calendar-data-status" role="status">
    {selectedDay ? selectedDay.candidate_count
      ? `วันที่ ${thaiDate(inspected)} มีบันทึก ${selectedDay.report_count} รายการ (ยังต้องตรวจความครบตามตัวกรอง)`
      : `วันที่ ${thaiDate(inspected)} มีบันทึก แต่ยังไม่มี Model/Serial ที่ใช้วิเคราะห์ได้`
     : `ไม่พบข้อมูลบันทึกวันที่ ${thaiDate(inspected)}`}
   </p>}
   {mode==='custom' && <div className="calendar-range-inputs">
     <label>ตั้งแต่<input type="date" value={start} disabled={!ready} onChange={e=>{const value=e.target.value;setStart(value);setEditedStart(true);setChooseEnd(true);if(editedEnd)apply(value,end);}}/></label>
     <label>ถึง<input type="date" value={end} disabled={!ready} onChange={e=>{const value=e.target.value;setEnd(value);setEditedEnd(true);setChooseEnd(false);if(editedStart)apply(start,value);}}/></label>
   </div>}
   {mode==='month' && <button type="button" className="calendar-current-month"
     disabled={!ready} onClick={()=>choose(visibleMonth+'-01')}>เลือกเดือนนี้</button>}
   {mode==='custom'&&chooseEnd&&<p className="calendar-data-status">เลือกวันสิ้นสุดบนปฏิทิน หรือกรอกช่อง ถึง</p>}
   <p className="calendar-preview" aria-live="polite">{valid
    ? `ช่วงที่เลือก: ${thaiDate(rangeFrom)} – ${thaiDate(rangeTo)}`
    : 'เลือกวันที่ให้ครบ โดยกำหนดช่วงไม่เกิน 366 วัน'}</p>
   <div className="calendar-actions">
    <button type="button" className="button secondary" onClick={()=>{setOpen(false);triggerRef.current?.focus();}}>ยกเลิก</button>
   </div>
  </div>}
 </div>;
}
