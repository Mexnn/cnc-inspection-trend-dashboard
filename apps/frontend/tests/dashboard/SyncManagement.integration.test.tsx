// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { allowedPage } from '../../src/app/App';
import { ApiError } from '../../src/lib/account-service';
import { SyncManagementPage } from '../../src/features/sync-management/SyncManagementPage';
import { FormSyncSummary } from '../../src/features/sync-management/FormSyncSummary';
import { formatSyncTime } from '../../src/features/sync-management/sync-management-time';
import { systemLogService } from '../../src/features/system-log/system-log-service';
import type { EventPage } from '../../../backend/src/modules/system-log/contract';
import type { ConnectivitySnapshot, SyncControlStatus, SyncRun, SyncStage } from '../../src/features/sync-management/sync-management-service';

const snapshot = (revision='initial', automatic=false): SyncControlStatus => ({
  revision, automatic, controlsEnabled: true, canRun: !automatic, effective: automatic ? 'RUNNING' : 'OFF',
  active: null, latest: null, lastAttempt: null, sync1Success: null, sync2Success: null, nextDue: null, directSuccess: null,
  diagnostic: null, schedule: { intervalMs: 900000 },
});
const connected = (): ConnectivitySnapshot => {
  const checkedAt = '2026-12-07T06:00:56.123Z';
  const target = { status: 'CONNECTED', reason: null, checkedAt, freshForMs: 120_000,
    lastConfirmed: { status: 'CONNECTED', checkedAt } } as const;
  return { targets: { factory: target, website: target }, refreshAfterMs: 60_000 };
};
const history = async () => ({ items: [], page: 1, pageSize: 8, total: 0, audit: [] });
beforeEach(() => vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true));
afterEach(() => vi.unstubAllGlobals());

const observedAt = '2026-12-14T08:30:00.000Z';
const verifiedForms: EventPage = {
  snapshot: 'fixture', nextCursor: null, coverage: [], latestFormChanged: false, items: [],
  formMonitor: { state: 'verified', observedAt, attemptedAt: observedAt, source: 'metadata', reason: null },
};
const pendingForm: EventPage['items'][number] = {
  id: 'fixture', category: 'forms', source: 'form', occurredAt: observedAt, labelTh: 'Form',
  actionCode: 'FACTORY_FORM_CHANGED', actor: { kind: 'system', id: null, displayName: null }, outcome: 'unknown', formStation: 'ARM',
};

test('indicates a confirmed unchanged round and keeps older pending changes visible until resolved', async () => {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const open = vi.fn();
  const result = { ...verifiedForms, items: [pendingForm] };
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  const list = vi.spyOn(systemLogService, 'list').mockResolvedValueOnce(result)
    .mockResolvedValueOnce({ ...result, items: [] }).mockResolvedValue({
      ...result, items: [], formMonitor: { ...result.formMonitor!, state: 'stale' },
    });
  vi.useFakeTimers();
  try {
    await act(async () => root.render(<FormSyncSummary onOpenLog={open} onExpired={vi.fn()} />));
    expect(list).toHaveBeenCalledWith({ category: 'forms', outcome: 'unknown' }, null, expect.any(AbortSignal));
    expect(host.querySelector('h2')?.textContent).toContain('ตรวจสอบตารางและคอลัมน์');
    expect(host.querySelector('[role="status"]')?.textContent).toBe('ไม่พบการเปลี่ยนแปลง');
    expect(host.textContent).toContain('ทุก 15 นาที');
    expect(host.textContent).toContain('ตรวจล่าสุด');
    expect(host.querySelector('time')?.textContent).toBe(formatSyncTime(observedAt));
    expect(host.textContent).toContain('ARM · รอระบบซิงค์ยืนยันว่าอ่านข้อมูลได้');
    expect(host.querySelector('button')?.textContent).toBe('ดูรายการรอยืนยัน');
    host.querySelector('button')!.click();
    expect(open).toHaveBeenLastCalledWith(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(59_999); });
    expect(list).toHaveBeenCalledTimes(1);
    visibility.mockReturnValue('hidden');
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(list).toHaveBeenCalledTimes(1);
    visibility.mockReturnValue('visible');
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(host.textContent).not.toContain('รอระบบซิงค์ยืนยัน');
    expect(host.querySelector('button')?.textContent).toBe('ดูประวัติการเปลี่ยนแปลง');
    host.querySelector('button')!.click();
    expect(open).toHaveBeenLastCalledWith(false);
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(host.textContent).toContain('ยังยืนยันผลตรวจล่าสุดไม่ได้');
    expect(host.textContent).toContain('ตรวจล่าสุดที่ยืนยันได้');
    expect(host.querySelector('time')?.textContent).toBe(formatSyncTime(observedAt));
    expect(list).toHaveBeenCalledTimes(3);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.useRealTimers();
    visibility.mockRestore();
    list.mockRestore();
  }
});

test.each([
  { name: 'changed', data: { latestFormChanged: true }, title: 'พบการเปลี่ยนแปลง', tone: 'warning', time: 'latest' },
  { name: 'missing change flag', data: { latestFormChanged: undefined }, time: 'previous' },
  { name: 'missing monitor', data: { formMonitor: null } },
  { name: 'missing time', data: { formMonitor: { ...verifiedForms.formMonitor!, observedAt: null } } },
  { name: 'invalid time', data: { formMonitor: { ...verifiedForms.formMonitor!, observedAt: 'invalid' } } },
  { name: 'waiting', data: { formMonitor: { ...verifiedForms.formMonitor!, state: 'waiting', observedAt: null } }, title: 'รอผลตรวจครั้งแรก' },
  { name: 'deferred', data: { formMonitor: { ...verifiedForms.formMonitor!, state: 'deferred' } }, title: 'รอการตรวจสอบ', time: 'previous' },
  { name: 'unavailable coverage', data: { coverage: [{ category: 'forms', state: 'unavailable', reason: 'fixture' }] }, time: 'previous', incomplete: true },
  { name: 'partial coverage with pending', data: { coverage: [{ category: 'forms', state: 'partial', reason: 'fixture' }], items: [pendingForm] }, time: 'previous', pending: true },
  { name: 'cursor with pending', data: { items: [pendingForm], nextCursor: 'next' }, title: 'ไม่พบการเปลี่ยนแปลง', tone: 'success', time: 'latest', pending: true },
  { name: 'cursor without known pending', data: { nextCursor: 'next' }, title: 'ไม่พบการเปลี่ยนแปลง', tone: 'success', time: 'latest', incomplete: true },
] satisfies { name: string; data: Partial<EventPage>; title?: string; tone?: string; time?: string; pending?: boolean; incomplete?: boolean }[])(
  'renders the monitor evidence accurately for $name',
  async ({ data, title = 'ยังยืนยันผลตรวจล่าสุดไม่ได้', tone = 'neutral', time, pending = false, incomplete = false }) => {
    const host = document.createElement('div');
    const root = createRoot(host);
    const onOpenLog = vi.fn();
    const list = vi.spyOn(systemLogService, 'list').mockResolvedValue({ ...verifiedForms, ...data });
    try {
      await act(async () => root.render(<FormSyncSummary onOpenLog={onOpenLog} onExpired={vi.fn()} />));
      const status = host.querySelector('[role="status"]');
      expect(status?.textContent).toBe(title);
      expect(status?.getAttribute('data-tone')).toBe(tone);
      expect(host.querySelector('time')?.getAttribute('datetime')).toBe(time ? observedAt : undefined);
      expect(host.textContent?.includes('ตรวจล่าสุดที่ยืนยันได้')).toBe(time === 'previous');
      expect(host.textContent?.includes('ยังยืนยันรายการรอยืนยันไม่ได้')).toBe(incomplete);
      expect(host.textContent).not.toContain('ARM');
      expect(Boolean(host.querySelector('.sync-form-summary-pending'))).toBe(pending);
      const action = host.querySelector('button')!;
      expect(action.textContent).toBe(pending ? 'ดูรายการรอยืนยัน' : 'ดูประวัติการเปลี่ยนแปลง');
      action.click();
      expect(onOpenLog).toHaveBeenCalledWith(pending);
      expect(list).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => root.unmount());
      list.mockRestore();
    }
  },
);

test('shows initial monitor loading and an unconfirmed result on error, then cancels polling on expiry', async () => {
  vi.useFakeTimers();
  const host = document.createElement('div');
  const view = createRoot(host);
  const onExpired = vi.fn();
  let fail!: (reason: Error) => void;
  const list = vi.spyOn(systemLogService, 'list')
    .mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }))
    .mockRejectedValue(new ApiError(401, 'UNAUTHENTICATED'));
  try {
    await act(async () => view.render(<FormSyncSummary onOpenLog={vi.fn()} onExpired={onExpired} />));
    expect(host.querySelector('[role="status"]')?.textContent).toBe('กำลังโหลดผลตรวจ');
    await act(async () => fail(new TypeError('fixture network error')));
    expect(host.querySelector('[role="status"]')?.textContent).toBe('ยังยืนยันผลตรวจล่าสุดไม่ได้');
    expect(onExpired).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(onExpired).toHaveBeenCalledOnce();
    expect(list.mock.lastCall?.[2]?.aborted).toBe(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(list).toHaveBeenCalledTimes(2);
  } finally {
    await act(async () => view.unmount());
    expect(vi.getTimerCount()).toBe(0);
    list.mockRestore();
    vi.useRealTimers();
  }
});

test('paginates history eight at a time and reserves space during loading and on the short last page', async () => {
  const runs: SyncRun[] = Array.from({ length: 17 }, (_, index) => ({
    id: `run-${index}`, trigger: 'AUTO', actor: null, phase: 'DONE', outcome: 'COMPLETE',
    startedAt: '2026-12-07T06:00:00.000Z', endedAt: '2026-12-07T06:01:00.000Z',
    error: null, sync1: null, sync2: null, direct: null,
  }));
  let release!: () => void;
  const service = {
    status: vi.fn(async () => snapshot()), change: vi.fn(),
    history: vi.fn(async (page: number) => {
      if (page === 2) await new Promise<void>(resolve => { release = resolve; });
      return { items: runs.slice((page - 1) * 8, page * 8), page, pageSize: 8, total: runs.length,
        audit: [{ at: '2026-12-07T06:00:00.000Z', actor: '1', automatic: true }] };
    }),
  };
  const view = await mountOffControl(service);
  const body = view.host.querySelector<HTMLElement>('.sync-history-body')!;
  Object.defineProperty(body, 'offsetHeight', { value: 512 });
  const nav = () => view.host.querySelector<HTMLElement>('[aria-label="หน้าประวัติการซิงค์"]')!;
  const button = (label: string) => [...nav().querySelectorAll('button')].find(item => item.textContent?.includes(label))!;
  try {
    expect(view.host.querySelectorAll('.sync-history li')).toHaveLength(8);
    expect(view.host.textContent).not.toContain('ประวัติการเปิด-ปิดซิงค์อัตโนมัติ');
    expect(view.host.textContent).toContain('แสดง 1–8 จากทั้งหมด 17 รายการ');
    expect(button('ก่อนหน้า').disabled).toBe(true);
    await act(async () => nav().querySelector<HTMLButtonElement>('[aria-label="หน้าที่ 1"]')!.click());
    expect(service.history).toHaveBeenCalledTimes(1);
    await act(async () => button('ถัดไป').click());
    expect(view.host.querySelectorAll('.sync-history li')).toHaveLength(0);
    expect(body.style.minHeight).toBe('512px');
    expect(view.host.textContent).toContain('กำลังโหลดประวัติการซิงค์');
    expect(button('ถัดไป').disabled).toBe(true);
    await act(async () => release());
    expect(view.host.querySelectorAll('.sync-history li')).toHaveLength(8);
    expect(view.host.textContent).toContain('แสดง 9–16 จากทั้งหมด 17 รายการ');
    expect(nav().querySelector('[aria-current="page"]')?.textContent).toBe('2');
    await act(async () => button('ถัดไป').click());
    expect(view.host.querySelectorAll('.sync-history li')).toHaveLength(1);
    expect(body.style.minHeight).toBe('512px');
    expect(view.host.textContent).toContain('แสดง 17–17 จากทั้งหมด 17 รายการ');
    expect(button('ถัดไป').disabled).toBe(true);
    await act(async () => view.host.querySelector<HTMLButtonElement>('.sync-history button')!.click());
    expect(view.host.textContent).toContain('ผลการซิงค์จากประวัติ');
    expect(view.host.querySelector('.sync-manual-run')?.getAttribute('aria-busy')).toBe('false');
    await act(async () => nav().querySelector<HTMLButtonElement>('[aria-label="หน้าที่ 1"]')!.click());
    expect(view.host.textContent).toContain('แสดง 1–8 จากทั้งหมด 17 รายการ');
    expect(service.change).not.toHaveBeenCalled();
  } finally { await view.unmount(); }
});

test('limits the navigation to Admin and opening the page only reads status, history and connectivity', async () => {
  expect(allowedPage('sync-management', 'viewer')).toBe('live');
  expect(allowedPage('sync-management', 'admin')).toBe('sync-management');
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const status: SyncControlStatus = {
    revision: '0e19f499-3e00-4eb4-8b54-bab04dad13bf', automatic: false, controlsEnabled: true, canRun: true, effective: 'OFF',
    active: null, latest: null, lastAttempt: null, sync1Success: null, sync2Success: null, nextDue: null, directSuccess: null,
    diagnostic: null, schedule: { intervalMs: 900000 },
  };
  const service = {
    connectivity: vi.fn(async () => connected()),
    status: vi.fn(async () => status),
    history: vi.fn(async () => ({ items: [], page: 1, pageSize: 20, total: 0, audit: [] })),
    change: vi.fn(async () => ({ status, runId: '562fdff3-cf0a-49b3-b1b9-56a3c01c9e40' })),
  };
  const onExpired = vi.fn();
  try {
    await act(async () => root.render(<SyncManagementPage service={service} onExpired={onExpired} />));
    expect(service.status).toHaveBeenCalledOnce();
    expect(service.history).toHaveBeenCalledOnce();
    expect(service.connectivity).toHaveBeenCalledOnce();
    expect(service.change).not.toHaveBeenCalled();
    expect(host.querySelector('[role="switch"][aria-checked="false"]')?.textContent).toBe('ปิดอยู่');
    expect(host.querySelector('[data-state="IDLE"][data-tone="success"]')).not.toBeNull();
    const buttons = [...host.querySelectorAll('button')];
    const run = buttons.find(button => button.textContent?.includes('ซิงค์ข้อมูลทันที'));
    expect(run?.disabled).toBe(false);
    await act(async () => { run?.click(); });
    expect(service.change).toHaveBeenCalledOnce();
    expect(service.change).toHaveBeenCalledWith(status.revision, null, expect.any(AbortSignal));
    expect(host.textContent).toContain('รับคำขอซิงค์ข้อมูลแล้ว');
    expect(host.textContent).not.toContain('562fdff3-cf0a-49b3-b1b9-56a3c01c9e40');
    status.controlsEnabled = false;
    await act(async () => root.render(<SyncManagementPage service={{ ...service }} onExpired={onExpired} />));
    expect(run?.disabled).toBe(true);
    expect(host.querySelector('[data-state="IDLE"][data-tone="success"]')).toBeNull();
    expect(host.querySelector<HTMLButtonElement>('[role="switch"]')?.disabled).toBe(true);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

async function mountOffControl(service: Omit<NonNullable<Parameters<typeof SyncManagementPage>[0]['service']>, 'connectivity'>) {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const onExpired = vi.fn();
  await act(async () => root.render(<SyncManagementPage service={{ connectivity: async () => connected(), ...service }} onExpired={onExpired} />));
  return {
    host, onExpired,
    button: host.querySelector<HTMLButtonElement>('[role="switch"]')!,
    async unmount() { await act(async () => root.unmount()); host.remove(); },
  };
}

test('shows current and historical stage results and keeps internal counters and run IDs out of view', async () => {
  const at='2026-12-07T06:00:00.000Z';
  const stage:SyncStage={status:'COMPLETE',attempt:at,success:at,elapsedMs:1450,error:null,stations:[{
    station:'BOOM',scanned:12,persisted:9,insert:3,update:1,skip:5,excluded:3,deleteIneligible:1,held:1,reasons:{MODEL_MISSING:3},
  }, {station:'ARM',scanned:8,persisted:null,insert:0,update:2,skip:7,excluded:0,deleteIneligible:0,held:0,reasons:{}}]};
  const active:SyncRun={id:'active',trigger:'AUTO',actor:null,phase:'DIRECT',outcome:'RUNNING',startedAt:at,
    endedAt:null,error:null,sync1:null,sync2:null,direct:null};
  const partial:SyncRun={...active,id:'partial',phase:'DONE',outcome:'PARTIAL',endedAt:at,direct:undefined,sync1:stage,
    sync2:{...stage,status:'FAILED',success:null,error:'SYNC_FIXTURE_FAILED'}};
  const unconfirmed:SyncRun={...partial,id:'unconfirmed',outcome:'FAILED',sync2:{...stage,status:'UNCONFIRMED',success:null}};
  const completed:SyncRun={...active,id:'direct',trigger:'MANUAL',phase:'DONE',outcome:'COMPLETE',endedAt:at,direct:stage};
  const held:SyncRun={...completed,id:'held',outcome:'FAILED',error:'SYNC2_UNRESOLVED_DESTINATION_ROWS',direct:{
    ...stage,status:'FAILED',success:null,error:'SYNC2_UNRESOLVED_DESTINATION_ROWS',
    stations:[{...stage.stations[0],persisted:null,insert:0,update:0,skip:0,holdReasons:{SOURCE_KEY_MISSING:1}}],
  }};
  const service={
    status:vi.fn().mockResolvedValue({...snapshot(),active,latest:completed,effective:'RUNNING',canRun:false}),
    history:vi.fn().mockResolvedValue({items:[partial,unconfirmed,completed,held],total:4,page:1,pageSize:8,audit:[]}),
    change:vi.fn(),
  };
  const page=await mountOffControl(service);
  try {
    expect(page.button.getAttribute('aria-checked')).toBe('false');
    expect(page.button.disabled).toBe(false);
    expect(page.host.querySelector('.sync-stage [data-state="RUNNING"][data-tone="progress"]')).not.toBeNull();
    expect(page.host.querySelectorAll('.sync-stage')).toHaveLength(1);
    expect(page.host.textContent).toContain('รอบที่รับไว้ยังดำเนินต่อ');
    expect(page.host.querySelector('.sync-manual-run[aria-busy="true"]')?.textContent).toBe('กำลังซิงค์ข้อมูล…');
    expect(page.host.textContent).toContain('ทุก 15 นาที');
    expect(page.host.textContent).not.toContain('ไม่ผ่านเงื่อนไข');
    expect(page.host.textContent).not.toMatch(/ลบตามเงื่อนไข|พักไว้|MODEL_MISSING/);
    function expectTable(table: HTMLTableElement, source: string, destination: string) {
      const cells = (selector: string) => [...table.querySelectorAll(selector)].map(cell => cell.textContent);
      expect(cells('thead th')).toEqual(['สถานี', source, destination, 'เพิ่มใหม่', 'แก้ไขข้อมูล', 'ข้อมูลเดิม']);
      expect(cells('tbody tr:first-child > *')).toEqual(['BOOM', '12', '9', '3', '1', '5']);
      expect(cells('tbody tr:last-child > *')).toEqual(['ARM', '8', '—', '0', '2', '7']);
      expect(cells('tfoot tr > *')).toEqual(['รวม', '20', '—', '3', '3', '12']);
      expect(document.getElementById(table.getAttribute('aria-describedby')!)?.textContent).toContain('หลายเวอร์ชันของรถคันเดียว');
    }
    const items=page.host.querySelectorAll<HTMLButtonElement>('.sync-history button');
    const tables = () => page.host.querySelectorAll<HTMLTableElement>('.sync-stage table');
    await act(async()=>items[0].click());
    expect(page.host.textContent).toContain('ผลการซิงค์จากประวัติ');
    expect(page.host.querySelector('.sync-manual-run[aria-busy="true"]')?.textContent).toBe('กำลังซิงค์ข้อมูล…');
    expect(page.host.querySelector('[data-state="PARTIAL"][data-tone="warning"]')).not.toBeNull();
    expect(page.host.querySelector('.sync-stage [data-state="FAILED"][data-tone="failure"]')).not.toBeNull();
    expectTable(tables()[0], 'ข้อมูลจากโรงงาน', 'ข้อมูลในฐานกลาง');
    expectTable(tables()[1], 'ข้อมูลจากฐานกลาง', 'ข้อมูลในเว็บไซต์');
    expect(page.host.textContent).toContain('ระงับการเปลี่ยนแปลงรายการที่เกี่ยวข้อง');
    expect(page.host.querySelectorAll('.sync-connectivity [data-tone="success"]')).toHaveLength(2);
    await act(async()=>items[1].click());
    expect(page.host.querySelector('.sync-stage [data-state="UNCONFIRMED"][data-tone="warning"]')).not.toBeNull();
    await act(async()=>items[2].click());
    expect(tables()).toHaveLength(1);
    expectTable(tables()[0], 'ข้อมูลจากโรงงาน', 'ข้อมูลในเว็บไซต์');
    expect(page.host.textContent).toContain('สั่งโดย Admin');
    await act(async()=>items[3].click());
    expect(page.host.textContent).toContain('หยุดการบันทึกข้อมูลของขั้นนี้');
    expect(page.host.textContent).toContain('BOOM · พัก 1 ใบ');
    expect(page.host.textContent).toContain('พบใบในเว็บ แต่ไม่พบเลขใบเดียวกันในข้อมูลต้นทางรอบนี้ (1 ใบ)');
    expect(page.host.textContent).not.toMatch(/MODEL_MISSING|SOURCE_KEY_MISSING/);
    const latest = [...page.host.querySelectorAll('button')].find(button => button.textContent === 'กลับไปรอบล่าสุด')!;
    await act(async()=>latest.click());
    expect(page.host.textContent).toContain('ผลการซิงค์รอบล่าสุด');
    expect(tables()).toHaveLength(0);
    expect(service.change).not.toHaveBeenCalled();
  } finally { await page.unmount(); }
});

test.each([
  { next: null, worker: 'ไม่สามารถติดต่อบริการซิงค์' },
  { next: { ...snapshot('unavailable', true), effective: 'UNAVAILABLE' as const }, worker: 'ไม่สามารถติดต่อบริการซิงค์' },
])('keeps the switch neutral while loading and when status is unavailable ($next)', async ({ next, worker }) => {
  let resolveStatus!: (status: SyncControlStatus | null) => void;
  const service = {
    status: vi.fn(() => new Promise<SyncControlStatus | null>(resolve => { resolveStatus = resolve; })),
    history: vi.fn(history),
    change: vi.fn(),
  };
  const page = await mountOffControl(service);
  const control = () => page.host.querySelector<HTMLButtonElement>('.sync-automatic-switch')!;
  try {
    expect(control().textContent).toBe('กำลังโหลด');
    expect(control().disabled).toBe(true);
    expect(control().hasAttribute('aria-checked')).toBe(false);
    expect(control().querySelector('.sync-switch-thumb')).toBeNull();
    await act(async () => resolveStatus(next));
    expect(control().textContent).toBe('ยังยืนยันสถานะไม่ได้');
    expect(control().disabled).toBe(true);
    expect(control().hasAttribute('aria-checked')).toBe(false);
    expect(page.host.querySelector('.sync-manual-run[aria-busy="false"]')?.textContent).toBe('ซิงค์ข้อมูลทันที');
    expect(page.host.textContent).toContain(worker);
    expect(service.change).not.toHaveBeenCalled();
  } finally { await page.unmount(); }
});

test('keeps OFF during an ON request and shows ON only after the server confirms it', async () => {
  let resolveChange!: (result: { status: SyncControlStatus; runId: null }) => void;
  const on = { ...snapshot('confirmed-on', true), effective: 'IDLE' as const, canRun: true };
  const status = vi.fn().mockResolvedValueOnce(snapshot()).mockResolvedValue(on);
  const service = {
    status, history: vi.fn(history),
    change: vi.fn(() => new Promise<{ status: SyncControlStatus; runId: null }>(resolve => { resolveChange = resolve; })),
  };
  const page = await mountOffControl(service);
  try {
    await act(async () => page.button.click());
    expect(page.button.getAttribute('aria-checked')).toBe('false');
    expect(page.button.textContent).toBe('ปิดอยู่');
    expect(page.button.disabled).toBe(true);
    expect(page.host.textContent).toContain('กำลังส่งคำขอ');
    expect(page.host.querySelector('.sync-manual-run[aria-busy="false"]')?.textContent).toBe('ซิงค์ข้อมูลทันที');
    await act(async () => resolveChange({ status: on, runId: null }));
    expect(page.button.getAttribute('aria-checked')).toBe('true');
    expect(page.button.textContent).toBe('เปิดอยู่');
    expect(page.button.disabled).toBe(false);
    expect(page.button.querySelector('.sync-switch-thumb .lucide-check')).not.toBeNull();
    expect(service.change).toHaveBeenCalledWith('initial', true, expect.any(AbortSignal));
  } finally { await page.unmount(); }
});

test.each([null, new ApiError(409, 'SYNC_BUSY'), new TypeError('lost response'), new ApiError(401, 'UNAUTHENTICATED')])(
  'locks manual sending until the actual request settles (%s)',
  async error => {
    const status = snapshot();
    let settle!: () => void;
    const service = {
      status: vi.fn(async () => status),
      history: vi.fn(history),
      change: vi.fn(() => new Promise<{ status: SyncControlStatus; runId: string }>((resolve, reject) => {
        settle = () => error ? reject(error) : resolve({ status, runId: 'accepted' });
      })),
    };
    const page = await mountOffControl(service);
    const manual = page.host.querySelector<HTMLButtonElement>('.sync-manual-run')!;
    try {
      await act(async () => { manual.click(); manual.click(); });
      expect(service.change).toHaveBeenCalledTimes(1);
      expect(service.change).toHaveBeenCalledWith(status.revision, null, expect.any(AbortSignal));
      expect(manual.disabled).toBe(true);
      expect(manual.getAttribute('aria-busy')).toBe('true');
      expect(manual.textContent).toBe('กำลังส่งคำขอ…');
      await act(async () => settle());
      expect(manual.getAttribute('aria-busy')).toBe('false');
      expect(manual.textContent).toBe('ซิงค์ข้อมูลทันที');
      const expired = error instanceof ApiError && error.status === 401;
      expect(manual.disabled).toBe(expired);
      expect(page.onExpired).toHaveBeenCalledTimes(expired ? 1 : 0);
      expect(page.host.textContent?.includes('รับคำขอซิงค์ข้อมูลแล้ว')).toBe(!error);
      expect(page.host.querySelector('.sync-stage [data-state="COMPLETE"]')).toBeNull();
    } finally { await page.unmount(); }
  },
);

test('stops showing a current run when its status can no longer be confirmed', async () => {
  vi.useFakeTimers();
  const page = await mountOffControl({
    status: vi.fn().mockResolvedValueOnce({ ...snapshot(), effective: 'RUNNING', canRun: false })
      .mockRejectedValue(new TypeError('offline')),
    history: vi.fn(history),
    change: vi.fn(),
  });
  const manual = page.host.querySelector<HTMLButtonElement>('.sync-manual-run')!;
  try {
    expect(manual.getAttribute('aria-busy')).toBe('true');
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(manual.disabled).toBe(true);
    expect(manual.getAttribute('aria-busy')).toBe('false');
    expect(manual.textContent).toBe('ซิงค์ข้อมูลทันที');
  } finally {
    await page.unmount();
    vi.useRealTimers();
  }
});

test('failed ON and failed refresh identify the last confirmed setting without claiming success', async () => {
  const service = {
    status: vi.fn().mockResolvedValueOnce(snapshot()).mockRejectedValue(new TypeError('poll failed')),
    history: vi.fn(history),
    change: vi.fn().mockRejectedValue(new TypeError('lost response')),
  };
  const page = await mountOffControl(service);
  try {
    await act(async () => page.button.click());
    expect(page.button.getAttribute('aria-checked')).toBe('false');
    expect(page.button.disabled).toBe(true);
    expect(page.host.textContent).toContain('แสดงสถานะอัตโนมัติล่าสุดที่ยืนยันได้');
    expect(page.host.textContent).toContain('ยืนยันผลคำขอไม่ได้');
    expect(page.host.textContent).toContain('โหลดสถานะการซิงค์ไม่สำเร็จ');
    expect(page.host.textContent).not.toContain('บันทึกการตั้งค่าแล้ว');
  } finally { await page.unmount(); }
});

test.each([null, { ...snapshot('unavailable', true), effective: 'UNAVAILABLE' as const }, new TypeError('offline')])(
  'holds a lost ON request through deferred and unavailable confirmation (%s)',
  async (unavailable) => {
    vi.useFakeTimers();
    let resolvePoll!: (status: SyncControlStatus | null) => void;
    let rejectPoll!: (reason: unknown) => void;
    const service = {
      status: vi.fn().mockResolvedValueOnce(snapshot())
        .mockImplementationOnce(() => new Promise<SyncControlStatus | null>((resolve, reject) => {
          resolvePoll = resolve;
          rejectPoll = reject;
        })).mockResolvedValue(snapshot('fresh-opposite')),
      history: vi.fn(history),
      change: vi.fn().mockRejectedValue(new TypeError('lost response')),
    };
    const page = await mountOffControl(service);
    try {
      await act(async () => { page.button.click(); page.button.click(); });
      expect(page.button.disabled).toBe(true);
      expect(page.button.getAttribute('aria-checked')).toBe('false');
      await act(async () => {
        if (unavailable instanceof Error) rejectPoll(unavailable);
        else resolvePoll(unavailable);
      });
      expect(page.button.disabled).toBe(true);
      expect(page.button.getAttribute('aria-checked')).toBe('false');
      await act(async () => { page.button.click(); });
      expect(service.change).toHaveBeenCalledTimes(1);
      await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
      expect(page.button.disabled).toBe(false);
      expect(page.host.textContent).toContain('สถานะล่าสุดไม่ตรงกับคำขอ');
      expect(service.change).toHaveBeenCalledTimes(1);
    } finally {
      await page.unmount();
      vi.useRealTimers();
    }
  },
);

test('explicit OFF refreshes the status and retries a single stale revision with the same intent', async () => {
  const confirmed = snapshot('confirmed');
  const service = {
    status: vi.fn<(signal: AbortSignal) => Promise<SyncControlStatus | null>>()
      .mockResolvedValueOnce(snapshot('rendered', true))
      .mockResolvedValueOnce(snapshot('fresh', true))
      .mockResolvedValueOnce(snapshot('accepted-auto', true))
      .mockResolvedValue(confirmed),
    history: vi.fn(history),
    change: vi.fn().mockRejectedValueOnce(new ApiError(409, 'SYNC_STALE')).mockResolvedValueOnce({ status: confirmed, runId: null }),
  };
  const page = await mountOffControl(service);
  try {
    await act(async () => { page.button.click(); page.button.click(); });
    expect(service.change.mock.calls.map(call => call.slice(0, 2))).toEqual([['fresh', false], ['accepted-auto', false]]);
    expect(page.host.textContent).toContain('ยืนยันปิดการซิงค์อัตโนมัติแล้ว');
    expect(page.button.getAttribute('aria-checked')).toBe('false');
  } finally { await page.unmount(); }
});

test('leaving Sync Management cancels the pending OFF flow before a stale response can be retried', async () => {
  let rejectChange!: (error: unknown) => void;
  const service = {
    status: vi.fn().mockResolvedValueOnce(snapshot('rendered', true)).mockResolvedValue(snapshot('fresh', true)),
    history: vi.fn(history),
    change: vi.fn(() => new Promise<never>((_, reject) => { rejectChange = reject; })),
  };
  const page = await mountOffControl(service);
  await act(async () => { page.button.click(); });
  expect(page.button.disabled).toBe(true);
  expect(page.host.textContent).toContain('กำลังปิดการซิงค์อัตโนมัติ');
  await page.unmount();
  await act(async () => { rejectChange(new ApiError(409, 'SYNC_STALE')); });
  expect(service.change).toHaveBeenCalledTimes(1);
});

test('explicit OFF already confirmed by latest status performs no mutation', async () => {
  const service = {
    status: vi.fn().mockResolvedValueOnce(snapshot('rendered', true)).mockResolvedValue(snapshot('already-off')),
    history: vi.fn(history),
    change: vi.fn(),
  };
  const page = await mountOffControl(service);
  try {
    await act(async () => { page.button.click(); });
    expect(service.change).not.toHaveBeenCalled();
    expect(page.host.textContent).toContain('ยืนยันปิดการซิงค์อัตโนมัติแล้ว');
  } finally { await page.unmount(); }
});

test.each([
  { name: 'second stale', error: new ApiError(409, 'SYNC_STALE'), attempts: 2, expired: false },
  { name: 'unrelated conflict', error: new ApiError(409, 'SYNC_BUSY'), attempts: 1, expired: false },
  { name: 'lost response', error: new TypeError('transport error'), attempts: 1, expired: false },
  { name: 'session expired', error: new ApiError(401, 'UNAUTHENTICATED'), attempts: 1, expired: true },
])('explicit OFF stops on $name', async ({ error, attempts, expired }) => {
  const service = {
    status: vi.fn().mockResolvedValueOnce(snapshot('rendered', true))
      .mockResolvedValueOnce(snapshot('fresh', true)).mockResolvedValue(snapshot('rotated', true)),
    history: vi.fn(history),
    change: vi.fn().mockRejectedValue(error),
  };
  const page = await mountOffControl(service);
  try {
    await act(async () => { page.button.click(); });
    expect(service.change).toHaveBeenCalledTimes(attempts);
    expect(service.change.mock.calls.every(call => call[1] === false)).toBe(true);
    expect(page.onExpired).toHaveBeenCalledTimes(expired ? 1 : 0);
    expect(page.host.textContent).toContain(expired
      ? 'ยังยืนยันการปิดซิงค์อัตโนมัติไม่ได้' : 'สถานะล่าสุดไม่ตรงกับคำขอ');
    expect(page.button.disabled).toBe(expired);
  } finally { await page.unmount(); }
});

test('keeps the offending station visible on an unchanged scan', async () => {
  const host = document.createElement('div');
  const root = createRoot(host);
  const list = vi.spyOn(systemLogService, 'list').mockResolvedValue({ ...verifiedForms, blockedStations: ['ARM'] });
  try {
    await act(async () => root.render(<FormSyncSummary onExpired={vi.fn()} onOpenLog={vi.fn()} />));
    expect(host.textContent).toContain('ARM · ซิงก์ติดปัญหา');
  } finally { await act(async () => root.unmount()); list.mockRestore(); }
});
