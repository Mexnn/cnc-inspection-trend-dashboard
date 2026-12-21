import type { ReadDatabase } from '../dashboard/contracts.js';
import { routineAuthCheck } from '../system-errors/classification.js';
import { serializeSystemError } from '../system-errors/repository.js';
import { actorText, formActorText, pageSize, sources, type Actor, type EventDetail, type Filters, type Outcome } from './contract.js';
import { actionListSql, durableActions, durableEvent, durableTarget, lifecycleActions, syncActions } from './durable-event.js';
import { projectRun, projectSetting, runOutcomes, systemActor } from './sync-event-detail.js';
import { projectFormChange } from '../form-monitor/history.js';
import { formAction, formEvidenceAction, formTarget } from '../form-monitor/store.js';

const authActions = {
  LOGIN_SUCCESS: 'เข้าสู่ระบบ', LOGIN_FAILED: 'เข้าสู่ระบบไม่สำเร็จ', LOGOUT: 'ออกจากระบบ',
};
const userActions = {
  USER_CREATED: 'เพิ่มผู้ใช้', USER_UPDATED: 'แก้ไขผู้ใช้', USER_ROLE_CHANGED: 'แก้ไขสิทธิ์ผู้ใช้',
  USER_ACTIVATED: 'เปิดบัญชีผู้ใช้', USER_DEACTIVATED: 'ปิดบัญชีผู้ใช้', USER_CREATED_BY_IMPORT: 'เพิ่มบัญชีจากการนำเข้า',
};
const importOutcomes: Record<string, Outcome> = {
  validating: 'progress', awaiting_confirmation: 'progress', importing: 'progress', success: 'success',
  partial: 'partial', validation_failed: 'failure', failed: 'failure', cancelled: 'stopped',
};
const outcomeSql = (column: string, mapping: Record<string, Outcome>) =>
  `CASE ${column} ${Object.entries(mapping).map(([key, value]) => `WHEN '${key}' THEN '${value}'`).join(' ')} ELSE 'unknown' END`;
const refreshPath = '/api/v1/auth/refresh';
const routine = `(l.error_code = '${routineAuthCheck.errorCode}' AND l.http_status = ${routineAuthCheck.httpStatus}
  AND l.page_path IN ('${routineAuthCheck.pagePath}', '${refreshPath}')) IS TRUE`;
const definitions = {
  activity: {
    table: 'activity_logs', key: 'activity_id', at: 'l.occurred_at', user: 'l.user_id',
    outcome: "CASE WHEN l.action = 'LOGIN_FAILED' THEN 'failure' ELSE 'success' END",
    columns: "l.action, CASE WHEN l.target_table = 'users' THEN l.target_id END AS target, l.details->>'batch_id' AS batch",
  },
  import: {
    table: 'user_import_batches', key: 'user_import_batch_id', at: 'coalesce(l.finished_at, l.started_at)', user: 'l.uploaded_by_user_id',
    outcome: outcomeSql('l.status', importOutcomes),
    columns: 'l.status, l.started_at, l.finished_at, l.total_rows, l.valid_rows, l.invalid_rows, l.inserted_count, l.skipped_count, l.failed_count, l.unprocessed_count',
  },
  error: {
    table: 'system_error_logs', key: 'error_log_id', at: 'l.occurred_at', user: null,
    outcome: `CASE WHEN ${routine} THEN 'context' ELSE 'failure' END`,
    columns: 'l.severity, l.source, l.error_code, l.request_id, l.page_path, l.http_status, l.safe_context',
  },
  archive: {
    table: 'activity_logs', key: 'activity_id', at: 'l.occurred_at', user: 'l.user_id',
    outcome: `CASE l.action WHEN 'SYNC_RUN_ARCHIVED' THEN ${outcomeSql("l.details->>'outcome'", runOutcomes)}
      WHEN 'SYNC_AUTO_CHANGED' THEN 'success' ELSE ${outcomeSql("l.details->>'result'", {
        ready: 'success', graceful: 'success', failed: 'failure', unknown: 'unknown',
      })} END`,
    columns: 'l.action AS durable_action, l.target_id AS target, l.details',
  },
  form: {
    table: 'activity_logs', key: 'activity_id', at: 'l.occurred_at', user: null,
    outcome: `CASE WHEN coalesce(proof.details,l.details)->>'compatibility'='blocked' THEN 'failure'
      WHEN coalesce(proof.details,l.details)->>'compatibility'='verified'
        AND coalesce(proof.details,l.details)->>'delivered'='true' THEN 'success'
      ELSE 'unknown' END`,
    columns: "l.target_id AS target, l.details->>'station' AS station, l.details->>'summary' AS summary",
  },
} as const;
export type DatabaseSource = keyof typeof definitions;
export type Position = { at: string; source: typeof sources[number]; key: string };
type DbRow = {
  key: string; at: string; actor_id: string | null; display_name: string | null; outcome: Outcome;
  action?: keyof typeof authActions | keyof typeof userActions; target?: string; batch?: string;
  durable_action?: string; details?: unknown;
  station?: string; summary?: string;
  proof?: unknown;
  status?: string; started_at?: Date; finished_at?: Date | null;
  total_rows?: number; valid_rows?: number; invalid_rows?: number; inserted_count?: number;
  skipped_count?: number; failed_count?: number; unprocessed_count?: number;
  severity?: string; source?: string; error_code?: string | null; request_id?: string | null;
  page_path?: string | null; http_status?: number | null; safe_context?: unknown;
};
export const databaseId = (value: string) =>
  /^[1-9][0-9]{0,18}$/.test(value) && BigInt(value) <= 9223372036854775807n;
export const namedActor = (id: string | null, name: string | null | undefined): Actor =>
  id && databaseId(id) ? { kind: 'user', id, displayName: name?.replace(/\p{Cc}/gu, '').trim() || null }
    : { kind: 'unknown', id: null, displayName: null };
export const bangkokStart = (date: string) => new Date(date + 'T00:00:00+07:00').toISOString();
export const bangkokEnd = (date: string) => new Date(Date.parse(bangkokStart(date)) + 86_400_000).toISOString();

function mapArchive(row: DbRow): EventDetail {
  const event = durableEvent.parse({ action: row.durable_action, id: row.target, occurredAt: row.at, details: row.details });
  if (event.action === 'SYNC_RUN_ARCHIVED') {
    const actor = event.details.trigger === 'AUTO' ? systemActor : namedActor(event.details.actor, row.display_name);
    return projectRun(event.details, event.id, actor, 'archive', row.key);
  }
  if (event.action === 'SYNC_AUTO_CHANGED') {
    return projectSetting(event.details.automatic, event.occurredAt, row.key, namedActor(event.details.actor, row.display_name), 'archive', event.id);
  }
  const component = { backend: 'Backend', 'sync-worker': 'Sync Worker', 'import-worker': 'Import Worker' }[event.details.component];
  const lifecycle = {
    ready: 'พร้อมรับงาน', graceful: 'หยุดหลังจบงานที่รับไว้', failed: 'สิ้นสุดผิดปกติ', unknown: 'ยังยืนยันการหยุดอย่างสมบูรณ์ไม่ได้',
  }[event.details.result];
  const fields = [{ label: 'องค์ประกอบ', value: component }, { label: 'ผลการทำงาน', value: lifecycle }];
  if (event.details.exitCode != null) fields.push({ label: 'รหัสออก', value: String(event.details.exitCode) });
  if (event.details.signal) fields.push({ label: 'สัญญาณสิ้นสุด', value: event.details.signal });
  return {
    id: 'archive:' + row.key, reference: event.id, occurredAt: row.at, source: 'archive', category: 'system',
    actionCode: event.action, labelTh: event.action.endsWith('STARTED') ? 'เริ่มบริการ ' + component
      : event.details.result === 'failed' ? component + ' สิ้นสุดผิดปกติ' : 'หยุดบริการ ' + component,
    outcome: row.outcome, actor: systemActor, fields,
  };
}

function map(source: DatabaseSource, row: DbRow, formPreview: boolean): EventDetail {
  if (source === 'archive') return mapArchive(row);
  if (source === 'form') return projectFormChange(row, formPreview);
  const actor = namedActor(row.actor_id, row.display_name);
  const base = { id: source + ':' + row.key, source, occurredAt: row.at, actor, outcome: row.outcome, reference: row.key };
  if (source === 'activity' && row.action) {
    if (row.action in authActions) {
      const action = row.action as keyof typeof authActions;
      return { ...base, category: 'auth', actionCode: action, labelTh: authActions[action], fields: [] };
    }
    const action = row.action as keyof typeof userActions;
    const fields = [{ label: 'รายละเอียดค่าเดิมและค่าใหม่', value: 'ไม่มีข้อมูลในบันทึก' }];
    if (row.target && databaseId(row.target)) fields.unshift({ label: 'บัญชีเป้าหมาย', value: '#' + row.target });
    if (action === 'USER_CREATED_BY_IMPORT' && row.batch && databaseId(row.batch)) {
      fields.push({ label: 'รหัสอ้างอิงการนำเข้า', value: row.batch }, { label: 'ผู้ประมวลผล', value: 'System / Import Worker' });
    }
    return { ...base, category: 'users', actionCode: action, labelTh: userActions[action], fields };
  }
  if (source === 'import') {
    const fields = [
      { label: 'ผู้ริเริ่ม', value: actorText(actor) }, { label: 'เวลาเริ่ม', value: row.started_at!.toISOString() },
    ];
    if (row.finished_at) fields.push({ label: 'เวลาสิ้นสุด', value: row.finished_at.toISOString() });
    if (row.status === 'importing' || row.status === 'success' || row.status === 'partial') {
      const processed = (row.inserted_count ?? 0) + (row.skipped_count ?? 0) + (row.failed_count ?? 0);
      fields.push({ label: row.status === 'importing' && !processed ? 'บริการที่รับผิดชอบ' : 'ผู้ประมวลผล',
        value: 'System / Import Worker' });
    }
    for (const [label, value] of [
      ['แถวทั้งหมด', row.total_rows], ['แถวที่ผ่านการตรวจสอบ', row.valid_rows], ['แถวที่ไม่ผ่านการตรวจสอบ', row.invalid_rows],
      ['บัญชีที่เพิ่ม', row.inserted_count], ['ข้าม', row.skipped_count], ['ไม่สำเร็จ', row.failed_count], ['ยังไม่ได้ประมวลผล', row.unprocessed_count],
    ] as const) {
      if (value !== undefined) fields.push({ label, value: String(value) });
    }
    return { ...base, category: 'imports', actionCode: row.status ?? 'unknown', labelTh: 'นำเข้าบัญชีจาก Excel', fields };
  }
  const incident = serializeSystemError({
    errorLogId: BigInt(row.key), occurredAt: new Date(row.at), severity: row.severity!, source: row.source!,
    errorCode: row.error_code ?? null, requestId: row.request_id ?? null, pagePath: row.page_path ?? null,
    httpStatus: row.http_status ?? null, safeContext: row.safe_context,
  });
  const labelTh = row.outcome === 'context' ? row.page_path === refreshPath ? 'ตรวจสอบการต่ออายุ session' : 'ตรวจสอบ session ก่อนเข้าสู่ระบบ'
    : { authentication: 'เหตุการณ์เกี่ยวกับการยืนยันตัวตน', authorization: 'เหตุการณ์เกี่ยวกับสิทธิ์การเข้าถึง',
      database: 'ข้อผิดพลาดฐานข้อมูล', worker: 'ข้อผิดพลาดของ Worker', frontend: 'ข้อผิดพลาดหน้าเว็บ',
      application: 'ข้อผิดพลาดของระบบ' }[incident.category];
  return { ...base, category: 'errors', actionCode: incident.error_code ?? 'INCIDENT', labelTh, fields: [],
    incident: row.outcome === 'context' ? { ...incident, priority: 'context' } : incident };
}

export function createLogDatabase(db: Pick<ReadDatabase, 'query'>) {
  async function read(source: DatabaseSource, filters: Filters, options: {
    id?: string; through?: string; before?: Position; asOf?: string; imports?: 'finished' | 'unfinished'; limit?: number;
    formPreview?: boolean; latestPerStation?: boolean;
    references?: { action: 'SYNC_RUN_ARCHIVED' | 'SYNC_AUTO_CHANGED'; ids: string[] };
  }) {
    const d = definitions[source];
    const values: unknown[] = [];
    const parameter = (value: unknown) => '$' + values.push(value);
    const where: string[] = [];
    const key = 'l.' + d.key;
    if (source === 'activity') {
      const actions = filters.category === 'auth' ? Object.keys(authActions) : filters.category === 'users'
        ? Object.keys(userActions) : [...Object.keys(authActions), ...Object.keys(userActions)];
      where.push(`l.action IN (${actions.map(action => parameter(action)).join(', ')})`);
    }
    if (source === 'archive') {
      const actions = options.references ? [options.references.action] : filters.category === 'sync' ? syncActions
        : filters.category === 'system' ? lifecycleActions : durableActions;
      where.push(`l.action IN (${actionListSql(actions)})`, 'l.target_table = ' + parameter(durableTarget));
      if (options.references) where.push(`l.target_id = ANY(${parameter(options.references.ids)}::text[])`);
    }
    if (source === 'form') where.push('l.action = ' + parameter(formAction), 'l.target_table = ' + parameter(formTarget));
    if (source === 'form' && options.latestPerStation && options.through) {
      where.push(`NOT EXISTS (SELECT 1 FROM public.activity_logs newer
        WHERE newer.target_table=l.target_table AND newer.action=l.action
        AND newer.details->>'station'=l.details->>'station' AND newer.activity_id>l.activity_id
        AND newer.activity_id<=${parameter(options.through)}::bigint)`);
    }
    if (options.id) where.push(`${key} = ${parameter(options.id)}::bigint`);
    if (options.through) where.push(`${key} <= ${parameter(options.through)}::bigint`);
    if (options.asOf) where.push(`${d.at} <= ${parameter(options.asOf)}::timestamptz`);
    if (options.imports) where.push('l.finished_at IS ' + (options.imports === 'finished' ? 'NOT NULL' : 'NULL'));
    if (filters.outcome) where.push(`(${d.outcome}) = ${parameter(filters.outcome)}`);
    if (filters.from) where.push(`${d.at} >= ${parameter(bangkokStart(filters.from))}::timestamptz`);
    if (filters.to) where.push(`${d.at} < ${parameter(bangkokEnd(filters.to))}::timestamptz`);
    if (filters.actor) {
      const name = "nullif(btrim(regexp_replace(u.display_name, '[[:cntrl:]]', '', 'g')), '')";
      const actor = source === 'archive'
        ? `CASE WHEN l.action IN (${actionListSql(lifecycleActions)}) OR l.details->>'trigger'='AUTO' THEN 'System'
          ELSE coalesce(${name}, 'ผู้ใช้ #' || (l.details->>'actor'), 'ไม่ทราบ') END`
        : d.user ? `coalesce(${name}, 'ผู้ใช้ #' || ${d.user}::text, 'ไม่ทราบ')`
        : source === 'form' ? parameter('System ' + formActorText) + '::text' : "'ไม่ทราบ'";
      where.push(`strpos(lower(${actor}), lower(${parameter(filters.actor)})) > 0`);
    }
    if (source === 'error') {
      if (filters.severity) where.push(`l.severity = ${parameter(filters.severity)}`);
      if (filters.errorSource) where.push(`l.source = ${parameter(filters.errorSource)}`);
      if (filters.errorCode) where.push(`l.error_code = ${parameter(filters.errorCode)}`);
    }
    if (options.before) {
      const at = parameter(options.before.at) + '::timestamptz';
      const rank = sources.indexOf(source) - sources.indexOf(options.before.source);
      where.push(rank < 0 ? `${d.at} <= ${at}` : rank > 0 ? `${d.at} < ${at}`
        : `(${d.at}, ${key}) < (${at}, ${parameter(options.before.key)}::bigint)`);
    }
    // Preserve PostgreSQL microseconds for keyset comparisons across sources.
    const formEvidence = source === 'form' ? `LEFT JOIN LATERAL (
      SELECT p.details FROM public.activity_logs p WHERE p.target_table = ${parameter(formTarget)}
        AND p.action = ${parameter(formEvidenceAction)} AND p.details->>'eventId' = l.target_id
        ${options.through ? 'AND p.activity_id <= ' + parameter(options.through) + '::bigint' : ''}
        ${options.asOf ? 'AND p.occurred_at <= ' + parameter(options.asOf) + '::timestamptz' : ''}
      ORDER BY p.activity_id DESC LIMIT 1) proof ON true` : '';
    const rows = await db.query<DbRow>(`
      SELECT ${key}::text AS key, to_char(${d.at} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at,
        ${d.user ?? 'NULL'}::text AS actor_id, ${d.user ? 'u.display_name' : 'NULL::text AS display_name'}, ${d.outcome} AS outcome, ${d.columns}
        ${source === 'form' && (options.id || options.formPreview) ? ', l.details' : ''}
        ${source === 'form' && (options.id || options.formPreview) ? ', proof.details AS proof' : ''}
      FROM public.${d.table} l ${d.user ? 'LEFT JOIN public.users u ON u.user_id = ' + d.user : ''}
      ${formEvidence}
      ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
      ORDER BY ${d.at} DESC, ${key} DESC LIMIT ${parameter(options.limit ?? pageSize + 1)}`, values);
    return rows.map(row => map(source, row, options.formPreview === true));
  }
  return {
    read,
    async watermark(source: DatabaseSource) {
      const { key, table } = definitions[source];
      const [row] = await db.query<{ id: string }>(`SELECT coalesce(max(${key}), 0)::text AS id FROM public.${table}`, []);
      return row.id;
    },
    async archiveIndexAvailable() {
      const [row] = await db.query<{ ready: boolean }>(`
        SELECT EXISTS (SELECT FROM pg_index WHERE indexrelid=to_regclass('public.activity_logs_durable_event_key')
          AND indrelid='public.activity_logs'::regclass AND indisunique AND indisvalid AND indisready) AS ready`, []);
      return row?.ready === true;
    },
    async actorNames(ids: string[]) {
      if (!ids.length) return new Map<string, string>();
      const rows = await db.query<{ id: string; display_name: string }>(
        `SELECT user_id::text AS id, display_name FROM public.users WHERE user_id IN (${ids.map((_, index) => '$' + (index + 1) + '::bigint').join(', ')})`, ids);
      return new Map(rows.map(row => [row.id, row.display_name]));
    },
  };
}
