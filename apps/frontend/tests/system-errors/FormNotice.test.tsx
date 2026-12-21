// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { FormNotice } from '../../src/features/system-log/FormNotice';
import type { FormNotice as Notice } from '../../../backend/src/modules/form-monitor/store';

const oldForm = { id: 'first', token: 'claim-a', station: 'ARM', summary: 'table' } satisfies Notice;
const newForm = { id: 'second', token: 'claim-b', station: 'CENTER', summary: 'added' } satisfies Notice;
let host: HTMLElement;
let root: Root;
const missingDialogMethods = Object.entries({
  showModal(this: HTMLDialogElement) { this.open = true; },
  close(this: HTMLDialogElement) { this.open = false; },
}).filter(([name]) => !(name in HTMLDialogElement.prototype));

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  for (const [name, value] of missingDialogMethods) Object.defineProperty(HTMLDialogElement.prototype, name, { value, configurable: true });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date',
    'requestAnimationFrame', 'cancelAnimationFrame'] });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  for (const [name] of missingDialogMethods) Reflect.deleteProperty(HTMLDialogElement.prototype, name);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const fixture = () => ({
  claim: vi.fn<(signal: AbortSignal) => Promise<Notice | null>>().mockResolvedValueOnce(oldForm)
    .mockResolvedValueOnce(newForm).mockResolvedValue(null),
  shown: vi.fn().mockResolvedValue(true), acknowledge: vi.fn().mockResolvedValue(true),
});

it('starts countdown after paint, persists seen separately and proceeds through the queue', async () => {
  const service = fixture();
  await act(async () => root.render(<FormNotice service={service} />));
  await advance(1);
  expect(host.querySelector('dialog')?.open).toBe(true);
  expect(host.textContent).toContain('ตรวจพบตารางใหม่ในสถานี ARM');
  expect(host.textContent).toContain('รับทราบ (10)');
  expect(service.shown).not.toHaveBeenCalled();
  await advance(40);
  expect(service.shown).toHaveBeenCalledWith(expect.objectContaining(oldForm), expect.any(AbortSignal));
  await advance(9_900);
  expect(host.textContent).toContain('สถานี ARM');
  await advance(150);
  expect(host.textContent).toBe('');
  expect(service.acknowledge).not.toHaveBeenCalled();
  await advance(2_100);
  expect(host.textContent).toContain('การเพิ่มคอลัมน์ในสถานี CENTER');
  await act(async () => host.querySelector('button')!.click());
  expect(service.acknowledge).toHaveBeenCalledWith(newForm.id, expect.any(AbortSignal), newForm.token);
  expect(host.textContent).toBe('');
});

it('closes the dialog with Escape as a dismissal and leaves the next notice available', async () => {
  const service = fixture();
  await act(async () => root.render(<FormNotice service={service} />));
  await advance(40);
  const dialog = host.querySelector('dialog')!;
  expect(dialog.open).toBe(true);
  await act(async () => dialog.dispatchEvent(new Event('cancel', { cancelable: true })));
  expect(host.querySelector('dialog')).toBeNull();
  expect(service.acknowledge).not.toHaveBeenCalled();
  await advance(2_100);
  expect(host.querySelector('dialog')?.open).toBe(true);
  expect(host.textContent).toContain('การเพิ่มคอลัมน์ในสถานี CENTER');
});

it('does not claim behind a dialog and aborts in-flight work when the Admin workspace is removed', async () => {
  const dialog = document.createElement('dialog');
  dialog.open = true;
  document.body.appendChild(dialog);
  const service = fixture();
  let pending: AbortSignal | undefined;
  service.claim.mockReset().mockImplementation(signal => {
    pending = signal;
    return new Promise(() => {});
  });
  try {
    await act(async () => root.render(<FormNotice service={service} />));
    await advance(50);
    expect(service.claim).not.toHaveBeenCalled();
    dialog.remove();
    await advance(5_000);
    expect(pending?.aborted).toBe(false);
    await act(async () => root.render(null));
    expect(pending?.aborted).toBe(true);
    expect(host.textContent).toBe('');
  } finally { dialog.remove(); }
});

it('shows the actual transition, pending state and opens form history', async () => {
  const service = fixture();
  service.claim.mockReset().mockResolvedValueOnce({ ...oldForm, table: 'public.report_2002', previous: 'public.report_2' });
  const open = vi.fn();
  await act(async () => root.render(<FormNotice service={service} onOpenLog={open} />));
  await advance(50);
  expect(host.textContent).toContain('public.report_2 → public.report_2002');
  expect(host.textContent).toContain('รอผลซิงก์');
  await act(async () => Array.from(host.querySelectorAll('button')).find(b => b.textContent?.includes('System Log'))!.click());
  expect(open).toHaveBeenCalledOnce();
});
