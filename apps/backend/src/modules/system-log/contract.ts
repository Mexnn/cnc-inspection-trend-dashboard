import type { ErrorRecord } from '../system-errors/repository.js';
import type { MonitorStatus } from '../form-monitor/schedule.js';
import type { NoticeStatus } from '../form-monitor/store.js';
import type { Station } from '../form-monitor/metadata.js';

export const categories = ['auth', 'users', 'imports', 'sync', 'system', 'errors', 'forms'] as const;
export const outcomes = ['success', 'failure', 'partial', 'progress', 'stopped', 'unknown', 'context'] as const;
export const sources = ['activity', 'import', 'run', 'setting', 'archive', 'error', 'form'] as const;
export const pageSize = 15;

export type Category = typeof categories[number];
export type Outcome = typeof outcomes[number];
export type Source = typeof sources[number];
export type Actor = { kind: 'user' | 'system' | 'unknown'; id: string | null; displayName: string | null };
export type Filters = {
  category?: Category; outcome?: Outcome; from?: string; to?: string; actor?: string;
  severity?: 'warning' | 'error' | 'critical'; errorSource?: 'frontend' | 'backend' | 'database' | 'worker'; errorCode?: string;
};
export type Event = {
  id: string; category: Category; source: Source; occurredAt: string; actionCode: string; labelTh: string;
  actor: Actor; outcome: Outcome;
  formStation?: Station; formStatus?: string;
  formChanges?: {
    tables: {
      previous: string | null;
      current: string | null;
      columns: { before: string | null; after: string | null }[] | null;
      moreColumns: number;
    }[];
    moreTables: number;
  };
};
export type EventDetail = Event & {
  reference: string | null;
  fields: { label: string; value: string }[];
  stations?: {
    stage: 'Direct' | 'Sync 1' | 'Sync 2'; station: string; scanned: number; persisted: number | null;
    inserted: number; updated: number; skipped: number; held: number;
  }[];
  incident?: ErrorRecord;
  formNotice?: NoticeStatus;
};
export type Coverage = { category: Category; state: 'partial' | 'unavailable'; reason: string };
export type EventPage = { items: Event[]; nextCursor: string | null; snapshot: string; coverage: Coverage[];
  formMonitor?: MonitorStatus | null; latestFormChanged?: boolean; blockedStations?: Station[] };

export const actorText = (actor: Actor) => actor.kind === 'system' ? 'System'
  : actor.displayName ?? (actor.id ? 'ผู้ใช้ #' + actor.id : 'ไม่ทราบ');
export const formActorText = 'ระบบตรวจพบ';
