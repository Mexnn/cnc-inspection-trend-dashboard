import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ChevronLeft, ChevronRight, RefreshCw, X } from 'lucide-react';
import { actorText, categories, formActorText, outcomes, pageSize, type Category, type Event, type EventDetail,
  type EventPage, type Filters, type Outcome } from '../../../../backend/src/modules/system-log/contract';
import { ApiError } from '../../lib/account-service';
import { pageLabels } from '../../lib/page-labels';
import { SystemErrorDatePicker } from '../system-errors/SystemErrorDatePicker';
import { SystemErrorSelect } from '../system-errors/SystemErrorSelect';
import { SystemErrorDebugReport } from '../system-errors/SystemErrorDebugModal';
import { errorSeverityLabel, errorSourceLabel } from '../system-errors/system-error-diagnostics';
import { ReportError } from '../system-errors/system-error-service';
import { stageColumns } from '../sync-management/sync-station-columns';
import { systemLogService } from './system-log-service';
import { formNoticeService } from './form-notice-service';
import '../system-errors/system-errors.css';
import './system-log.css';

const categoryNames: Record<Category, string> = {
  auth: 'เข้าสู่ระบบ', users: 'จัดการผู้ใช้', imports: 'นำเข้าผู้ใช้', sync: 'ซิงค์ข้อมูล', system: 'ระบบ', errors: 'ข้อผิดพลาด',
  forms: 'การเปลี่ยนแปลงตารางและคอลัมน์',
};
const outcomeNames: Record<Outcome, string> = {
  success: 'สำเร็จ', failure: 'ไม่สำเร็จ', partial: 'สำเร็จบางส่วน', progress: 'กำลังดำเนินการ',
  stopped: 'ยกเลิกหรือหยุด', unknown: 'ไม่ทราบผล', context: 'เหตุการณ์บริบท',
};
const sources = { activity: 'activity_logs', archive: 'activity_logs · บันทึกถาวร', import: 'user_import_batches',
  run: 'ประวัติ Sync Worker', setting: 'บันทึกการตั้งค่าซิงค์', error: 'system_error_logs', form: 'activity_logs · บันทึกถาวร' };
const all = { value: '', label: 'ทั้งหมด' };
const outcomeOptions = [all, ...outcomes.map(value => ({ value, label: outcomeNames[value] }))];
const severityOptions = [all, { value: 'warning', label: 'เฝ้าระวัง (Warning)' },
  { value: 'error', label: 'ข้อผิดพลาด (Error)' }, { value: 'critical', label: 'ร้ายแรง (Critical)' }];
const sourceOptions = [all, { value: 'frontend', label: 'หน้าเว็บ (Frontend)' }, { value: 'backend', label: 'เซิร์ฟเวอร์ (Backend)' },
  { value: 'database', label: 'ฐานข้อมูล (Database)' }, { value: 'worker', label: 'ตัวประมวลผล (Worker)' }];
const zone = { timeZone: 'Asia/Bangkok' };
const date = new Intl.DateTimeFormat('en-GB', { ...zone, day: '2-digit', month: '2-digit', year: 'numeric' });
const time = new Intl.DateTimeFormat('en-GB', { ...zone, hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
const number = new Intl.NumberFormat('th-TH');
const fullTime = (value: string) => date.format(new Date(value)) + ' ' + time.format(new Date(value));
const syncStages = [
  { name: 'Direct', key: 'direct', route: 'โรงงาน → เว็บไซต์' },
  { name: 'Sync 1', key: 'sync1', route: 'โรงงาน → ฐานกลาง' },
  { name: 'Sync 2', key: 'sync2', route: 'ฐานกลาง → เว็บไซต์' },
] as const;
const syncTimeLabels: Record<string, string> = {
  'เวลาเริ่ม': 'เวลาเริ่ม', 'เวลาสิ้นสุด': 'เวลาสิ้นสุด', 'ระยะเวลา (วินาที)': 'ใช้เวลา (วินาที)',
};
const syncRouteLabel = 'ต้นทาง → ปลายทาง';

function DetailField({ label, children, wide }: { label: string; children: ReactNode; wide?: boolean }) {
  return <div className={wide ? 'system-log-field-wide' : undefined}><dt>{label}</dt><dd>{children}</dd></div>;
}

function DisplayField({ label, value, wide }: EventDetail['fields'][number] & { wide?: boolean }) {
  return <DetailField label={label} wide={wide}>{/^\d{4}-\d\d-\d\dT.*Z$/.test(value) ? fullTime(value) : value}</DetailField>;
}

function StationResults({ stations }: { stations: NonNullable<EventDetail['stations']> }) {
  return <section className="system-log-detail-group">
    <h3>สรุปผลรายสถานี</h3>
    {syncStages.map(({ name, key, route }) => {
      const rows = stations.filter(row => row.stage === name);
      if (!rows.length) return null;
      const [source, destination] = stageColumns[key];
      return <div className="system-log-stage" key={key}>
        <h4>{name} · {route}</h4>
        <div className="system-log-scroll" role="region" aria-label={'จำนวนเอกสารตามสถานี ' + name} tabIndex={0}>
          <table className="system-log-stations">
            <thead><tr><th scope="col">สถานี</th><th scope="col">{source}</th><th scope="col">{destination}</th>
              <th scope="col">เพิ่มใหม่</th><th scope="col">แก้ไขข้อมูล</th><th scope="col">ข้อมูลเดิม</th><th scope="col">ระงับ</th></tr></thead>
            <tbody>{rows.map(row => <tr key={row.station}>
              <th scope="row">{row.station}</th><td>{number.format(row.scanned)}</td>
              <td>{row.persisted === null ? '—' : number.format(row.persisted)}</td><td>{number.format(row.inserted)}</td>
              <td>{number.format(row.updated)}</td><td>{number.format(row.skipped)}</td><td>{number.format(row.held)}</td>
            </tr>)}</tbody>
          </table>
        </div>
      </div>;
    })}
    {stations.some(row => row.held > 0) && <p className="muted">ระบบระงับการเปลี่ยนแปลงรายการที่ยังยืนยันไม่ได้</p>}
    <p className="muted">หน่วยเป็นจำนวนเอกสาร รถหนึ่งคันอาจมีหลายเอกสาร</p>
  </section>;
}

const formOutcomeNames: Partial<Record<Outcome, string>> = {
  unknown: 'รอยืนยันการอ่านข้อมูล', success: 'ยืนยันว่าอ่านข้อมูลได้', failure: 'พบปัญหาขณะอ่านข้อมูล',
};

function Result({ outcome, form = false }: { outcome: Outcome; form?: boolean }) {
  return <span className={'system-log-result ' + outcome}>{(form && formOutcomeNames[outcome]) || outcomeNames[outcome]}</span>;
}

function eventActor(event: Event) {
  return event.source === 'form' ? formActorText : actorText(event.actor);
}

function FormResult({ event }: { event: Event }) {
  const changes = event.formChanges;
  const moreTables = changes?.moreTables ?? 0;
  return <div className="system-log-form-result">
    {changes?.tables.map(({ previous, current, columns, moreColumns }, index) => <div className="system-log-form-change" key={index}>
      <dl>
        {previous && previous === current
          ? <DetailField label="ตาราง"><code>{current}</code></DetailField>
          : <>
            <DetailField label="ตารางเดิม">{previous ? <code>{previous}</code> : 'ไม่มีข้อมูลตารางเดิม'}</DetailField>
            <DetailField label={current ? 'ตารางใหม่' : 'ตารางล่าสุด'}>{current ? <code>{current}</code> : 'ไม่พบตารางในรอบนี้'}</DetailField>
          </>}
      </dl>
      {columns?.length ? <ul>
        {columns.map(({ before, after }, columnIndex) => <li key={columnIndex}>
          {before && after ? <><strong>แก้ไขคอลัมน์</strong> <span>เดิม <code>{before}</code></span>
            <span>ล่าสุด <code>{after}</code></span></>
            : <><strong>{before ? 'ลบคอลัมน์' : 'เพิ่มคอลัมน์'}</strong> <code>{before ?? after}</code></>}
        </li>)}
      </ul> : <p>{columns === null ? 'ไม่มีข้อมูลเปรียบเทียบคอลัมน์' : 'ไม่พบการเปลี่ยนแปลงคอลัมน์'}</p>}
      {moreColumns > 0 && <p>มีอีก {number.format(moreColumns)} คอลัมน์ในรายละเอียดเหตุการณ์</p>}
    </div>)}
    {moreTables > 0 && <p>มีอีก {number.format(moreTables)} ตารางในรายละเอียดเหตุการณ์</p>}
    {event.formStatus ? <span className={'system-log-result ' + event.outcome}>{event.formStatus}</span>
      : <Result outcome={event.outcome} form />}
  </div>;
}

function LogDetail({ event, snapshot, onClose, onExpired }: {
  event: Event; snapshot: string; onClose: () => void; onExpired: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  const [detail, setDetail] = useState<EventDetail | null>(null);
  const [failure, setFailure] = useState('');
  const [acking, setAcking] = useState(false);
  const [ackFailure, setAckFailure] = useState(false);
  const ackRequest = useRef<AbortController | null>(null);
  useEffect(() => () => ackRequest.current?.abort(), []);
  useEffect(() => {
    const node = dialog.current;
    const trigger = document.activeElement;
    node?.showModal();
    close.current?.focus();
    return () => {
      if (node?.open) node.close();
      if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus();
    };
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    void systemLogService.detail(event.id, snapshot, controller.signal).then(data => {
      if (!controller.signal.aborted) setDetail(data);
    }).catch(error => {
      if (controller.signal.aborted) return;
      if (error instanceof ApiError && error.status === 401) onExpired();
      else setFailure(error instanceof ReportError && error.status === 409 ? 'ชุดข้อมูลหมดอายุ กรุณารีเฟรชประวัติเหตุการณ์'
        : 'ไม่สามารถอ่านรายละเอียดเหตุการณ์ได้');
    });
    return () => controller.abort();
  }, [event.id, snapshot, onExpired]);

  const fields = detail?.fields ?? [];
  const isSync = event.category === 'sync';
  const workingTimes = isSync ? fields.filter(({ label }) => Object.hasOwn(syncTimeLabels, label)) : [];
  const route = isSync ? fields.find(({ label }) => label === syncRouteLabel) : undefined;
  const extraFields = isSync ? fields.filter(({ label }) => !Object.hasOwn(syncTimeLabels, label) && label !== syncRouteLabel) : fields;
  async function acknowledge() {
    if (!detail?.reference || ackRequest.current) return;
    const controller = new AbortController();
    ackRequest.current = controller;
    setAcking(true);
    setAckFailure(false);
    try {
      await formNoticeService.acknowledge(detail.reference, controller.signal);
      if (!controller.signal.aborted) setDetail({ ...detail, formNotice: 'acknowledged' });
    } catch (error) {
      if (!controller.signal.aborted) {
        if (error instanceof ApiError && error.status === 401) onExpired();
        else setAckFailure(true);
      }
    } finally {
      ackRequest.current = null;
      if (!controller.signal.aborted) setAcking(false);
    }
  }

  return <dialog className="system-log-dialog" ref={dialog} aria-labelledby="system-log-detail-title"
    onCancel={event => { event.preventDefault(); onClose(); }}>
    <header>
      <h2 id="system-log-detail-title">รายละเอียดเหตุการณ์</h2>
      <button ref={close} className="button secondary" type="button" aria-label="ปิดรายละเอียด" onClick={onClose}><X size={16} aria-hidden="true" /></button>
    </header>
    <div className="system-log-detail-event"><h3>{event.labelTh}</h3>{event.formStatus ?? <Result outcome={event.outcome} form={event.source === 'form'} />}</div>
    <section className="system-log-detail-group">
      <h3>ข้อมูลทั่วไป</h3>
      <dl className="system-log-details">
        <DetailField label="ผู้ดำเนินการ">{eventActor(event)}</DetailField>
        <DetailField label="วันที่และเวลา">{fullTime(event.occurredAt)} · Asia/Bangkok</DetailField>
        <DetailField label="ประเภท">{categoryNames[event.category]}</DetailField>
        <DetailField label="ที่มาของบันทึก">{sources[event.source]}</DetailField>
        {detail?.reference && <DetailField label="เลขอ้างอิงเหตุการณ์" wide>{detail.reference}</DetailField>}
      </dl>
    </section>
    {failure ? <p className="error" role="alert">{failure}</p> : !detail && <p role="status">กำลังโหลดรายละเอียด…</p>}
    {detail?.formNotice && <section className="system-log-detail-group" aria-label="สถานะการรับทราบ">
      <p>{detail.formNotice === 'acknowledged' ? 'รับทราบแล้ว' : detail.formNotice === 'shown'
        ? 'แสดงการแจ้งเตือนแล้ว ยังไม่ได้กดรับทราบ' : 'รอแสดงการแจ้งเตือน'}</p>
      {detail.formNotice !== 'acknowledged' && <button type="button" className="button primary" disabled={acking}
        onClick={() => { void acknowledge(); }}>รับทราบ</button>}
      {ackFailure && <p role="alert" className="error">บันทึกการรับทราบไม่สำเร็จ กรุณาลองอีกครั้ง</p>}
    </section>}
    {!!workingTimes.length && <section className="system-log-detail-group">
      <h3>ช่วงเวลาการทำงาน</h3>
      <dl className="system-log-details system-log-working-times">
        {workingTimes.map(({ label, value }) => <DisplayField key={label} label={syncTimeLabels[label]} value={value} />)}
      </dl>
    </section>}
    {route && <section className="system-log-detail-group">
      <h3>เส้นทางการซิงค์</h3><p className="system-log-route">{route.value}</p>
    </section>}
    {!!detail?.stations?.length && <StationResults stations={detail.stations} />}
    {(!!extraFields.length || detail?.incident) && <section className="system-log-detail-group">
      <h3>ข้อมูลเหตุการณ์</h3>
      <dl className="system-log-details">
        {detail?.incident && <>
          <DetailField label="ระดับความรุนแรง">{errorSeverityLabel(detail.incident.severity)}</DetailField>
          <DetailField label="แหล่งที่มา">{errorSourceLabel(detail.incident.source)}</DetailField>
          {detail.incident.error_code && <DetailField label="รหัสเหตุการณ์">{detail.incident.error_code}</DetailField>}
        </>}
        {extraFields.map(field => <DisplayField key={field.label} wide={event.category === 'forms'} {...field} />)}
      </dl>
    </section>}
    {detail?.incident && <details className="system-log-debug system-log-detail-group">
      <summary>ข้อมูลเพิ่มเติมสำหรับ Debug</summary>
      <SystemErrorDebugReport record={detail.incident} />
    </details>}
  </dialog>;
}

type Request = { index: number; cursor: string | null; filters: Filters };
export function SystemLogPage({ onExpired, initialFilters }: { onExpired: () => void; initialFilters?: Filters }) {
  const [request, setRequest] = useState<Request>({ index: 0, cursor: null, filters: initialFilters ?? {} });
  const [pages, setPages] = useState<EventPage[]>([]);
  const [index, setIndex] = useState(0);
  const [busy, setBusy] = useState(true);
  const [failure, setFailure] = useState('');
  const [selected, setSelected] = useState<Event | null>(null);
  const table = useRef<HTMLDivElement>(null);
  const [tableHeight, setTableHeight] = useState(0);
  const { filters } = request;
  const page = pages[index];
  const invalid = filters.from && filters.to && filters.from > filters.to ? 'วันที่เริ่มต้องไม่อยู่หลังวันที่สิ้นสุด'
    : filters.errorCode && !/^[A-Z0-9_]{1,70}$/.test(filters.errorCode) ? 'รหัสเหตุการณ์ใช้ตัวอักษร A–Z ตัวเลข และ _' : '';

  useEffect(() => {
    if (invalid) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      const clean = { ...request.filters, actor: request.filters.actor?.trim() };
      void systemLogService.list(clean, request.cursor, controller.signal).then(data => {
        if (controller.signal.aborted) return;
        setPages(previous => [...previous.slice(0, request.index), data]);
        setIndex(request.index);
      }).catch(error => {
        if (controller.signal.aborted) return;
        if (error instanceof ApiError && error.status === 401) onExpired();
        else setFailure(error instanceof ReportError && error.status === 409 ? 'ชุดข้อมูลหมดอายุ กรุณารีเฟรชประวัติเหตุการณ์'
          : 'ไม่สามารถอ่านประวัติเหตุการณ์ได้ กรุณาลองอีกครั้ง');
      }).finally(() => { if (!controller.signal.aborted) setBusy(false); });
    }, !request.cursor && (request.filters.actor || request.filters.errorCode) ? 300 : 0);
    return () => { controller.abort(); clearTimeout(timer); };
  }, [request, invalid, onExpired]);

  function restart(next: Filters) {
    setPages([]); setIndex(0); setSelected(null); setFailure(''); setBusy(true); setTableHeight(0);
    setRequest({ filters: next, index: 0, cursor: null });
  }
  function change<K extends keyof Filters>(field: K, value: Filters[K]) {
    restart({ ...filters, [field]: value || undefined });
  }
  function nextPage() {
    if (busy || !page?.nextCursor) return;
    setTableHeight(table.current?.offsetHeight ?? 0);
    if (pages[index + 1]) { setIndex(index + 1); return; }
    setBusy(true); setFailure('');
    setRequest({ filters, index: index + 1, cursor: page.nextCursor });
  }
  const unavailable = page?.coverage.some(item => item.state === 'unavailable');
  return <main className="content system-log-page">
    <div className="system-log-intro">
      <div><h1>{pageLabels['system-errors']}</h1><p className="muted">บันทึกเหตุการณ์และกิจกรรมภายในระบบ</p></div>
      <button className="button secondary" type="button" onClick={() => restart(filters)} disabled={busy && !invalid}>
        <RefreshCw size={15} aria-hidden="true" /> รีเฟรช
      </button>
    </div>
    <section className="system-log-panel" aria-label="บันทึกเหตุการณ์">
      <div className="system-log-tabs" role="group" aria-label="ประเภทเหตุการณ์">
        {[undefined, ...categories].map(category => <button className="button secondary" key={category ?? 'all'} type="button"
          aria-pressed={filters.category === category} onClick={() => {
            if (filters.category !== category) restart({ ...filters, category, severity: undefined, errorSource: undefined, errorCode: undefined });
          }}>{category ? categoryNames[category] : 'ทั้งหมด'}</button>)}
      </div>
      {filters.category === 'forms' && page && <p className="muted" role="status">
        {page.formMonitor?.state === 'verified' ? 'ตรวจ metadata แล้ว'
          : page.formMonitor?.state === 'deferred' ? 'รอตรวจ metadata หลังงาน Factory ปัจจุบัน'
            : 'ยังยืนยันสถานะล่าสุดไม่ได้'}
        {page.formMonitor?.observedAt && ' · ยืนยันครั้งล่าสุด ' + fullTime(page.formMonitor.observedAt)}
      </p>}
      <div className="system-log-filters">
        <SystemErrorDatePicker label="วันที่เริ่ม" value={filters.from ?? ''} onChange={value => change('from', value)} />
        <SystemErrorDatePicker label="วันที่สิ้นสุด" value={filters.to ?? ''} onChange={value => change('to', value)} />
        <label className="system-filter-field"><span className="system-filter-label">ผู้ดำเนินการ</span>
          <input type="search" value={filters.actor ?? ''} maxLength={80} placeholder="ค้นหาผู้ดำเนินการ" onChange={event => change('actor', event.target.value)} />
        </label>
        <SystemErrorSelect label="ผลลัพธ์" value={filters.outcome ?? ''} options={outcomeOptions} onChange={value => change('outcome', value as Outcome)} />
        <button className="button secondary" type="button" onClick={() => restart({})}>ล้างตัวกรอง</button>
      </div>
      {filters.category === 'errors' && <div className="system-log-filters system-log-error-filters">
        <SystemErrorSelect label="ระดับความรุนแรง" value={filters.severity ?? ''} options={severityOptions} onChange={value => change('severity', value as Filters['severity'])} />
        <SystemErrorSelect label="แหล่งที่มา" value={filters.errorSource ?? ''} options={sourceOptions} onChange={value => change('errorSource', value as Filters['errorSource'])} />
        <label className="system-filter-field"><span className="system-filter-label">รหัสเหตุการณ์</span>
          <input value={filters.errorCode ?? ''} maxLength={70} onChange={event => change('errorCode', event.target.value.toUpperCase())} />
        </label>
      </div>}
      {invalid && <p className="error" role="alert">{invalid}</p>}
      {failure && <p className="error" role="alert">{failure}</p>}
      <div className="system-log-table-heading"><h2>ประวัติเหตุการณ์</h2><span className="muted">เวลา Asia/Bangkok</span></div>
      <div ref={table} style={tableHeight ? { minHeight: tableHeight } : undefined}
        className="system-log-scroll system-log-timeline" role="region" aria-label="ตารางประวัติเหตุการณ์" tabIndex={0} aria-busy={busy && !invalid ? true : undefined}>
        <table>
          <thead><tr><th scope="col">เวลา</th><th scope="col">ผู้ดำเนินการ</th><th scope="col">เหตุการณ์</th><th scope="col">ผลลัพธ์</th></tr></thead>
          <tbody>
            {page?.items.map(event => <tr key={event.id}>
              <td><time dateTime={event.occurredAt}><span>{date.format(new Date(event.occurredAt))}</span><strong>{time.format(new Date(event.occurredAt))}</strong></time></td>
              <td>{eventActor(event)}</td>
              <td><button className="system-log-event" type="button" onClick={() => setSelected(event)}>{event.labelTh}</button></td>
              <td>{event.source === 'form' ? <FormResult event={event} /> : <Result outcome={event.outcome} />}</td>
            </tr>)}
            {!page?.items.length && <tr><td colSpan={4} className="system-log-empty">
              {invalid ? 'กรุณาตรวจสอบตัวกรอง' : busy ? 'กำลังโหลดประวัติเหตุการณ์…' : failure ? 'ไม่สามารถแสดงประวัติเหตุการณ์'
                : unavailable ? 'ไม่พบรายการจากแหล่งที่อ่านได้' : 'ไม่พบเหตุการณ์ตามเงื่อนไข'}
            </td></tr>}
          </tbody>
        </table>
      </div>
      <div className="system-log-pager">
        <span className="muted" role="status">{busy && !invalid ? 'กำลังโหลด…' : page?.items.length
          ? `แสดง ${index * pageSize + 1}–${index * pageSize + page.items.length} รายการ` : ''}</span>
        <button className="button secondary" type="button" disabled={busy || index === 0}
          onClick={() => { setTableHeight(table.current?.offsetHeight ?? 0); setFailure(''); setIndex(index - 1); }}><ChevronLeft size={15} aria-hidden="true" /> ก่อนหน้า</button>
        <span>หน้า {index + 1}</span>
        <button className="button secondary" type="button" disabled={busy || !page?.nextCursor}
          onClick={nextPage}>ถัดไป <ChevronRight size={15} aria-hidden="true" /></button>
      </div>
      {!!page?.coverage.length && <ul className="system-log-coverage" aria-label="ขอบเขตของบันทึก">
        {page.coverage.map(item => <li key={item.category + item.reason}><strong>{categoryNames[item.category]} · {item.state === 'unavailable' ? 'อ่านไม่ได้' : 'ข้อมูลบางส่วน'}</strong> {item.reason}</li>)}
      </ul>}
    </section>
    {selected && page && <LogDetail key={selected.id} event={selected} snapshot={page.snapshot} onClose={() => setSelected(null)} onExpired={onExpired} />}
  </main>;
}
