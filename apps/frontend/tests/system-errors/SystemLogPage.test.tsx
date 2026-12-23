// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Event, EventDetail, EventPage } from '../../../backend/src/modules/system-log/contract';
import { SystemLogPage } from '../../src/features/system-log/SystemLogPage';
import { systemLogService } from '../../src/features/system-log/system-log-service';
import { ApiError } from '../../src/lib/account-service';
import { ReportError } from '../../src/features/system-errors/system-error-service';

const host = document.createElement('div');
const event: Event = {
  id: 'event', occurredAt: '2026-12-09T17:00:01.123456Z', category: 'auth', source: 'activity',
  actor: { kind: 'unknown', id: null, displayName: null }, outcome: 'failure',
  actionCode: 'LOGIN_FAILED', labelTh: 'เข้าสู่ระบบไม่สำเร็จ',
};
const first: EventPage = {
  items: Array.from({ length: 15 }, (_, i) => ({ ...event, id: 'event' + i })), snapshot: 'first',
  nextCursor: 'cursor', coverage: [{ category: 'auth', state: 'partial', reason: 'ข้อมูลผู้ดำเนินการบางรายการขาดหาย' }],
};
const button = (label: string) => [...host.querySelectorAll('button')].find(el => el.textContent?.trim() === label)!;
const onExpired = vi.fn();
let root: ReturnType<typeof createRoot>;
const dialogMethods = {
  showModal(this: HTMLDialogElement) { this.open = true; },
  close(this: HTMLDialogElement) { this.open = false; },
};
const missingDialogMethods = Object.entries(dialogMethods).filter(([name]) => !(name in HTMLDialogElement.prototype));

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  document.body.appendChild(host);
  root = createRoot(host);
  for (const [name, value] of missingDialogMethods) Object.defineProperty(HTMLDialogElement.prototype, name, { value, configurable: true });
  vi.useFakeTimers();
});
afterEach(async () => {
  await act(async () => root.unmount());
  for (const [name] of missingDialogMethods) Reflect.deleteProperty(HTMLDialogElement.prototype, name);
  host.remove();
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
const flush = () => act(async () => { await vi.advanceTimersByTimeAsync(0); });
const mount = () => act(async () => root.render(<SystemLogPage onExpired={onExpired} />));

async function openDetail(detail: EventDetail) {
  vi.spyOn(systemLogService, 'list').mockResolvedValue({ ...first, items: [detail] });
  vi.spyOn(systemLogService, 'detail').mockResolvedValue(detail);
  await mount();
  await flush();
  const trigger = button(detail.labelTh);
  trigger.focus();
  await act(async () => trigger.click());
  return { dialog: host.querySelector('dialog')!, trigger };
}

it.each([
  { stages: ['Direct'], destinations: [['ข้อมูลจากโรงงาน', 'ข้อมูลในเว็บไซต์']] },
  { stages: ['Sync 1', 'Sync 2'], destinations: [['ข้อมูลจากโรงงาน', 'ข้อมูลในฐานกลาง'], ['ข้อมูลจากฐานกลาง', 'ข้อมูลในเว็บไซต์']] },
] as const)('groups Sync details and renders only actual stages ($stages)', async ({ stages, destinations }) => {
  const { dialog, trigger } = await openDetail({
    ...event, category: 'sync', source: 'archive', outcome: 'success', labelTh: 'ซิงค์ข้อมูลอัตโนมัติ',
    reference: 'f3412ce6-ce5d-40e2-b3d0-48103205d778',
    fields: [
      { label: 'เวลาเริ่ม', value: '2026-12-09T17:00:00.000Z' },
      { label: 'เวลาสิ้นสุด', value: '2026-12-09T17:00:08.125Z' },
      { label: 'ระยะเวลา (วินาที)', value: '8.125' },
      { label: 'ต้นทาง → ปลายทาง', value: 'ฐานข้อมูลโรงงาน → ฐานข้อมูลเว็บไซต์' },
      { label: 'รหัสผลการซิงค์', value: 'SYNC_DETAIL' },
    ],
    stations: stages.map(stage => ({ stage, station: 'ARM', scanned: 27, persisted: null, inserted: 3, updated: 2, skipped: 19, held: 3 })),
  });
  expect(dialog.open).toBe(true);
  expect(dialog.getAttribute('closedby')).toBe('any');
  expect(dialog.querySelector('header button')).toBeNull();
  expect(dialog.querySelector('h2')).toBe(document.activeElement);
  for (const text of ['ข้อมูลทั่วไป', 'ช่วงเวลาการทำงาน', 'ใช้เวลา (วินาที)', '8.125', 'เส้นทางการซิงค์', 'สรุปผลรายสถานี',
    'ที่มาของบันทึก', 'เลขอ้างอิงเหตุการณ์', '10/12/2026 00:00:00', 'Asia/Bangkok', 'SYNC_DETAIL']) {
    expect(dialog.textContent).toContain(text);
  }
  expect(dialog.querySelectorAll('table')).toHaveLength(stages.length);
  [...dialog.querySelectorAll('table')].forEach((table, index) => {
    expect(table.closest('[role=region]')?.getAttribute('aria-label')).toContain(stages[index]);
    expect([...table.querySelectorAll('thead th')].map(node => node.textContent)).toEqual([
      'สถานี', ...destinations[index], 'เพิ่มใหม่', 'แก้ไขข้อมูล', 'ข้อมูลเดิม', 'ระงับ',
    ]);
    expect([...table.querySelectorAll('tbody tr > *')].map(node => node.textContent)).toEqual(['ARM', '27', '—', '3', '2', '19', '3']);
  });
  await act(async () => dialog.dispatchEvent(new Event('cancel', { cancelable: true })));
  expect(host.querySelector('dialog')).toBeNull();
  expect(document.activeElement).toBe(trigger);
});

it('keeps sanitized error detail without empty Sync groups', async () => {
  const { dialog } = await openDetail({
    ...event, category: 'errors', source: 'error', reference: '5', fields: [],
    incident: { error_log_id: '5', occurred_at: event.occurredAt, severity: 'error', source: 'worker',
      error_code: 'IMPORT_FAILED', message_th: 'ดำเนินการไม่สำเร็จ', request_id: null, page_path: null,
      http_status: null, safe_context: null, category: 'worker', priority: 'urgent' },
  });
  expect(dialog.textContent).toContain('IMPORT_FAILED');
  expect(dialog.textContent).toContain('ข้อมูลเพิ่มเติมสำหรับ Debug');
  expect(dialog.textContent).not.toMatch(/ช่วงเวลาการทำงาน|สรุปผลรายสถานี/);
  expect(dialog.querySelector('table')).toBeNull();
});

it('shows the detecting system, previous and new tables, and added, removed or changed columns in the result cell', async () => {
  vi.spyOn(systemLogService, 'list').mockResolvedValue({
    ...first, items: [{
      ...event, source: 'form', category: 'forms', labelTh: 'ตรวจพบตารางใหม่ในสถานี ARM', outcome: 'unknown',
      actor: { kind: 'system', id: null, displayName: null },
      formChanges: { tables: [{
        previous: 'public.report_2', current: 'public.report_1102', moreColumns: 0,
        columns: [
          { before: null, after: 'new_point · text' },
          { before: 'old_point · text', after: null },
          { before: 'value · integer', after: 'value · bigint' },
        ],
      }], moreTables: 0 },
    }],
  });
  await mount();
  await flush();
  const cells = host.querySelectorAll('tbody tr:first-child td');
  expect(cells[1].textContent).toBe('ระบบตรวจพบ');
  expect(cells[2].textContent).toBe('ตรวจพบตารางใหม่ในสถานี ARM');
  for (const text of ['ตารางเดิมpublic.report_2', 'ตารางใหม่public.report_1102', 'เพิ่มคอลัมน์ new_point · text',
    'ลบคอลัมน์ old_point · text', 'เดิม value · integer', 'ล่าสุด value · bigint', 'รอยืนยันการอ่านข้อมูล']) {
    expect(cells[3].textContent).toContain(text);
  }
});

it('shows all eight tabs, ICT, unknown actor, partial coverage, and uses a snapshot for next and previous', async () => {
  const list = vi.spyOn(systemLogService, 'list').mockResolvedValueOnce(first)
    .mockResolvedValueOnce({ ...first, items: [{ ...event, labelTh: 'เหตุการณ์หน้า 2' }], nextCursor: null })
    .mockResolvedValue({ ...first, items: [], nextCursor: null });
  await mount();
  expect(host.textContent).toContain('กำลังโหลดประวัติเหตุการณ์');
  await flush();
  expect([...host.querySelectorAll('.system-log-tabs button')].map(el => el.textContent)).toEqual([
    'ทั้งหมด', 'เข้าสู่ระบบ', 'จัดการผู้ใช้', 'นำเข้าผู้ใช้', 'ซิงค์ข้อมูล', 'ระบบ', 'ข้อผิดพลาด', 'การเปลี่ยนแปลงตารางและคอลัมน์',
  ]);
  expect(host.querySelectorAll('tbody tr')).toHaveLength(15);
  expect(host.textContent).toContain('10/12/202600:00:01');
  expect(host.textContent).toContain('ไม่ทราบ');
  expect(host.textContent).toContain('ข้อมูลบางส่วน');
  await act(async () => button('ถัดไป').click());
  await flush();
  expect(list).toHaveBeenLastCalledWith({}, 'cursor', expect.any(AbortSignal));
  expect(host.textContent).toContain('แสดง 16–16 รายการ');
  await act(async () => button('ก่อนหน้า').click());
  expect(list).toHaveBeenCalledTimes(2);
  expect(host.querySelectorAll('tbody tr')).toHaveLength(15);
  await act(async () => button('ข้อผิดพลาด').click());
  await flush();
  expect(list).toHaveBeenLastCalledWith({ category: 'errors' }, null, expect.any(AbortSignal));
  expect(host.textContent).toContain('ระดับความรุนแรง');
  expect(host.textContent).toContain('แหล่งที่มา');
  expect(host.textContent).toContain('รหัสเหตุการณ์');
  expect(host.textContent).toContain('ไม่พบเหตุการณ์ตามเงื่อนไข');
});

it('aborts stale requests and distinguishes an unavailable source from a full request error', async () => {
  let oldSignal!: AbortSignal;
  const list = vi.spyOn(systemLogService, 'list').mockImplementationOnce((_filters, _cursor, signal) => {
    oldSignal = signal;
    return new Promise(() => undefined);
  }).mockResolvedValueOnce({ ...first, items: [], nextCursor: null,
    coverage: [{ category: 'sync', state: 'unavailable', reason: 'ไม่สามารถอ่านประวัติซิงค์' }] })
    .mockRejectedValueOnce(new ReportError(503, 'SYSTEM_LOG_UNAVAILABLE'))
    .mockRejectedValueOnce(new ApiError(401, 'UNAUTHENTICATED'));
  await mount();
  await flush();
  await act(async () => button('ซิงค์ข้อมูล').click());
  await flush();
  expect(oldSignal.aborted).toBe(true);
  expect(host.textContent).toContain('ไม่พบรายการจากแหล่งที่อ่านได้');
  await act(async () => button('รีเฟรช').click());
  await flush();
  expect(host.querySelector('[role=alert]')?.textContent).toContain('ไม่สามารถอ่านประวัติเหตุการณ์');
  await act(async () => button('รีเฟรช').click());
  await flush();
  expect(list).toHaveBeenCalledTimes(4);
  expect(onExpired).toHaveBeenCalledOnce();
});

it('opens the affected station and separates required omissions from type mismatches', async () => {
  const { dialog } = await openDetail({ ...event, category: 'forms', source: 'form', formStation: 'ARM',
    labelTh: 'ตรวจพบตารางใหม่ในสถานี ARM', formStatus: 'ซิงก์ติดปัญหา · รอบรวมยังไม่สำเร็จ',
    reference: 'f3412ce6-ce5d-40e2-b3d0-48103205d778', fields: [
      { label: 'ตารางต้นเหตุ · ARM', value: 'public.report_2002' },
      { label: 'คอลัมน์จำเป็นที่ขาด', value: 'rep_top_org' },
      { label: 'คอลัมน์ที่ชนิดข้อมูลไม่ตรง', value: 'rep_top_id' },
    ] });
  for (const value of ['รอบรวมยังไม่สำเร็จ', 'public.report_2002', 'คอลัมน์จำเป็นที่ขาด', 'rep_top_org',
    'ชนิดข้อมูลไม่ตรง', 'rep_top_id']) expect(dialog.textContent).toContain(value);
  expect(dialog.textContent).not.toContain('ซิงก์สำเร็จ');
});
