import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { PrismaPg } from '@prisma/adapter-pg';
import pg from 'pg';
import { PrismaClient } from '../../src/generated/prisma/client.js';
import { createWebsiteDashboardReadDatabase } from '../../src/config/website-dashboard-read-only.js';
import { createFormMonitorStore, formAction, formTarget } from '../../src/modules/form-monitor/store.js';
import { createLogDatabase } from '../../src/modules/system-log/database.js';
import { createSystemLogRepository } from '../../src/modules/system-log/repository.js';
import { mapped, snapshot } from '../fixtures/form-monitor.js';

const port = Number(process.env.CNC_FORM_MONITOR_FIXTURE_PORT ?? 0);
test('isolated no-DDL store rolls back together, retries without duplicates, pages history and delivers per Admin', { skip: !port }, async () => {
  const connection = { host: '127.0.0.1', port, database: 'form_monitor_fixture', password: '', connectionTimeoutMillis: 3000 };
  const owner = new pg.Client({ ...connection, user: 'fixture_owner' });
  const app = new PrismaClient({ adapter: new PrismaPg({ ...connection, user: 'fixture_form', max: 3, options: '-c timezone=UTC' }) });
  await owner.connect();
  try {
    assert.deepEqual((await owner.query('SELECT current_database() AS db, current_user AS role')).rows,
      [{ db: 'form_monitor_fixture', role: 'fixture_owner' }]);
    assert.equal((await owner.query("SELECT to_regclass('public.activity_logs') AS existing")).rows[0].existing, null);
    for (const name of ['001-website.sql', '002-system-log-event-key.sql']) {
      await owner.query(await readFile(new URL('../../../../database/app-migrations/' + name, import.meta.url), 'utf8'));
    }
    await owner.query(`
      CREATE ROLE fixture_form LOGIN;
      GRANT SELECT, INSERT ON public.activity_logs TO fixture_form;
      GRANT USAGE ON SEQUENCE public.activity_logs_activity_id_seq TO fixture_form;
      GRANT SELECT (user_id, display_name) ON public.users TO fixture_form;
      INSERT INTO public.users(user_id, username, password_hash, display_name)
      VALUES (7,'7','FIXTURE','Admin A'), (8,'8','FIXTURE','Admin B'), (9,'9','FIXTURE','Admin C');
    `);
    const store = createFormMonitorStore(app);
    const initial = snapshot(undefined, '2026-12-13T07:00:00.000Z');
    assert.equal(await store.record(initial, () => initial, mapped, {}), 0);
    assert.equal(await store.record(initial, () => initial, mapped, {}), 0);
    const count = async () => (await owner.query('SELECT count(*)::int FROM public.activity_logs WHERE target_table=$1', [formTarget])).rows[0].count;
    assert.equal(await count(), 1);
    assert.equal(await store.claim('7'), null);
    const current = structuredClone(initial);
    current.forms[0].columns[1].nullable = false;
    current.observedAt = '2026-12-13T07:15:00.000Z';
    await owner.query(`ALTER TABLE public.activity_logs ADD CONSTRAINT fixture_block_form_event CHECK (action <> 'FACTORY_FORM_CHANGED')`);
    await assert.rejects(() => store.record(current, () => initial, mapped, {}));
    assert.equal(await count(), 1);
    await owner.query('ALTER TABLE public.activity_logs DROP CONSTRAINT fixture_block_form_event');
    assert.equal(await store.record(current, () => initial, mapped, {}), 1);
    const restarted = createFormMonitorStore(app);
    assert.equal(await restarted.record(current, () => { throw Error('must reuse stored baseline'); }, mapped, {}), 0);
    assert.equal(await count(), 3);
    const original = await store.claim('9');
    assert.ok(original);
    assert.equal(await store.shown('9', original.id, original.token), true);
    // The initial dialog remains open while Sync discovers the blocker.
    assert.equal(await restarted.claim('9'), null);
    const later = { ...current, observedAt: '2026-12-13T07:30:00.000Z' };
    assert.equal(await restarted.record(later, () => initial, mapped,
      { ARM: { compatibility: 'blocked', issue: 'HISTORICAL_FIELD_MEANING_DRIFT' } }), 0);
    assert.equal(await restarted.record(later, () => initial, mapped,
      { ARM: { compatibility: 'blocked', issue: 'HISTORICAL_FIELD_MEANING_DRIFT' } }), 0);
    assert.equal(await count(), 6);
    assert.equal(await store.acknowledge('9', original.id, original.token), true);
    assert.equal(await store.status('9', original.id), 'pending');
    const escalated = await restarted.claim('9');
    assert.ok(escalated && escalated.id === original.id && escalated.summary === 'blocked');
    assert.equal(await store.claim('9'), null);
    assert.equal(await store.shown('9', escalated.id, escalated.token), true);
    assert.equal(await store.acknowledge('9', escalated.id, escalated.token), true);
    assert.equal(await store.status('9', escalated.id), 'acknowledged');
    assert.equal(await store.claim('9'), null);

    const read = createWebsiteDashboardReadDatabase((work, options) => app.$transaction(work, options));
    let observationTime = current.observedAt;
    const repo = createSystemLogRepository(createLogDatabase(read), () => null, undefined, () => ({
      state: 'verified', observedAt: observationTime, attemptedAt: observationTime, source: 'metadata', reason: null,
    }));
    const changed = await repo.list('7', { category: 'forms', outcome: 'unknown' });
    assert.equal(changed.items.length, 0);
    assert.deepEqual(changed.blockedStations, ['ARM']);
    assert.equal(changed.latestFormChanged, true, 'the outcome filter cannot hide a detected change');
    observationTime = later.observedAt;
    const unchanged = await repo.list('7', { category: 'forms' });
    assert.equal(unchanged.latestFormChanged, false, 'earlier events and later evidence are not new form changes');
    const page = await repo.list('7', { category: 'forms', actor: 'System', outcome: 'failure' });
    assert.equal(page.items.length, 1);
    assert.equal(page.items[0].actionCode, formAction);
    assert.equal(page.items[0].formStation, 'ARM');
    assert.deepEqual(page.items[0].formChanges, { tables: [{
      previous: 'public.report_2', current: 'public.report_2', moreColumns: 0,
      columns: [{ before: 'cluster_1_0_t · text · ตำแหน่ง 2 · รับ NULL', after: 'cluster_1_0_t · text · ตำแหน่ง 2 · ห้าม NULL' }],
    }], moreTables: 0 });
    assert.equal((await repo.list('7', { category: 'forms', actor: 'ระบบตรวจพบ' })).items.length, 1);
    const detail = await repo.detail('7', page.items[0].id, page.snapshot);
    assert.ok(detail?.fields.some(field => field.value === 'HISTORICAL_FIELD_MEANING_DRIFT'));
    assert.equal((await repo.list('7', {})).items.filter(item => item.category === 'forms').length, 1);

    const claims = await Promise.allSettled([store.claim('7'), restarted.claim('7')]);
    const notices = claims.flatMap(claim => claim.status === 'fulfilled' && claim.value ? [claim.value] : []);
    assert.equal(notices.length, 1);
    const [first] = notices;
    assert.equal(first.id, detail?.reference);
    assert.equal(await restarted.claim('7'), null);
    assert.equal(await restarted.shown('8', first.id, first.token), false);
    // Simulate a tab that closed after the claim response and before presentation.
    await owner.query("UPDATE public.activity_logs SET occurred_at = now() - interval '36 seconds' WHERE target_id=$1", [first.token]);
    const recovered = await restarted.claim('7');
    assert.ok(recovered && recovered.token !== first.token);
    assert.equal(await store.shown('7', first.id, first.token), false);
    assert.equal(await restarted.shown('7', recovered.id, recovered.token), true);
    assert.equal(await store.shown('7', recovered.id, recovered.token), true);
    assert.equal(await restarted.status('7', recovered.id), 'shown');
    assert.equal(await store.claim('7'), null);
    const unseen = await restarted.claim('8');
    assert.equal(unseen?.id, recovered.id);
    assert.equal(await restarted.acknowledge('8', recovered.id), true);
    assert.equal(await store.acknowledge('8', recovered.id), true);
    assert.equal(await store.status('8', recovered.id), 'acknowledged');
    assert.equal(await store.status('7', recovered.id), 'shown');
    assert.equal(await store.acknowledge('7', recovered.id), true);
    assert.equal(await store.status('7', recovered.id), 'acknowledged');

    const readOnly = { compatibility: 'verified' as const, issue: null, checkedForms: [2],
      runId: 'a13b4bd5-37bf-4013-a2b5-733c00864847' };
    await store.record(later, () => initial, mapped, { ARM: readOnly });
    assert.equal((await repo.list('7', { category: 'forms', outcome: 'success' })).items.length, 0);
    await store.record(later, () => initial, mapped, { ARM: { ...readOnly, written: [2] } });
    assert.equal((await repo.list('7', { category: 'forms', outcome: 'success' })).items.length, 1);

    for (let i = 0; i < 16; i++) {
      const later = structuredClone(current);
      later.observedAt = new Date(Date.parse(current.observedAt) + (i + 2) * 900_000).toISOString();
      later.forms[0].columns[1].type = i % 2 === 0 ? 'character varying(20)' : 'text';
      assert.equal(await store.record(later, () => initial, mapped, {}), 1);
    }
    const firstPage = await repo.list('7', { category: 'forms' });
    assert.equal(firstPage.items.length, 15);
    assert.ok(firstPage.nextCursor);
    const secondPage = await repo.list('7', {}, firstPage.nextCursor);
    assert.equal(new Set([...firstPage.items, ...secondPage.items].map(item => item.id)).size, 17);
    assert.ok(firstPage.items.every(item => item.actionCode === formAction));
  } finally {
    await app.$disconnect();
    await owner.end();
  }
});
