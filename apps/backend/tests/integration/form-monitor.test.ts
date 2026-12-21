import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../../src/app.js';
import { createAccessToken, createCsrfToken } from '../../src/modules/auth/security.js';
import { changeSummary, diffSnapshots, monitorInterval, stations, summaryKind } from '../../src/modules/form-monitor/metadata.js';
import { startFormMonitor, type MonitorStatus } from '../../src/modules/form-monitor/schedule.js';
import { formNoticeRouter } from '../../src/modules/form-monitor/router.js';
import { formMonitorState } from '../../src/modules/form-monitor/state.js';
import type { AuthConfig } from '../../src/modules/auth/router.js';
import { snapshot, mapped } from '../fixtures/form-monitor.js';

test('distinguishes revisions, physical materialization and comparison with the preceding version despite reverse IDs', () => {
  const initial = snapshot();
  const arm = initial.forms.find(form => form.station === 'ARM')!;
  const next = { ...structuredClone(arm), id: 212, revision: 2, publication: '1', catalog: null, columns: [], keys: [] };
  const draft = snapshot([...initial.forms, next]);
  assert.deepEqual(diffSnapshots(initial, draft, mapped)[0].forms[0].kinds, ['version']);
  const materialized = { ...next, publication: '2', catalog: arm.catalog, columns: arm.columns,
    keys: [{ ...arm.keys[0], name: 'report_212_pkey' }] };
  const newest = { ...materialized, id: 110, revision: 3,
    keys: [{ ...arm.keys[0], name: 'report_110_pkey' }] };
  const current = snapshot([...initial.forms, newest, materialized]);
  const changes = diffSnapshots(draft, current, mapped);
  assert.equal(changes.length, 1);
  assert.equal(summaryKind(changes[0]), 'table');
  assert.deepEqual(changes[0].forms[0].kinds, ['state', 'table']);
  assert.equal(changes[0].forms[0].comparedWith?.id, arm.id);
  assert.equal(changes[0].forms[1].comparedWith?.id, 212);
  assert.deepEqual(changes[0].forms[1].columns, []);
  assert.deepEqual(diffSnapshots(current, current, mapped), []);
});

test('tracks old-table shape, equal-count changes, point meanings, absence and reappearance', () => {
  const before = snapshot();
  const after = structuredClone(before);
  const form = after.forms[0];
  form.columns[0].type = 'bigint';
  form.columns[0].nullable = true;
  form.columns[1].name = 'cluster_1_8_t';
  form.definitions![0].address = 'A2';
  const change = diffSnapshots(before, after, mapped)[0].forms[0];
  assert.deepEqual(change.kinds, ['columns', 'definitions']);
  assert.equal(change.columns?.length, 3);
  assert.deepEqual(change.sourceOnly, ['cluster_1_8_t']);
  assert.equal(change.definitions?.[0].before?.address, 'A1');
  assert.equal(change.definitions?.[0].after?.address, 'A2');
  assert.equal(summaryKind(diffSnapshots(before, after, mapped)[0]), 'columns');
  const missing = structuredClone(after);
  Object.assign(missing.forms[0], { catalog: null, columns: [], keys: [] });
  assert.deepEqual(diffSnapshots(after, missing, mapped)[0].forms[0].kinds, ['table']);
  assert.deepEqual(diffSnapshots(missing, after, mapped)[0].forms[0].kinds, ['table']);
  assert.throws(() => diffSnapshots(before, { ...after, forms: after.forms.slice(1) }, mapped), /ROOT_CHANGED/);
  assert.throws(() => diffSnapshots(before, { ...after, identity: 'b'.repeat(64) }, mapped), /IDENTITY_CHANGED/);
  assert.throws(() => snapshot([...after.forms, { ...form, id: 999 }]), /AMBIGUOUS_FAMILY/);
  form.definitions = null;
  assert.throws(() => diffSnapshots(before, after, mapped), /DEFINITIONS_UNCONFIRMED/);
});

test('summarizes added and removed columns separately for every station', () => {
  const before = snapshot();
  const after = structuredClone(before);
  for (const form of after.forms) form.columns.pop();

  const removed = diffSnapshots(before, after, mapped);
  const added = diffSnapshots(after, before, mapped);
  assert.deepEqual(removed.map(change => change.station), [...stations]);
  assert.deepEqual(removed.map(change => changeSummary(change.station, summaryKind(change))),
    stations.map(station => 'ตรวจพบการลบคอลัมน์ในสถานี ' + station));
  assert.deepEqual(added.map(change => changeSummary(change.station, summaryKind(change))),
    stations.map(station => 'ตรวจพบการเพิ่มคอลัมน์ในสถานี ' + station));
});

function fakeClock() {
  let now = Date.parse(snapshot().observedAt);
  let next: { fn: () => void; delay: number } | undefined;
  return {
    now: () => now,
    after(fn: () => void, delay: number) {
      const scheduled = { fn, delay };
      next = scheduled;
      return () => { if (next === scheduled) next = undefined; };
    },
    get delay() { return next?.delay; },
    async tick() {
      const event = next!;
      next = undefined;
      now += event.delay;
      event.fn();
      await new Promise<void>(resolve => setImmediate(resolve));
    },
  };
}

test('monitor scans independently, defers behind Sync and uses due Sync metadata without a duplicate Factory read', async () => {
  const clock = fakeClock();
  const observations: MonitorStatus[] = [];
  let acquired = 0, cleaned = 0, captures = 0, recorded = 0, busy = false;
  const fresh = () => snapshot(undefined, new Date(clock.now()).toISOString());
  const monitor = startFormMonitor({
    clock, syncNear: () => busy,
    acquire: async () => { acquired++; return { verify: async () => {}, close: async () => { cleaned++; } }; },
    capture: async () => { captures++; return fresh(); },
    record: async () => { recorded++; },
    publish: status => observations.push(status),
  });
  await clock.tick();
  assert.deepEqual([acquired, captures, cleaned, recorded], [1, 1, 1, 1]);
  assert.equal(clock.delay, monitorInterval - 1000);
  busy = true;
  await clock.tick();
  assert.equal(observations.at(-1)?.state, 'deferred');
  assert.equal(monitor.wantsSyncMetadata(), true);
  monitor.offer({ snapshot: fresh(), evidence: {} });
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual([acquired, captures, cleaned, recorded], [1, 1, 1, 2]);
  assert.equal(observations.at(-1)?.source, 'direct-sync');
  assert.equal(clock.delay, monitorInterval);
  await monitor.stop();
  assert.equal(clock.delay, undefined);
});

test('keeps the same pending verified capture on a failed storage write, then clears health on confirmation', async () => {
  const clock = fakeClock();
  const observations: MonitorStatus[] = [];
  const candidates: unknown[] = [];
  const monitor = startFormMonitor({
    clock, syncNear: () => false, acquire: async () => ({ verify: async () => {}, close: async () => {} }),
    capture: async () => snapshot(undefined, new Date(clock.now()).toISOString()),
    record: async value => { candidates.push(value.snapshot); if (candidates.length === 1) throw Error('write'); },
    publish: status => observations.push(status),
  });
  await clock.tick();
  assert.equal(observations.at(-1)?.state, 'stale');
  await clock.tick();
  assert.equal(candidates[0], candidates[1]);
  assert.equal(observations.at(-1)?.state, 'verified');
  await monitor.stop();
});

test('replays a verified outbox snapshot after worker restart before taking a fresh snapshot', { timeout: 5000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'form-monitor-outbox-'));
  const file = join(directory, 'state.json');
  const key = 'b'.repeat(64);
  const saved = formMonitorState(key, file);
  const clock = fakeClock();
  let captures = 0, records = 0;
  const capture = async () => {
    captures++;
    return snapshot(undefined, new Date(clock.now()).toISOString());
  };
  const base = { clock, syncNear: () => false, acquire: async () => ({ verify: async () => {}, close: async () => {} }),
    capture, persist: saved.save };
  try {
    let report = () => {};
    const failed = new Promise<void>(resolve => { report = resolve; });
    const first = startFormMonitor({ ...base, record: async () => { throw Error('storage unavailable'); },
      publish(status) { if (status.state === 'stale') report(); } });
    await clock.tick();
    await failed;
    await first.stop();
    const checkpoint = await saved.load();
    assert.ok(checkpoint?.pending);
    await assert.rejects(() => formMonitorState('c'.repeat(64), file).load(), /STATE_IDENTITY_CHANGED/);
    const verified = new Promise<void>(resolve => { report = resolve; });
    const recovered = startFormMonitor({ ...base, checkpoint, record: async () => { records++; },
      publish(status) { if (status.state === 'verified') report(); } });
    await clock.tick();
    await verified;
    assert.equal(records, 1);
    assert.equal(captures, 1);
    assert.equal((await saved.load())?.pending, undefined);
    await clock.tick();
    await recovered.stop();
    assert.equal(captures, 2);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('Admin alone can claim, confirm presentation or acknowledge with session-bound CSRF and a server actor', async () => {
  const config = { accessSecret: 'a'.repeat(64), csrfSecret: 'b'.repeat(64), issuer: 'qa', audience: 'qa',
    secure: false, origin: 'http://127.0.0.1' } as AuthConfig;
  let role: 'admin' | 'viewer' = 'viewer';
  const calls: string[][] = [];
  const server = createApp([formNoticeRouter(config, async () => ({
    userId: '7', employeeId: '007', fullName: 'Fixture', role, isActive: true,
  }), {
    claim: async actor => { calls.push(['claim', actor]); return null; },
    shown: async (...args) => { calls.push(['shown', ...args]); return true; },
    acknowledge: async (...args) => { calls.push(['ack', ...args.filter((x): x is string => x !== undefined)]); return true; },
  })]).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const url = origin + '/api/v1/admin/form-notices/';
  const nonce = 'a'.repeat(43);
  const session = 'test-form-monitor-session';
  const auth = 'access_token=' + createAccessToken('7', session, config) + '; csrf_nonce=' + nonce;
  const csrf = createCsrfToken(nonce, session, config.csrfSecret);
  const send = (action: string, body: unknown, cookie = auth, originHeader = config.origin, token = csrf) =>
    fetch(url + action, { method: 'POST', body: JSON.stringify(body),
      headers: { origin: originHeader, cookie, 'Content-Type': 'application/json', 'x-csrf-token': token } });
  try {
    const eventId = '201f98c0-fc18-4577-bc00-000000000001';
    for (const [action, body] of [['claim', {}], ['shown', { eventId, token: eventId }], ['acknowledge', { eventId }]] as const) {
      assert.equal((await send(action, body, '')).status, 401);
      assert.equal((await send(action, body)).status, 403);
    }
    assert.deepEqual(calls, []);
    role = 'admin';
    assert.equal((await send('claim', {}, auth, 'http://other.invalid')).status, 403);
    assert.equal((await send('claim', {}, auth, config.origin, '')).status, 403);
    assert.equal((await send('claim', { actor: '8' })).status, 400);
    assert.equal((await send('claim', {})).status, 200);
    assert.equal((await send('shown', { eventId, token: eventId })).status, 200);
    assert.equal((await send('acknowledge', { eventId })).status, 200);
    assert.equal((await send('acknowledge', { eventId, claimToken: eventId })).status, 200);
    assert.deepEqual(calls, [['claim', '7'], ['shown', '7', eventId, eventId], ['ack', '7', eventId], ['ack', '7', eventId, eventId]]);
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
});
