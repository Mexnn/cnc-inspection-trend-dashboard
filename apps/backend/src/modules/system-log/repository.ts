import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { SyncSnapshot } from '../../managed-sync-worker.js';
import { actorText, pageSize, sources, type Category, type Coverage, type Event, type EventDetail,
  type EventPage, type Filters, type Source } from './contract.js';
import { bangkokEnd, bangkokStart, databaseId, namedActor, type createLogDatabase, type DatabaseSource, type Position } from './database.js';
import { canonicalTimestamp, eventUuid } from './durable-event.js';
import { projectRun, projectSetting, systemActor } from './sync-event-detail.js';
import type { MonitorStatus } from '../form-monitor/schedule.js';

const lifetime = 15 * 60_000;
const maxSnapshots = 32;
const unfinishedLimit = 100;
const databaseSources = ['activity', 'import', 'error', 'archive', 'form'] as const;
const suppliedCategories = {
  activity: ['auth', 'users'], import: ['imports'], error: ['errors'], archive: ['system', 'sync'], form: ['forms'],
} satisfies Record<DatabaseSource, Category[]>;
const baseCoverage: Coverage[] = [
  { category: 'auth', state: 'partial', reason: 'การเข้าสู่ระบบที่ไม่สำเร็จบางกรณีอาจไม่มีบันทึกหรือข้อมูลผู้ดำเนินการ' },
  { category: 'system', state: 'partial', reason: 'แสดงการเริ่มและหยุดบริการที่ตรวจยืนยันได้ตั้งแต่เปิดการบันทึก เครื่องดับอาจไม่มีเหตุการณ์หยุด' },
  { category: 'sync', state: 'partial', reason: 'รวมประวัติที่บันทึกถาวรและประวัติจาก Sync Worker รายการที่หมุนออกก่อนเริ่มบันทึกหรือระหว่างขัดข้องอาจขาดหาย' },
  { category: 'errors', state: 'partial', reason: 'แสดงเหตุการณ์ที่บันทึกแล้ว สถานะการแก้ไขย้อนหลังอาจไม่มีข้อมูล' },
];
type Entry = { position: Position; detail: EventDetail };
type Snapshot = {
  owner: string; expiresAt: number; at: string; filters: Filters;
  watermarks: Partial<Record<DatabaseSource, string>>;
  fixed: Entry[]; coverage: Coverage[];
};
type Cursor = { snapshot: string; position: Position };
const uuidPattern = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/;
const settingPattern = /^[\da-f]{64}\.[0-9]{1,3}$/;
const opaque = (value: string) => Buffer.from(value).toString('base64url');

function canonicalId(detail: EventDetail) {
  if (detail.source === 'archive' && detail.category === 'sync') {
    return (detail.actionCode.startsWith('AUTO_') ? 'setting:' : 'run:') + detail.reference;
  }
  return detail.id;
}
function entry(detail: EventDetail): Entry {
  const key = detail.id.slice(detail.source.length + 1);
  return { detail: { ...detail, id: opaque(canonicalId(detail)) }, position: { at: canonicalTimestamp(detail.occurredAt), source: detail.source, key } };
}
function compare(a: Position, b: Position) {
  if (a.at !== b.at) return a.at > b.at ? -1 : 1;
  const rank = sources.indexOf(b.source) - sources.indexOf(a.source);
  if (rank) return rank;
  const aKey = databaseId(a.key) ? a.key.padStart(19, '0') : a.key;
  const bKey = databaseId(b.key) ? b.key.padStart(19, '0') : b.key;
  return aKey === bKey ? 0 : aKey > bKey ? -1 : 1;
}
function summary({ id, occurredAt, source, category, actionCode, labelTh, actor, outcome, formStation, formStatus, formChanges }: EventDetail): Event {
  return { id, occurredAt, source, category, actionCode, labelTh, actor, outcome,
    ...(formStatus && { formStatus }), ...(formStation && { formStation }), ...(formChanges && { formChanges }) };
}
function matches(detail: EventDetail, filters: Filters) {
  const time = Date.parse(detail.occurredAt);
  return (!filters.outcome || detail.outcome === filters.outcome)
    && (!filters.from || time >= Date.parse(bangkokStart(filters.from)))
    && (!filters.to || time < Date.parse(bangkokEnd(filters.to)))
    && (!filters.actor || actorText(detail.actor).toLowerCase().includes(filters.actor.toLowerCase()));
}

async function syncEntries(
  db: ReturnType<typeof createLogDatabase>, snapshot: SyncSnapshot | null, coverage: Coverage[],
) {
  if (!snapshot || ['SYNC_STATE_INVALID', 'SYNC_STATE_ABSENT'].includes(snapshot.status.diagnostic ?? '')) {
    coverage.push({ category: 'sync', state: 'unavailable', reason: 'ไม่สามารถอ่านประวัติจาก Sync Worker ได้' });
    return [];
  }
  if (snapshot.status.effective === 'UNAVAILABLE') {
    coverage.push({ category: 'sync', state: 'partial', reason: 'แสดงประวัติซิงค์ล่าสุดที่อ่านได้ก่อนการเชื่อมต่อขัดข้อง' });
  }
  const { runs, audit } = snapshot.history;
  const ids = [...new Set([...runs.filter(run => run.trigger === 'MANUAL'), ...audit]
    .map(item => item.actor).filter((id): id is string => Boolean(id && databaseId(id))))];
  const names = await db.actorNames(ids).catch(() => {
    coverage.push({ category: 'sync', state: 'partial', reason: 'ไม่สามารถอ่านชื่อผู้ดำเนินการซิงค์ได้' });
    return new Map<string, string>();
  });
  const result = new Map<string, EventDetail>();
  for (const run of runs) {
    const id = run.id.toLowerCase();
    if (result.has(id)) continue;
    const actor = run.trigger === 'AUTO' ? systemActor : namedActor(run.actor, run.actor && names.get(run.actor));
    result.set(id, projectRun(run, id, actor, 'run'));
  }
  const occurrences = new Map<string, number>();
  const settings = [...audit].reverse().map(change => {
    const actor = namedActor(change.actor, names.get(change.actor));
    const id = change.id?.toLowerCase();
    if (id && eventUuid.safeParse(id).success) return projectSetting(change.automatic, change.at, id, actor, 'setting', id);
    const hash = createHash('sha256').update(JSON.stringify([change.at, change.actor, change.automatic])).digest('hex');
    const occurrence = (occurrences.get(hash) ?? 0) + 1;
    occurrences.set(hash, occurrence);
    return projectSetting(change.automatic, change.at, hash + '.' + occurrence, actor, 'setting', null);
  });
  return [...result.values(), ...new Map(settings.map(detail => [detail.id, detail])).values()];
}

export class SnapshotExpired extends Error {}

export function createSystemLogRepository(db: ReturnType<typeof createLogDatabase>, readSync: () => SyncSnapshot | null,
  captureStatus?: () => 'waiting' | 'ready' | 'partial', formMonitor?: () => MonitorStatus | null) {
  const snapshots = new Map<string, Snapshot>();
  const secret = randomBytes(32);
  const sign = (body: string) => createHmac('sha256', secret).update(body).digest();

  function decodeCursor(value: string): Cursor {
    const [body, signature] = value.split('.');
    const supplied = Buffer.from(signature ?? '', 'base64url');
    const expected = sign(body);
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) throw new SnapshotExpired();
    return JSON.parse(Buffer.from(body, 'base64url').toString()) as Cursor;
  }
  function getSnapshot(id: string, owner: string) {
    const snapshot = snapshots.get(id);
    if (!snapshot || snapshot.owner !== owner || snapshot.expiresAt <= Date.now()) throw new SnapshotExpired();
    return snapshot;
  }
  async function begin(owner: string, filters: Filters) {
    const at = new Date().toISOString();
    const coverage = baseCoverage.filter(item => !filters.category || item.category === filters.category);
    const selected = databaseSources.filter(source => (source !== 'form' || formMonitor) &&
      (!filters.category || (suppliedCategories[source] as Category[]).includes(filters.category)));
    const marks = await Promise.allSettled(selected.map(source => db.watermark(source)));
    const watermarks: Snapshot['watermarks'] = {};
    const missing = (source: DatabaseSource) => {
      delete watermarks[source];
      for (const category of suppliedCategories[source]) {
        if (!filters.category || category === filters.category) {
          coverage.push({ category, state: 'unavailable', reason: source === 'archive'
            ? 'ไม่สามารถอ่านบันทึกถาวรได้' : 'ไม่สามารถอ่านแหล่งบันทึกนี้ได้' });
        }
      }
    };
    selected.forEach((source, index) => {
      const mark = marks[index];
      if (mark.status === 'fulfilled') watermarks[source] = mark.value;
      else missing(source);
    });
    if (watermarks.archive !== undefined && !(await db.archiveIndexAvailable().catch(() => false))) missing('archive');
    if (watermarks.archive !== undefined && captureStatus && captureStatus() !== 'ready') {
      for (const category of suppliedCategories.archive) {
        if (!filters.category || filters.category === category) {
          coverage.push({ category, state: 'partial', reason: 'การบันทึกถาวรยังรอยืนยันบางรายการ' });
        }
      }
    }
    const [sync, unfinished] = await Promise.all([
      !filters.category || filters.category === 'sync' ? syncEntries(db, readSync(), coverage) : [],
      watermarks.import === undefined ? [] : db.read('import', filters, {
        through: watermarks.import, asOf: at, imports: 'unfinished', limit: unfinishedLimit + 1,
      }).catch(() => { missing('import'); return []; }),
    ]);
    if (unfinished.length > unfinishedLimit) {
      coverage.push({ category: 'imports', state: 'partial', reason: 'แสดงเฉพาะรายการนำเข้าที่ยังไม่สิ้นสุด 100 รายการล่าสุด' });
    }
    const overlap = new Set<string>();
    if (watermarks.archive !== undefined && sync.length) {
      const runs = sync.filter(detail => detail.source === 'run' && detail.reference).map(detail => detail.reference!);
      const settings = sync.filter(detail => detail.source === 'setting' && detail.reference).map(detail => detail.reference!);
      try {
        const groups = await Promise.all([
          runs.length ? db.read('archive', {}, { through: watermarks.archive, asOf: at, limit: runs.length,
            references: { action: 'SYNC_RUN_ARCHIVED', ids: runs } }) : [],
          settings.length ? db.read('archive', {}, { through: watermarks.archive, asOf: at, limit: settings.length,
            references: { action: 'SYNC_AUTO_CHANGED', ids: settings } }) : [],
        ]);
        for (const detail of groups.flat()) overlap.add(canonicalId(detail));
      } catch { missing('archive'); }
    }
    const matching = sync.filter(detail => matches(detail, filters));
    const fixed = [...matching.filter(detail => !overlap.has(detail.id)), ...unfinished.slice(0, unfinishedLimit)].map(entry);
    return {
      snapshot: { owner, expiresAt: Date.now() + lifetime, at, filters, coverage, fixed, watermarks },
      missing, fallback: matching.filter(detail => overlap.has(detail.id)).map(entry),
    };
  }

  return {
    async list(owner: string, filters: Filters, cursor?: string): Promise<EventPage> {
      const continuation = cursor ? decodeCursor(cursor) : undefined;
      // Sample the confirmed observation before taking the log watermark.
      const monitor = !continuation && filters.category === 'forms' ? formMonitor?.() : undefined;
      const initial = continuation ? undefined : await begin(owner, filters);
      const id = continuation?.snapshot ?? randomUUID();
      const snapshot = initial?.snapshot ?? getSnapshot(id, owner);
      const before = continuation?.position;
      const streams = databaseSources.filter(source => snapshot.watermarks[source] !== undefined);
      const reads = await Promise.allSettled(streams.map(source => db.read(source, snapshot.filters, {
        through: snapshot.watermarks[source], asOf: snapshot.at, before, imports: source === 'import' ? 'finished' : undefined,
        ...(source === 'form' && { formPreview: true }),
      })));
      const fixed = snapshot.fixed.filter(item => !before || compare(item.position, before) > 0);
      const rows = [...fixed];
      for (const [index, read] of reads.entries()) {
        if (read.status === 'fulfilled') rows.push(...read.value.map(entry));
        else if (initial) {
          initial.missing(streams[index]);
          if (streams[index] === 'archive') {
            snapshot.fixed.push(...initial.fallback);
            rows.push(...initial.fallback);
          }
        }
        else throw read.reason; // Keep the cursor intact when a previously available stream cannot be read.
      }
      rows.sort((a, b) => compare(a.position, b.position));
      const last = rows[pageSize - 1];
      let nextCursor = null;
      if (rows.length > pageSize && last) {
        const body = opaque(JSON.stringify({ snapshot: id, position: last.position }));
        nextCursor = body + '.' + sign(body).toString('base64url');
      }
      if (initial) {
        for (const [key, value] of snapshots) if (value.expiresAt <= Date.now()) snapshots.delete(key);
        if (snapshots.size >= maxSnapshots) snapshots.delete(snapshots.keys().next().value!);
        snapshots.set(id, snapshot);
      }
      const through = snapshot.watermarks.form;
      const observedAt = monitor?.observedAt;
      // Use the unfiltered event stream so compatibility or acknowledgement cannot hide a change.
      const latestFormChanged = monitor?.state === 'verified' && observedAt && through !== undefined
        ? await db.read('form', {}, { through, asOf: observedAt, limit: 1 })
          .then(([event]) => Boolean(event && Date.parse(event.occurredAt) === Date.parse(observedAt)))
          .catch(() => undefined)
        : undefined;
      const blockedStations = initial && filters.category === 'forms' && filters.outcome === 'unknown' && through !== undefined
        ? await db.read('form', { outcome: 'failure' }, { through, latestPerStation: true, limit: 3 })
          .then(items => items.flatMap(item => item.formStation ? [item.formStation] : []))
          .catch(() => undefined)
        : undefined;
      return { ...(blockedStations && { blockedStations }), items: rows.slice(0, pageSize).map(item => summary(item.detail)), nextCursor, snapshot: id, coverage: snapshot.coverage,
        ...(snapshot.filters.category === 'forms' && formMonitor ? { formMonitor: initial ? monitor : formMonitor() } : {}),
        ...(latestFormChanged !== undefined && { latestFormChanged }) };
    },
    async detail(owner: string, id: string, snapshotId?: string) {
      const raw = Buffer.from(id, 'base64url').toString();
      const [source, key] = raw.split(':') as [Source, string | undefined];
      if (!key || raw !== source + ':' + key || opaque(raw) !== id) return null;
      const snapshot = snapshotId ? getSnapshot(snapshotId, owner) : undefined;
      const fixed = snapshot?.fixed.find(item => item.detail.id === id);
      if (fixed) return fixed.detail;
      if ((source === 'run' && uuidPattern.test(key)) || (source === 'setting' && (settingPattern.test(key) || uuidPattern.test(key)))) {
        if (uuidPattern.test(key) && (!snapshot || snapshot.watermarks.archive !== undefined)) {
          const action = source === 'run' ? 'SYNC_RUN_ARCHIVED' : 'SYNC_AUTO_CHANGED';
          const [detail] = await db.read('archive', {}, { through: snapshot?.watermarks.archive, asOf: snapshot?.at,
            references: { action, ids: [key] }, limit: 1 });
          if (detail) return entry(detail).detail;
        }
        if (snapshot) return null;
        const events = await syncEntries(db, readSync(), []);
        const detail = events.find(event => event.id === raw);
        return detail ? entry(detail).detail : null;
      }
      if (!databaseSources.some(value => value === source) || !databaseId(key)) return null;
      if (source === 'form' && (!formMonitor || (snapshot && snapshot.watermarks.form === undefined))) return null;
      const [detail] = await db.read(source as DatabaseSource, {}, { id: key, limit: 1,
        ...(source === 'form' && snapshot ? { through: snapshot.watermarks.form, asOf: snapshot.at } : {}) });
      return detail ? entry(detail).detail : null;
    },
  };
}
