import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { PrismaClient } from '../../generated/prisma/client.js';
import { delivered, evidenceSchema, noticePhase, applicableEvidence, diffSnapshots, normalizeSnapshot, snapshotSchema, stationChangeSchema, summaryKind, payloadLimit,
  type Snapshot, type Station, type SyncEvidence } from './metadata.js';

export const formTarget = 'factory_form_monitor_v1';
export const formAction = 'FACTORY_FORM_CHANGED';
export const formEvidenceAction = 'FACTORY_FORM_SYNC_EVIDENCE';
const baselineAction = 'FACTORY_FORM_BASELINE';
const claimAction = 'FACTORY_FORM_NOTICE_CLAIMED';
const shownAction = 'FACTORY_FORM_NOTICE_SHOWN';
const ackAction = 'FACTORY_FORM_NOTICE_ACKED';
const noticeLeaseSeconds = 35;
const uuid = z.uuid();
export const summaryKinds = ['blocked', 'table', 'columns', 'added', 'removed', 'version', 'structure'] as const;
export const formEvent = stationChangeSchema.extend({ summary: z.enum(summaryKinds), fingerprint: z.string().regex(/^[a-f0-9]{64}$/) });
type Tx = Pick<PrismaClient, '$executeRawUnsafe' | '$queryRawUnsafe'>;
type NoticeRow = { id: string; station: Station; summary: typeof summaryKinds[number] };
export type FormNotice = NoticeRow & { token: string; previous?: string; table?: string; status?: string };

// Keep the original event ID. Only an escalation gets a second presentation slot.
const noticeJoin = `LEFT JOIN LATERAL (
  SELECT p.details FROM public.activity_logs p
  WHERE p.target_table=e.target_table AND p.action='FACTORY_FORM_SYNC_EVIDENCE'
    AND p.details->>'eventId'=e.target_id ORDER BY p.activity_id DESC LIMIT 1
) latest ON true`;
const escalation = `(coalesce(latest.details->>'compatibility','')='blocked'
  AND e.details->>'compatibility'<>'blocked')`;

export function describeNotice(raw: unknown, result?: unknown) {
  const event = formEvent.parse(raw);
  const proof = result == null ? event : evidenceSchema.parse(result);
  const blocked = noticePhase(proof) === 'blocked';
  const problem = blocked ? proof.problem : undefined;
  const item = problem ? event.forms.find(change => change.after?.id === problem.formId)
    : event.forms.find(change => !change.before?.catalog && change.after?.catalog) ?? event.forms[0];
  const previous = item?.comparedWith;
  const status = blocked ? 'ซิงก์ติดปัญหา' + (problem?.missing.length ? ' · ขาด ' + problem.missing.slice(0, 3).join(', ')
    : problem?.wrongType.length ? ' · ชนิดข้อมูลไม่ตรง ' + problem.wrongType.slice(0, 3).join(', ') : '')
    : delivered(event.forms, proof) ? 'ซิงก์สำเร็จ' : proof.compatibility === 'verified' ? 'อ่านต้นทางได้ · รอผลซิงก์' : 'รอผลซิงก์';
  return { station: event.station, summary: blocked ? 'blocked' as const : summaryKind({ ...event, ...proof }), status,
    ...(item?.after?.catalog ? { table: 'public.report_' + item.after.id } : {}),
    ...(previous?.catalog && previous.id !== item?.after?.id ? { previous: 'public.report_' + previous.id } : {}) };
}
export type NoticeStatus = 'pending' | 'shown' | 'acknowledged';

export function createFormMonitorStore(db: Pick<PrismaClient, '$transaction'>, verify?: (tx: Tx) => Promise<void>) {
  async function transaction<T>(fn: (tx: Tx) => Promise<T>, serialized = true) {
    return db.$transaction(async tx => {
      await tx.$executeRawUnsafe("SET LOCAL statement_timeout = '2200ms'");
      await tx.$executeRawUnsafe("SET LOCAL lock_timeout = '500ms'");
      if (serialized) {
        const [row] = await tx.$queryRawUnsafe<{ locked: boolean }[]>(
          'SELECT pg_catalog.pg_try_advisory_xact_lock($1::integer, $2::integer) AS locked', 0x49525054, 10);
        if (!row?.locked) throw Error('FORM_MONITOR_STORAGE_BUSY');
      }
      await verify?.(tx);
      return fn(tx);
    }, { maxWait: 500, timeout: 6500 });
  }

  async function append(tx: Tx, action: string, id: string, detail: unknown, at: string, actor: string | null = null) {
    const json = JSON.stringify(detail);
    if (Buffer.byteLength(json) > (action === baselineAction ? payloadLimit : 512 * 1024))
      throw Error('FORM_MONITOR_EVENT_LIMIT');
    const count = await tx.$executeRawUnsafe(`INSERT INTO public.activity_logs
      (target_table, action, target_id, details, occurred_at, user_id)
      VALUES ($1, $2, $3, $4::jsonb, $5::timestamptz, $6::bigint)`, formTarget, action, uuid.parse(id), json, at, actor);
    const rows = await tx.$queryRawUnsafe<{ same: boolean }[]>(`SELECT
      (details = $4::jsonb AND occurred_at = $5::timestamptz AND user_id IS NOT DISTINCT FROM $6::bigint) AS same
      FROM public.activity_logs WHERE target_table=$1 AND action=$2 AND target_id=$3 LIMIT 2`,
    formTarget, action, id, json, at, actor);
    if (count !== 1 || rows.length !== 1 || rows[0].same !== true) throw Error('FORM_MONITOR_READBACK_FAILED');
  }

  async function exists(tx: Tx, id: string) {
    const rows = await tx.$queryRawUnsafe<{ id: string }[]>(`SELECT target_id AS id FROM public.activity_logs
      WHERE target_table=$1 AND action=$2 AND target_id=$3 LIMIT 2`, formTarget, formAction, uuid.parse(id));
    if (rows.length > 1) throw Error('FORM_MONITOR_DUPLICATE_EVENT');
    return rows.length === 1;
  }

  async function escalated(tx: Tx, id: string) {
    const [row] = await tx.$queryRawUnsafe<{ blocked: boolean }[]>(`SELECT ${escalation} AS blocked FROM public.activity_logs e
      ${noticeJoin} WHERE e.target_table=$1 AND e.action=$2 AND e.target_id=$3 LIMIT 1`, formTarget, formAction, id);
    return row?.blocked ?? false;
  }

  async function state(tx: Tx, actor: string, id: string, blocked: boolean) {
    const [row] = await tx.$queryRawUnsafe<{ acked: boolean; shown: boolean }[]>(`
      SELECT coalesce(bool_or(action=$4),false) AS acked, coalesce(bool_or(action=$5),false) AS shown
      FROM public.activity_logs WHERE target_table=$1 AND user_id=$2::bigint AND details->>'eventId'=$3
        AND action IN ($4,$5) AND (NOT $6::boolean OR details->>'escalated'='true')`,
    formTarget, actor, id, ackAction, shownAction, blocked);
    return row.acked ? 'acknowledged' : row.shown ? 'shown' : 'pending';
  }

  return {
    record(current: Snapshot, initial: () => Snapshot, mapped: Record<Station, ReadonlySet<string>>,
      evidence: Partial<Record<Station, SyncEvidence>>) {
      return transaction(async tx => {
        const [stored] = await tx.$queryRawUnsafe<{ id: string; details: unknown; copies: bigint }[]>(`SELECT target_id AS id, details,
          (SELECT count(*) FROM public.activity_logs c WHERE c.target_table=$1 AND c.action=$2 AND c.target_id=l.target_id) AS copies
          FROM public.activity_logs l WHERE target_table=$1 AND action=$2 ORDER BY activity_id DESC LIMIT 1`, formTarget, baselineAction);
        if (stored && stored.copies !== 1n) throw Error('FORM_MONITOR_DUPLICATE_BASELINE');
        const previous = stored ? snapshotSchema.parse(stored.details) : initial();
        const snapshot = normalizeSnapshot(current);
        if (stored && Date.parse(snapshot.observedAt) < Date.parse(previous.observedAt)) throw Error('FORM_MONITOR_OBSERVATION_STALE');
        const events = diffSnapshots(previous, snapshot, mapped, evidence);
        if (!stored || JSON.stringify(previous.forms) !== JSON.stringify(snapshot.forms)) {
          await append(tx, baselineAction, randomUUID(), snapshot, snapshot.observedAt);
        }
        const fingerprint = (station: Station) => createHash('sha256')
          .update(JSON.stringify(snapshot.forms.filter(form => form.station === station))).digest('hex');
        for (const event of events) {
          const change = formEvent.parse({
            ...event, summary: summaryKind(event), fingerprint: fingerprint(event.station),
          });
          await append(tx, formAction, randomUUID(), {
            ...change, delivered: delivered(event.forms, event),
          }, snapshot.observedAt);
        }
        for (const [station, proof] of Object.entries(evidence) as [Station, SyncEvidence][]) {
          if (proof.compatibility === 'unknown' || events.some(event => event.station === station)) continue;
          const [event] = await tx.$queryRawUnsafe<{ id: string; proof: unknown; event: unknown }[]>(`
            SELECT e.target_id AS id, f.details AS proof, e.details AS event
            FROM public.activity_logs e
            LEFT JOIN LATERAL (SELECT details FROM public.activity_logs
              WHERE target_table=$1 AND action=$5 AND details->>'eventId'=e.target_id ORDER BY activity_id DESC LIMIT 1) f ON true
            WHERE e.target_table=$1 AND e.action=$2 AND e.details->>'station'=$3 AND e.details->>'fingerprint'=$4
            ORDER BY e.activity_id DESC LIMIT 1`, formTarget, formAction, station, fingerprint(station), formEvidenceAction);
          if (!event) continue;
          const original = formEvent.parse(event.event);
          if (!applicableEvidence(original.forms, proof)) continue;
          const prior = event.proof == null ? original : evidenceSchema.parse(event.proof);
          // Preserve a confirmed delivery on unchanged/no-write scans. Ignore run-id-only differences.
          if (prior.compatibility !== proof.compatibility || prior.issue !== proof.issue ||
              JSON.stringify(prior.problem) !== JSON.stringify(proof.problem) ||
              (!delivered(original.forms, prior) && delivered(original.forms, proof))) {
            await append(tx, formEvidenceAction, randomUUID(), {
              eventId: event.id, ...proof, delivered: delivered(original.forms, proof),
            }, snapshot.observedAt);
          }
        }
        return events.length;
      });
    },
    async claim(actor: string): Promise<FormNotice | null> {
      return transaction(async tx => {
        const rows = await tx.$queryRawUnsafe<{ id: string; event: unknown; proof: unknown; blocked: boolean }[]>(`
          SELECT e.target_id AS id, ${escalation} AS blocked, e.details AS event, latest.details AS proof
          FROM public.activity_logs e ${noticeJoin} WHERE e.target_table=$1 AND e.action=$2
          AND NOT EXISTS (SELECT 1 FROM public.activity_logs n WHERE n.target_table=$1 AND n.user_id=$3::bigint
            AND n.details->>'eventId'=e.target_id AND n.action IN ($4,$5)
            AND (NOT ${escalation} OR n.details->>'escalated'='true'))
          AND NOT EXISTS (SELECT 1 FROM public.activity_logs c WHERE c.target_table=$1 AND c.user_id=$3::bigint AND c.action=$6
            AND c.occurred_at > statement_timestamp() - $7::int * interval '1 second'
            AND NOT EXISTS (SELECT 1 FROM public.activity_logs n WHERE n.target_table=$1 AND n.user_id=$3::bigint
              AND (n.action=$5 OR (n.action=$4 AND n.occurred_at <= statement_timestamp() - interval '10 seconds'))
              AND n.details->>'eventId'=c.details->>'eventId'
              AND coalesce(n.details->>'escalated','false')=coalesce(c.details->>'escalated','false')))
          ORDER BY e.activity_id LIMIT 1`, formTarget, formAction, actor, shownAction, ackAction, claimAction, noticeLeaseSeconds);
        const [event] = rows;
        if (!event) return null;
        if (!await exists(tx, event.id)) throw Error('FORM_MONITOR_EVENT_MISSING');
        const token = randomUUID();
        await append(tx, claimAction, token, { eventId: event.id, escalated: event.blocked }, await databaseTime(tx), actor);
        return { id: event.id, ...describeNotice(event.event, event.proof), token };
      });
    },
    shown(actor: string, id: string, token: string) {
      return transaction(async tx => {
        if (!await exists(tx, id)) return false;
        const rows = await tx.$queryRawUnsafe<{ valid: boolean; blocked: boolean }[]>(`
          SELECT (user_id=$4::bigint AND details->>'eventId'=$5 AND
            occurred_at > statement_timestamp() - $6::int * interval '1 second') AS valid, coalesce(details->>'escalated','false')='true' AS blocked
          FROM public.activity_logs WHERE target_table=$1 AND action=$2 AND target_id=$3 LIMIT 2`,
        formTarget, claimAction, uuid.parse(token), actor, id, noticeLeaseSeconds);
        const blocked = rows[0]?.blocked ?? false;
        const prior = await state(tx, actor, id, blocked);
        if (prior !== 'pending') return true;
        if (rows.length !== 1 || !rows[0].valid) return false;
        await append(tx, shownAction, token, { eventId: id, escalated: blocked }, await databaseTime(tx), actor);
        return true;
      });
    },
    acknowledge(actor: string, id: string, claimToken?: string) {
      return transaction(async tx => {
        if (!await exists(tx, id)) return false;
        let blocked: boolean;
        if (claimToken) {
          // A click belongs to the dialog actually presented, even if a later proof arrived meanwhile.
          const claims = await tx.$queryRawUnsafe<{ blocked: boolean }[]>(`
            SELECT coalesce(details->>'escalated','false')='true' AS blocked
            FROM public.activity_logs WHERE target_table=$1 AND action=$2 AND target_id=$3
              AND user_id=$4::bigint AND details->>'eventId'=$5 LIMIT 2`,
          formTarget, claimAction, uuid.parse(claimToken), actor, id);
          if (claims.length !== 1) return false;
          blocked = claims[0].blocked;
        } else blocked = await escalated(tx, id);
        if (await state(tx, actor, id, blocked) !== 'acknowledged') {
          await append(tx, ackAction, randomUUID(), { eventId: id, escalated: blocked }, await databaseTime(tx), actor);
        }
        return true;
      });
    },
    status(actor: string, id: string) {
      return transaction(async tx => state(tx, actor, uuid.parse(id), await escalated(tx, id)), false);
    },
  };
}

async function databaseTime(tx: Tx) {
  const [row] = await tx.$queryRawUnsafe<{ at: Date }[]>('SELECT statement_timestamp() AS at');
  return row.at.toISOString();
}
