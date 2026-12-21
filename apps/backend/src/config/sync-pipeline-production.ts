import { statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { loadDatabaseConfig } from '../../../../config/database-config.mjs';
import { createReadOnlyClient, probeSql, verifyProbe } from './database-probe.js';
import { openSyncCommitJournal, websiteSyncPendingFile } from './website-sync-journal.js';
import { readLatestSyncInterval } from '../modules/sync/sync-schedule.js';
import { acquireSyncPipelineLease } from '../modules/sync/sync-pipeline-lock.js';
import { maskedSyncError } from '../modules/sync/sync-pipeline.js';
import type { SyncStage } from '../modules/sync/sync-pipeline-state.js';
import { selectPostgresTransport } from './postgres-connection.js';
import { websiteVerificationIdentitySQL } from './website-connection-verification.js';
import { loadDirectSyncEvidence } from './sync-evidence.js';
import { readFactoryForWebsite } from './website-sync-source.js';
import { canonicalIdentity, checkpointFile, syncWebsiteStations } from './website-sync.js';
import { inventoryBaseline, readFactoryFormMetadata } from './factory-form-metadata.js';
import { finishEvidence, type Station } from '../modules/form-monitor/metadata.js';
import type { createFormMonitorStore } from '../modules/form-monitor/store.js';
import type { Observation, startFormMonitor } from '../modules/form-monitor/schedule.js';

function stageStatus(report: { status: string; commit: string; readback: string; succeededAt: string | null }): SyncStage['status'] {
  if (report.status === 'COMPLETE' && report.commit === 'CONFIRMED' && report.readback === 'CONFIRMED' && report.succeededAt)
    return 'COMPLETE';
  if (report.status === 'PARTIAL' && report.commit === 'CONFIRMED' && report.readback === 'CONFIRMED')return 'PARTIAL';
  if (report.status === 'BUSY') return 'BUSY';
  return report.commit === 'UNCONFIRMED' || report.commit === 'CONFIRMED' ? 'UNCONFIRMED' : 'FAILED';
}

function stageMetadata(report: { status: string; commit: string; readback: string; attemptedAt: string;
  succeededAt: string | null; elapsedMs: number; error: string | null }) {
  const status = stageStatus(report);
  return { status, attempt: report.attemptedAt, success: status === 'COMPLETE' ? report.succeededAt : null,
    elapsedMs: report.elapsedMs, error: report.error ? maskedSyncError(report.error) : null };
}

type WebsiteStageReport = Pick<Awaited<ReturnType<typeof syncWebsiteStations>>,
  'status' | 'commit' | 'readback' | 'attemptedAt' | 'succeededAt' | 'elapsedMs' | 'error' | 'source' | 'stations'>;

function recordWebsiteSyncStage(report: WebsiteStageReport): SyncStage {
  const source = report.source;
  const snapshot = source?.status === 'COMPLETE' && source.identityVerified && source.rollback === 'CONFIRMED' &&
    source.close === 'CONFIRMED' && source.stations.length === 3 && source.stations.every(item => item.endOfStream)
    ? source.snapshot : null;
  return { ...stageMetadata(report), stations: source?.stations.map(totals => {
    const row = report.stations.find(item => item.station === totals.station)!;
    return { station: row.station, scanned: totals.rows, persisted: row.persistedRows,
      insert: row.persistedParity ? row.insert : 0, update: row.persistedParity ? row.update : 0,
      skip: row.persistedParity ? row.skip : 0, excluded: snapshot ? totals.excluded : null,
      deleteIneligible: row.persistedParity ? row.deleteIneligible : 0, held: row.held, reasons: totals.reasons,
      ...(row.persistedParity && row.deleteIneligible > 0 && {removedReasons:row.removedReasons}),
      ...(row.held > 0 && { holdReasons: row.holdReasons }) };
  }) ?? [], ...(source?.scopeChanges?.length || source?.scopeIssue ? {
    scope: { changes: source.scopeChanges?.slice(0, 24) ?? [], issue: source.scopeIssue ? {
      relation: source.scopeIssue.relation, columns: source.scopeIssue.columns?.slice(0, 24),
    } : null, truncated: (source.scopeChanges?.length ?? 0) > 24 || (source.scopeIssue?.columns?.length ?? 0) > 24 },
  } : {}) };
}

async function recoverPending(path: string) {
  try { statSync(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw Error('SYNC_PENDING_UNAVAILABLE', { cause: error });
  }
  const config = loadDatabaseConfig('website');
  const reference = canonicalIdentity(config);
  const transport = selectPostgresTransport('website', config.host);
  const db = createReadOnlyClient(config, transport);
  try {
    await db.connect();
    if (verifyProbe(await db.query(probeSql), config, transport) !== 'OK') throw Error('SYNC_PENDING_TARGET_INVALID');
    const { rows: [identity] } = await db.query(websiteVerificationIdentitySQL);
    if (identity?.owner !== reference.expectedDatabaseOwner || identity.marker !== reference.expectedDatabaseMarker ||
      identity.database !== config.database || identity.sessionLogin !== config.login || identity.currentRole !== config.login)
      throw Error('SYNC_PENDING_TARGET_INVALID');
    await openSyncCommitJournal(config, path).reconcile(db.query.bind(db),checkpointFile);
  } finally { await db.end(); }
}

export function prepareProductionSync() {
  const { source, history, plans } = loadDirectSyncEvidence();
  const factory = loadDatabaseConfig('factory');
  const website = loadDatabaseConfig('website');
  if(factory.host===website.host&&factory.port===website.port&&factory.database===website.database)
    throw Error('DIRECT_TARGETS_NOT_DISTINCT');
  const stationColumns = (station: Station) => new Set(plans.find(plan => plan.station === station)!.columns.map(col => col.name));
  const mapped = { CENTER: stationColumns('CENTER'), ARM: stationColumns('ARM'), BOOM: stationColumns('BOOM') };
  const formMonitorTarget = createHash('sha256').update(JSON.stringify([factory, website].map(config =>
    [config.host, config.port, config.database, config.login]).concat([
    [canonicalIdentity(website).expectedDatabaseMarker],
  ]))).digest('hex');
  return { acquire: acquireSyncPipelineLease, schedule: {intervalMs:readLatestSyncInterval()},
    formMonitorTarget,
    formMetadata: () => readFactoryFormMetadata(factory, history),
    recordForms: (store: ReturnType<typeof createFormMonitorStore>, observation: Observation) =>
      store.record(observation.snapshot, () => inventoryBaseline(history, observation.snapshot), mapped, observation.evidence),
    async recover() {
      await recoverPending(websiteSyncPendingFile);
    },
    async direct(runId: string, verify?:()=>Promise<void>,monitor?: Pick<ReturnType<typeof startFormMonitor>, 'wantsSyncMetadata' | 'offer'>): Promise<SyncStage> {
      // Retain only form identifiers from the final attempt. Never publish a pre-commit success.
      const written = new Map<Station, number[]>();
      let captured: Observation | undefined;
      const report = await syncWebsiteStations({ runId, plans, verify,
        onPersistedForms: (station, ids) => written.set(station, ids),
        readSource: (selected, keys) => {
          captured = undefined;
          written.clear();
          return readFactoryForWebsite(factory, source, history, selected, monitor && {
            wantsSyncMetadata: monitor.wantsSyncMetadata, offer: observation => { captured = observation; },
          }, keys);
        } });
      if (captured && monitor) {
        for (const station of Object.keys(captured.evidence) as Station[]) {
          const proof = captured.evidence[station];
          if (proof) captured.evidence[station] = finishEvidence(proof, report, written.get(station) ?? []);
        }
        monitor.offer(captured);
      }
      return recordWebsiteSyncStage(report);
    },
  };
}
