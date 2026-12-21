import type { EventDetail, Outcome } from '../system-log/contract.js';
import { systemActor } from '../system-log/sync-event-detail.js';
import { formAction, formEvent, summaryKinds } from './store.js';
import { delivered, evidenceSchema, stationSchema, type FormChange } from './metadata.js';
import { changeSummary } from './summary.js';
import { z } from 'zod';

type Descriptor = NonNullable<FormChange['after']>;
const tableName = (form: Descriptor | null) => form?.catalog ? 'public.report_' + form.id : null;
const reference = (form: Descriptor | null) => form ? [
  '#' + form.id, 'Rev. ' + form.revision, tableName(form) ?? 'ยังไม่พบตารางในแค็ตตาล็อก',
  form.deleted !== '0' ? 'ทำเครื่องหมายลบ' : form.publication === '2' ? 'เผยแพร่แล้ว' : 'ยังไม่เผยแพร่ (สถานะ ' + form.publication + ')',
  ...(form.catalog ? [form.catalog.kind === 'r' && form.catalog.persistence === 'p' && !form.catalog.inherited
    ? 'ตารางปกติ' : 'โครงสร้างตารางต้องตรวจสอบ'] : []),
].join(' · ') : 'ไม่มีในผลตรวจครั้งก่อน';
const field = (label: string, value: string) => ({ label, value });
const columnText = (value: NonNullable<NonNullable<FormChange['columns']>[number]['after']>) =>
  value.name + ' · ' + value.type + ' · ตำแหน่ง ' + value.position + ' · ' + (value.nullable ? 'รับ NULL' : 'ห้าม NULL');
const definitionText = (value: NonNullable<NonNullable<FormChange['definitions']>[number]['after']>) =>
  [value.sheet + '/' + value.cluster, value.label, value.address, value.type].filter(Boolean).join(' · ');

function renderChanges<T>(items: { before: T | null; after: T | null }[] | null, render: (value: T) => string) {
  if (items === null) return 'ไม่มีข้อมูลที่ยืนยันได้สำหรับเปรียบเทียบ';
  if (!items.length) return 'ไม่พบการเปลี่ยนแปลง';
  return items.map(({ before, after }) => before && after ? render(before) + ' → ' + render(after)
    : before ? 'ลบ · ' + render(before) : after ? 'เพิ่ม · ' + render(after) : '').join('\n');
}

export function projectFormChange(row: {
  key: string; at: string; target?: string; station?: string; summary?: string; outcome: Outcome; details?: unknown; proof?: unknown;
}, preview = false): EventDetail {
  const station = stationSchema.parse(row.station);
  const kind = z.enum(summaryKinds).parse(row.summary);
  const event: EventDetail = { id: 'form:' + row.key, reference: z.uuid().parse(row.target), source: 'form', category: 'forms',
    occurredAt: row.at, actor: systemActor, actionCode: formAction, outcome: row.outcome,
    labelTh: changeSummary(station, kind), formStation: station, fields: [] };
  if (row.details == null) return event;
  const parsed = formEvent.safeParse(row.details);
  if (!parsed.success) {
    if (preview) return event;
    throw parsed.error;
  }
  const change = parsed.data;
  const proof = row.proof == null ? change : evidenceSchema.parse(row.proof);
  const synced = delivered(change.forms, proof);
  const problem = proof.compatibility === 'blocked' && change.forms.some(f => f.after?.id === proof.problem?.formId)
    ? proof.problem : undefined;
  const status = synced ? 'ซิงก์สำเร็จ · ยืนยันการเขียนและตรวจผลปลายทางแล้ว'
    : proof.compatibility === 'verified' ? 'Direct Sync ยืนยันการอ่านข้อมูลต้นทาง · ยังไม่ยืนยันการเขียนปลายทาง'
    : proof.compatibility === 'blocked' ? 'ซิงก์ติดปัญหา · รอบรวมยังไม่สำเร็จ' : 'รอข้อมูลจาก Direct Sync';
  if (proof.compatibility !== 'unknown') event.formStatus = status;
  if (preview) {
    const forms = problem ? [...change.forms].sort((a, b) =>
      Number(b.after?.id === problem.formId) - Number(a.after?.id === problem.formId)) : change.forms;
    const tableLimit = 2;
    const columnLimit = 4;
    event.formChanges = {
      tables: forms.slice(0, tableLimit).map(item => ({
        previous: tableName(item.comparedWith) ?? tableName(item.before),
        current: tableName(item.after),
        columns: item.columns?.slice(0, columnLimit).map(({ before, after }) => ({
          before: before ? columnText(before) : null,
          after: after ? columnText(after) : null,
        })) ?? null,
        moreColumns: Math.max(0, (item.columns?.length ?? 0) - columnLimit),
      })),
      moreTables: Math.max(0, forms.length - tableLimit),
    };
    return event;
  }
  event.fields = [field('สถานี', change.station), field('สถานะความเข้ากันได้', status)];
  if (proof.runId) event.fields.push(field('รอบ Direct Sync', proof.runId));
  if (problem) {
    event.fields.push(field('ตารางต้นเหตุ · ' + station, 'public.report_' + problem.formId));
    if (problem.missing.length) event.fields.push(field('คอลัมน์จำเป็นที่ขาด', problem.missing.join(', ')));
    if (problem.wrongType.length) event.fields.push(field('คอลัมน์ที่ชนิดข้อมูลไม่ตรง', problem.wrongType.join(', ')));
  }
  if (proof.issue) event.fields.push(field('รหัสผลตรวจ Direct Sync', proof.issue));
  for (const item of change.forms) {
    const suffix = ' · แบบตรวจ #' + (item.after?.id ?? item.before?.id);
    event.fields.push(field('ก่อนเปลี่ยน' + suffix, reference(item.before)), field('เมื่อตรวจพบ' + suffix, reference(item.after)));
    if (item.comparedWith && item.comparedWith.id !== item.before?.id)
      event.fields.push(field('ตารางเวอร์ชันก่อนหน้า' + suffix, reference(item.comparedWith)));
    event.fields.push(field('คอลัมน์' + suffix, renderChanges(item.columns, columnText)));
    event.fields.push(field('จุดตรวจ' + suffix, renderChanges(item.definitions, definitionText)));
    if (item.keys?.length) event.fields.push(field('คีย์ของตาราง' + suffix, renderChanges(item.keys, key =>
      key.name + ' (' + key.columns.join(', ') + ')' + (key.primary ? ' · PRIMARY KEY' : '')
      + (key.unique ? ' · UNIQUE' : '') + (key.valid ? '' : ' · ใช้งานไม่ได้')
      + (key.partial ? ' · PARTIAL' : '') + (key.expression ? ' · EXPRESSION' : ''))));
    if (item.sheets?.length) event.fields.push(field('แผ่นงาน' + suffix,
      renderChanges(item.sheets, sheet => '#' + sheet.definition + ' · ลำดับ ' + sheet.sheet)));
    if (item.sourceOnly?.length) event.fields.push(field('คอลัมน์นอก Mapping เว็บไซต์' + suffix, item.sourceOnly.join(', ')));
  }
  return event;
}
