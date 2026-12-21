import { ArrowRight, CircleCheck, Clock3, Database, History, TriangleAlert } from 'lucide-react';
import { useEffect, useId, useState } from 'react';
import { ApiError } from '../../lib/account-service';
import type { EventPage } from '../../../../backend/src/modules/system-log/contract';
import { systemLogService } from '../system-log/system-log-service';
import { formatSyncTime } from './sync-management-time';

export function FormSyncSummary({ onOpenLog, onExpired }: {
  onOpenLog(pendingOnly: boolean): void;
  onExpired(): void;
}) {
  const [page, setPage] = useState<EventPage | null>();
  const headingId = useId();

  useEffect(() => {
    const controller = new AbortController();
    const load = async () => {
      if (document.visibilityState === 'hidden') return;
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]);
      try {
        const result = await systemLogService.list({ category: 'forms', outcome: 'unknown' }, null, signal);
        if (!signal.aborted) setPage(result);
      } catch (error) {
        if (controller.signal.aborted) return;
        setPage(null);
        if (error instanceof ApiError && error.status === 401) {
          controller.abort();
          onExpired();
        }
      }
    };
    void load();
    const timer = setInterval(() => { if (!controller.signal.aborted) void load(); }, 60_000);
    return () => { controller.abort(); clearInterval(timer); };
  }, [onExpired]);

  const monitor = page?.formMonitor;
  const observedTime = formatSyncTime(monitor?.observedAt);
  const incompleteCoverage = page?.coverage.some(item => item.category === 'forms');
  const incompletePending = incompleteCoverage || Boolean(page?.nextCursor);
  const changed = monitor?.state === 'verified' && observedTime !== '—' && !incompleteCoverage
    ? page?.latestFormChanged : undefined;
  const blocked = page?.blockedStations?.length ? page.blockedStations.join(', ') : null;
  const pending = Boolean(page?.items.length);
  const stations = incompletePending ? [] : [...new Set(page?.items.flatMap(item =>
    item.formStation ? [item.formStation] : [],
  ))].sort();
  const result = changed === false ? { title: 'ไม่พบการเปลี่ยนแปลง', tone: 'success', Icon: CircleCheck }
    : changed === true ? { title: 'พบการเปลี่ยนแปลง', tone: 'warning', Icon: TriangleAlert }
      : page === undefined ? { title: 'กำลังโหลดผลตรวจ', tone: 'progress', Icon: Clock3 }
        : monitor?.state === 'waiting' ? { title: 'รอผลตรวจครั้งแรก', tone: 'neutral', Icon: Clock3 }
          : monitor?.state === 'deferred' ? { title: 'รอการตรวจสอบ', tone: 'neutral', Icon: Clock3 }
            : { title: 'ยังยืนยันผลตรวจล่าสุดไม่ได้', tone: 'neutral', Icon: Clock3 };
  const timeLabel = changed === undefined && observedTime !== '—' ? 'ตรวจล่าสุดที่ยืนยันได้' : 'ตรวจล่าสุด';

  return <section className="sync-panel sync-form-summary" aria-labelledby={headingId}>
    <header className="sync-form-summary-header">
      <h2 id={headingId}><Database size={20} aria-hidden="true" /> ตรวจสอบตารางและคอลัมน์</h2>
      <span className="sync-form-summary-schedule"><Clock3 size={16} aria-hidden="true" /> ทุก 15 นาที</span>
    </header>
    <div className="sync-form-summary-body">
      <div>
        <p className="sync-form-summary-label">ผลตรวจรอบล่าสุด</p>
        <div className="sync-form-summary-result" data-tone={result.tone} role="status">
          <result.Icon size={22} aria-hidden="true" /><strong>{result.title}</strong>
        </div>
      </div>
      <div>
        <p className="sync-form-summary-label">{timeLabel}</p>
        <div className="sync-form-summary-time">
          {observedTime === '—' ? observedTime : <time dateTime={monitor?.observedAt ?? undefined}>{observedTime}</time>}
        </div>
      </div>
      <button type="button" className="button secondary sync-form-summary-action" onClick={() => onOpenLog(pending && !blocked)}>
        <History size={16} aria-hidden="true" />
        <span>{blocked ? 'ดูปัญหาใน System Log' : pending ? 'ดูรายการรอยืนยัน' : 'ดูประวัติการเปลี่ยนแปลง'}</span>
        <ArrowRight size={16} aria-hidden="true" />
      </button>
    </div>
    <div aria-live="polite">
      {blocked && <p className="sync-form-summary-pending"><TriangleAlert size={17} aria-hidden="true" />
        <span>{blocked} · ซิงก์ติดปัญหา · รอบรวมยังไม่สำเร็จ</span></p>}
      {pending ? <p className="sync-form-summary-pending">
        <TriangleAlert size={17} aria-hidden="true" />
        <span>{stations.length > 0 && stations.join(', ') + ' · '}รอระบบซิงค์ยืนยันว่าอ่านข้อมูลได้</span>
      </p> : incompletePending && <p className="sync-form-summary-unconfirmed">ยังยืนยันรายการรอยืนยันไม่ได้</p>}
    </div>
  </section>;
}
