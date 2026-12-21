import { useEffect, useId, useRef, useState } from 'react';
import { changeSummary } from '../../../../backend/src/modules/form-monitor/summary';
import type { FormNotice as Notice } from '../../../../backend/src/modules/form-monitor/store';
import { formNoticeService } from './form-notice-service';
import './form-notice.css';

const pollingMs = 60_000;
const displayMs = 10_000;
const available = () => document.visibilityState !== 'hidden' && !document.querySelector('dialog[open]:not(.form-notice)');
type PresentedNotice = Notice & { requestedAt: number };

export function FormNotice({ service = formNoticeService, onOpenLog }: { service?: typeof formNoticeService; onOpenLog?: () => void }) {
  const [notice, setNotice] = useState<PresentedNotice | null>(null);
  const [seconds, setSeconds] = useState(10);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const descriptionId = useId();
  const control = useRef<{
    signal: AbortSignal; dismiss(id: string, delay?: number): void; acknowledge(id: string, token: string): Promise<void>;
    presented(notice: PresentedNotice): void;
  } | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let timer: ReturnType<typeof setTimeout>;
    let inFlight = false;
    let displayed: string | null = null;
    let lastRequest = -Infinity;
    const recent = new Set<string>();
    const retries = new Set<ReturnType<typeof setTimeout>>();
    function schedule(delay: number) {
      clearTimeout(timer);
      if (!signal.aborted) timer = setTimeout(() => { void poll(); }, delay);
    }
    async function poll() {
      if (signal.aborted || displayed || inFlight) return;
      if (!available()) { schedule(5_000); return; }
      inFlight = true;
      lastRequest = Date.now();
      try {
        const next = await service.claim(signal);
        if (signal.aborted) return;
        if (!next || !available()) { schedule(pollingMs); return; }
        if (recent.has(next.id + ':' + next.summary)) {
          presented({ ...next, requestedAt: lastRequest });
          schedule(12_000);
          return;
        }
        displayed = next.id;
        setBusy(false);
        setFailure(false);
        setSeconds(10);
        setNotice({ ...next, requestedAt: lastRequest });
      } catch { schedule(pollingMs); }
      finally { inFlight = false; }
    }
    function dismiss(id: string, delay = 2_000) {
      if (signal.aborted || displayed !== id) return;
      displayed = null;
      setNotice(null);
      schedule(delay);
    }
    function presented(item: PresentedNotice) {
      if (recent.size >= 64) recent.delete(recent.values().next().value!);
      recent.add(item.id + ':' + item.summary);
      function confirm() {
        if (signal.aborted) return;
        void service.shown(item, signal).catch(() => {
          if (!signal.aborted && Date.now() - item.requestedAt < 26_000) {
            const retry = setTimeout(() => { retries.delete(retry); confirm(); }, 1_250);
            retries.add(retry);
          }
        });
      }
      confirm();
    }
    async function acknowledge(id: string, token: string) {
      setBusy(true);
      setFailure(false);
      try {
        await service.acknowledge(id, signal, token);
        dismiss(id);
      } catch {
        if (!signal.aborted && displayed === id) setFailure(true);
      } finally { if (!signal.aborted && displayed === id) setBusy(false); }
    }
    function visibility() {
      if (available() && !displayed && Date.now() - lastRequest > 15_000) schedule(0);
    }
    control.current = { dismiss, signal, acknowledge, presented };
    schedule(0);
    document.addEventListener('visibilitychange', visibility);
    return () => {
      controller.abort();
      clearTimeout(timer);
      for (const retry of retries) clearTimeout(retry);
      document.removeEventListener('visibilitychange', visibility);
      control.current = null;
    };
  }, [service]);

  useEffect(() => {
    const active = control.current;
    const modal = dialog.current;
    if (!notice || !active || !modal) return;
    if (!available() || Date.now() - notice.requestedAt >= 24_000) {
      active.dismiss(notice.id, 36_000);
      return;
    }
    const previousFocus = document.activeElement;
    modal.showModal();
    const render = new AbortController();
    const signal = AbortSignal.any([active.signal, render.signal]);
    let frame = 0;
    let timer: ReturnType<typeof setInterval> | undefined;
    frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => {
        if (signal.aborted) return;
        if (!available() || Date.now() - notice.requestedAt >= 24_000) { active.dismiss(notice.id, 36_000); return; }
        const until = Date.now() + displayMs;
        active.presented(notice);
        timer = setInterval(() => {
          const remaining = Math.max(0, Math.ceil((until - Date.now()) / 1_000));
          setSeconds(remaining);
          if (!remaining) active.dismiss(notice.id);
        }, 100);
      });
    });
    return () => {
      render.abort();
      cancelAnimationFrame(frame);
      clearInterval(timer);
      if (modal.open) modal.close();
      if (previousFocus instanceof HTMLElement && previousFocus.isConnected) previousFocus.focus({ preventScroll: true });
    };
  }, [notice, service]);

  if (!notice) return null;
  return <dialog className="form-notice" ref={dialog} aria-labelledby={titleId} aria-describedby={descriptionId}
    onCancel={event => { event.preventDefault(); control.current?.dismiss(notice.id); }}>
    <h2 id={titleId}>{changeSummary(notice.station, notice.summary)}</h2>
    {notice.table && <p><code>{notice.previous && notice.previous + ' → '}{notice.table}</code></p>}
    <p id={descriptionId}>{notice.status ?? 'รอผลซิงก์'}</p>
    {onOpenLog ? <button type="button" className="button secondary" onClick={() => {
      control.current?.dismiss(notice.id);
      onOpenLog();
    }}>ดูรายละเอียดใน System Log</button> : <p>ดูรายละเอียดใน System Log</p>}
    <button type="button" className="button primary" disabled={busy} aria-label="รับทราบ"
      onClick={() => { void control.current?.acknowledge(notice.id, notice.token); }}>รับทราบ <span aria-hidden="true">({seconds})</span></button>
    {failure && <p role="alert">บันทึกการรับทราบไม่สำเร็จ</p>}
  </dialog>;
}
