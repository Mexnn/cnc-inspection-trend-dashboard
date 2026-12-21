import { monitorInterval, type Snapshot, type Station, type SyncEvidence } from './metadata.js';
import type { SyncPipelineLease } from '../sync/sync-pipeline-lock.js';
import type { FormMonitorState } from './state.js';

export type Observation = { snapshot: Snapshot; evidence: Partial<Record<Station, SyncEvidence>> };
export type MonitorStatus = {
  state: 'waiting' | 'verified' | 'deferred' | 'stale';
  observedAt: string | null;
  attemptedAt: string | null;
  source: 'metadata' | 'direct-sync' | null;
  reason: string | null;
};
type Clock = { now(): number; after(fn: () => void, delay: number): () => void };
const systemClock: Clock = { now: Date.now, after(fn, delay) {
  const timer = setTimeout(fn, delay);
  return () => clearTimeout(timer);
} };

export function startFormMonitor(options: {
  acquire(): Promise<SyncPipelineLease>;
  syncNear(): boolean;
  capture(): Promise<Snapshot>;
  record(observation: Observation): Promise<unknown>;
  publish(status: MonitorStatus): void;
  checkpoint?: FormMonitorState;
  persist?(checkpoint: FormMonitorState): Promise<void>;
  clock?: Clock;
}) {
  const clock = options.clock ?? systemClock;
  let due = clock.now();
  let stopped = false;
  let cancel = () => {};
  let running: Promise<void> | undefined;
  let pending = options.checkpoint?.pending;
  let status: MonitorStatus = { observedAt: null, attemptedAt: null, source: null, ...options.checkpoint?.status,
    state: 'waiting', reason: options.checkpoint ? 'FORM_MONITOR_RECOVERING' : null };
  const isoNow = () => new Date(clock.now()).toISOString();

  function publish(change: Partial<MonitorStatus>) {
    status = { ...status, ...change };
    options.publish(status);
  }
  function arm(delay: number) {
    cancel();
    if (!stopped) cancel = clock.after(() => { if (!running) run(); }, delay);
  }
  async function scan() {
    publish({ attemptedAt: isoNow() });
    if (options.syncNear()) return false;
    let lease: SyncPipelineLease | undefined;
    let snapshot: Snapshot;
    try {
      lease = await options.acquire();
      if (stopped) return false;
      await lease.verify();
      snapshot = await options.capture();
      await lease.verify();
    } catch (error) {
      if (error instanceof Error && error.message === 'SYNC_PIPELINE_BUSY') return false;
      throw error;
    } finally {
      await lease?.close();
    }
    pending = { snapshot, source: 'metadata', evidence: {} };
    return true;
  }
  async function cycle() {
    let delay = 60_000;
    try {
      if (!pending && !await scan()) {
        publish({ state: 'deferred', reason: 'FORM_MONITOR_FACTORY_BUSY' });
        delay = 15_000;
        return;
      }
      if (!pending) return;
      await options.persist?.({ status, pending });
      if (stopped) return;
      await options.record(pending);
      const { snapshot, source } = pending;
      const now = clock.now();
      const observedAt = snapshot.observedAt;
      const stale = now - Date.parse(observedAt) >= monitorInterval + 60_000;
      const confirmed: MonitorStatus = { ...status, state: stale ? 'stale' : 'verified', source, observedAt,
        reason: stale ? 'FORM_MONITOR_OBSERVATION_STALE' : null };
      await options.persist?.({ status: confirmed });
      const recovered = options.checkpoint?.pending === pending;
      pending = undefined;
      publish(confirmed);
      due = stale || recovered ? now + 1_000
        : due > now + 2_000 ? due : due + monitorInterval * Math.max(1, Math.floor((now - due) / monitorInterval) + 1);
      delay = Math.max(1, due - now);
    } catch (error) {
      const value = error instanceof Error ? error.message : '';
      const reason = /^FORM_MONITOR_[A-Z_]+$/.test(value) ? value : pending
        ? 'FORM_MONITOR_STORAGE_UNAVAILABLE' : 'FORM_MONITOR_METADATA_UNAVAILABLE';
      publish({ state: 'stale', reason });
    } finally { arm(delay); }
  }
  function run() {
    if (!stopped) running = cycle().finally(() => { running = undefined; });
  }
  const wantsSyncMetadata = () => !stopped && !pending && !running && clock.now() >= due - 2_000;
  publish({});
  arm(1_000);
  return {
    wantsSyncMetadata,
    offer(observation: Observation) {
      const hasResult = Object.values(observation.evidence).some(proof => proof.runId);
      if (stopped || pending || running || (!hasResult && !wantsSyncMetadata()) || clock.now() - Date.parse(observation.snapshot.observedAt) > 120_000) return;
      pending = { ...observation, source: 'direct-sync' };
      cancel();
      run();
    },
    async stop() {
      stopped = true;
      cancel();
      await running;
    },
  };
}
