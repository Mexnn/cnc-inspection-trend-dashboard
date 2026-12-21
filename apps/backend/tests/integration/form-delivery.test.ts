import { test } from 'node:test';
import assert from 'node:assert/strict';
import { snapshot, mapped } from '../fixtures/form-monitor.js';
import * as metadata from '../../src/modules/form-monitor/metadata.js';
import { projectFormChange } from '../../src/modules/form-monitor/history.js';

const before = snapshot();
const arm = before.forms.find(form => form.station === 'ARM')!;
const after = snapshot([...before.forms, { ...arm, id: 2002, revision: 2,
  columns: [arm.columns[0], { ...arm.columns[1], name: 'new_point' }] }]);
const change = metadata.diffSnapshots(before, after, mapped)[0];
const runId = 'ab09078d-692f-4448-a30d-889ac79ab989';
const success = { runId, status: 'COMPLETE', commit: 'CONFIRMED', readback: 'CONFIRMED', succeededAt: after.observedAt };
const read = { compatibility: 'verified' as const, checkedForms: [2002], issue: null };
const row = { key: '1', at: after.observedAt, target: runId, station: 'ARM', summary: 'table',
  outcome: 'success' as const, details: { ...change, summary: 'table', fingerprint: 'a'.repeat(64) } };

test('delivery requires the exact form write and final commit and readback', () => {
  for (const report of [success, { ...success, commit: 'UNCONFIRMED' }, { ...success, readback: 'UNCONFIRMED' },
    { ...success, status: 'PARTIAL' }]) {
    const proof = metadata.finishEvidence(read, report, [2002]);
    const detail = projectFormChange({ ...row, proof });
    assert.equal(detail.fields.some(item => item.value.includes('ซิงก์สำเร็จ')), report === success);
  }
  for (const ids of [[], [999]]) {
    const proof = metadata.finishEvidence(read, success, ids);
    assert.doesNotMatch(JSON.stringify(projectFormChange({ ...row, proof })), /ซิงก์สำเร็จ/);
  }
  assert.doesNotMatch(JSON.stringify(projectFormChange({ ...row, proof: read })), /ซิงก์สำเร็จ/);
});
test('renamed mandatory and incompatible fields stay distinct, extra alone is not a blocker', () => {
  const proof = { compatibility: 'blocked', issue: 'HISTORICAL_SCHEMA_DRIFT', runId,
    problem: { formId: 2002, missing: ['cluster_1_0_t'], wrongType: ['rep_top_id'] } };
  const detail = projectFormChange({ ...row, outcome: 'failure', proof });
  assert.ok(detail.fields.some(x => x.label.includes('ขาด') && x.value === 'cluster_1_0_t'));
  assert.ok(detail.fields.some(x => x.label.includes('ชนิด') && x.value === 'rep_top_id'));
  assert.match(JSON.stringify(detail), /new_point/);
  assert.equal(metadata.applicableEvidence(change.forms, { ...read, checkedForms: [999] }), undefined);
  const extra = structuredClone(before);
  extra.forms[0].columns.push({ ...arm.columns[1], position: 3, name: 'extra_note' });
  assert.equal(metadata.summaryKind(metadata.diffSnapshots(before, extra, mapped)[0]), 'added');
});
test('only the offending station is blocked and repeat evidence does not reset notices', () => {
  const blocked = { compatibility: 'blocked' as const, issue: 'HISTORICAL_SCHEMA_DRIFT',
    problem: { formId: 2002, missing: ['rep_top_id'], wrongType: [] }, checkedForms: [2002] };
  const evidence = metadata.finishEvidence(blocked, { ...success, status: 'FAILED' }, []);
  assert.equal(metadata.noticePhase(read), 'initial');
  assert.equal(metadata.noticePhase(evidence), 'blocked');
  assert.equal(metadata.noticePhase({ ...evidence, runId: 'another' }), 'blocked');
  assert.equal(metadata.applicableEvidence(change.forms, { ...evidence, checkedForms: [3] }), undefined);
  assert.equal(metadata.applicableEvidence(change.forms, undefined), undefined);
});
