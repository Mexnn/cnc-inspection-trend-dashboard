import { z } from 'zod';
import { changeSummary } from './summary.js';

const integer = z.number().int().positive();
const title = z.string().max(512);
const code = z.string().max(80);
export const stations = ['CENTER', 'ARM', 'BOOM'] as const;
export const stationSchema = z.enum(stations);
export type Station = z.infer<typeof stationSchema>;
export const formLimit = 384;
export const metadataLimit = 48_000;
export const payloadLimit = 12 * 1024 * 1024;
export const monitorInterval = 900_000;
const column = z.object({ name: code, position: integer, type: title, nullable: z.boolean() });
const definition = z.object({
  sheet: z.number().int().nonnegative(), cluster: z.number().int().nonnegative(),
  definition: integer, type: title.nullable(), label: title.nullable(), address: title.nullable(),
});
const sheet = z.object({ sheet: z.number().int().nonnegative(), definition: integer });
const catalog = z.object({ kind: code, persistence: code, inherited: z.boolean(), incarnation: z.string().optional() });
const key = z.object({ name: code, primary: z.boolean(), unique: z.boolean(), valid: z.boolean(),
  partial: z.boolean(), expression: z.boolean(), columns: z.array(code.nullable()).max(64) });
const descriptor = z.object({
  id: integer, revision: integer, publication: code, deleted: code, catalog: catalog.nullable(),
});
export const formSchema = descriptor.extend({
  name: title.nullable(), station: stationSchema, root: integer,
  columns: z.array(column).max(1600), keys: z.array(key).max(128),
  sheets: z.array(sheet).max(1600).nullable(), definitions: z.array(definition).max(1600).nullable(),
});
export const snapshotSchema = z.object({
  identity: z.string().regex(/^[a-f0-9]{64}$/), observedAt: z.iso.datetime(), forms: z.array(formSchema).min(3).max(formLimit),
});
export type Snapshot = z.infer<typeof snapshotSchema>;
export type Form = z.infer<typeof formSchema>;

const changes = <T extends z.ZodType>(value: T) => z.array(z.object({ before: value.nullable(), after: value.nullable() }));
const changeSchema = z.object({
  before: descriptor.nullable(), after: descriptor.nullable(), comparedWith: descriptor.nullable(),
  kinds: z.array(z.enum(['version', 'state', 'table', 'columns', 'keys', 'definitions'])).min(1),
  columns: changes(column).nullable(), definitions: changes(definition).nullable(), sheets: changes(sheet).nullable(),
  keys: changes(key).nullable(), definitionCoverage: z.boolean(), sourceOnly: z.array(code).nullable(),
});
const problemSchema = z.object({
  formId: integer, missing: z.array(code), wrongType: z.array(code),
});
export const evidenceSchema = z.object({
  compatibility: z.enum(['unknown', 'verified', 'blocked']), issue: code.nullable(),
  checkedForms: z.array(integer).max(formLimit).optional(),
  problem: problemSchema.optional(), runId: z.uuid().optional(), written: z.array(integer).max(formLimit).optional(),
});
export const stationChangeSchema = evidenceSchema.extend({
  station: stationSchema, forms: z.array(changeSchema).min(1).max(formLimit),
});
export type StationChange = z.infer<typeof stationChangeSchema>;
export type FormChange = z.infer<typeof changeSchema>;
export type SyncEvidence = z.infer<typeof evidenceSchema>;
export function finishEvidence(proof: SyncEvidence, report: {
  runId: string; status: string; commit: string; readback: string; succeededAt: string | null;
}, written: number[]): SyncEvidence {
  const confirmed = proof.compatibility === 'verified' && report.status === 'COMPLETE' &&
    report.commit === 'CONFIRMED' && report.readback === 'CONFIRMED' && report.succeededAt;
  return { ...proof, runId: report.runId,
    written: confirmed ? written.filter(id => proof.checkedForms?.includes(id)) : [] };
}
export function noticePhase(proof: SyncEvidence) {
  return proof.compatibility === 'blocked' ? 'blocked' : 'initial';
}
export function delivered(forms: FormChange[], proof: SyncEvidence) {
  return Boolean(proof.runId && proof.compatibility === 'verified' && forms.length &&
    forms.every(({ after }) => after?.catalog && proof.checkedForms?.includes(after.id) && proof.written?.includes(after.id)));
}
export function applicableEvidence(forms: FormChange[], proof: SyncEvidence | undefined) {
  if (!proof || !proof.checkedForms) return proof;
  const matches = (form: FormChange) => proof.checkedForms!.includes((form.after ?? form.before)!.id);
  if (proof.compatibility === 'blocked' ? forms.some(matches) : forms.every(matches)) return proof;
}

const descriptorOf = (form: Form | undefined) => form ? descriptor.parse(form) : null;
const compareText = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const published = (form: Form) => form.publication === '2' && form.deleted === '0';
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const logicalKey = (value: { sheet: number; cluster?: number }) => value.sheet + ':' + (value.cluster ?? '');
const physicalShape = (value: Form['catalog']) => value && [value.kind, value.persistence, value.inherited];

function diff<T>(before: T[], after: T[], identify: (value: T) => string,
  equal: (a: T | undefined, b: T | undefined) => boolean = same) {
  const previous = new Map(before.map(item => [identify(item), item]));
  const current = new Map(after.map(item => [identify(item), item]));
  return [...new Set([...previous.keys(), ...current.keys()])].sort(compareText).flatMap(id => {
    const a = previous.get(id);
    const b = current.get(id);
    return equal(a, b) ? [] : [{ before: a ?? null, after: b ?? null }];
  });
}

export function normalizeSnapshot(value: Snapshot): Snapshot {
  const snapshot = snapshotSchema.parse(value);
  const unique = <T>(items: T[], identify: (item: T) => unknown) => new Set(items.map(identify)).size === items.length;
  if (!unique(snapshot.forms, form => form.id)) throw Error('FORM_MONITOR_AMBIGUOUS_ID');
  for (const station of stations) {
    const family = snapshot.forms.filter(form => form.station === station);
    if (!family.some(form => form.id === form.root) || !unique(family, form => form.revision) ||
        new Set(family.map(form => form.root)).size !== 1) throw Error('FORM_MONITOR_AMBIGUOUS_FAMILY');
  }
  for (const form of snapshot.forms) {
    if (!unique(form.columns, value => value.name) || !unique(form.columns, value => value.position) ||
        !unique(form.keys, value => value.name) || !unique(form.sheets ?? [], logicalKey) ||
        !unique(form.definitions ?? [], logicalKey) || (!form.catalog && (form.columns.length || form.keys.length))) {
      throw Error('FORM_MONITOR_AMBIGUOUS_LAYOUT');
    }
    form.columns.sort((a, b) => a.position - b.position);
    form.keys.sort((a, b) => compareText(a.name, b.name));
    form.sheets?.sort((a, b) => a.sheet - b.sheet);
    form.definitions?.sort((a, b) => a.sheet - b.sheet || a.cluster - b.cluster);
  }
  snapshot.forms.sort((a, b) => compareText(a.station, b.station) || a.revision - b.revision);
  if (Buffer.byteLength(JSON.stringify(snapshot)) > payloadLimit) throw Error('FORM_MONITOR_SNAPSHOT_LIMIT');
  return snapshot;
}

export function diffSnapshots(before: Snapshot, after: Snapshot, mapped: Record<Station, ReadonlySet<string>>,
  evidence: Partial<Record<Station, SyncEvidence>> = {}): StationChange[] {
  if (before.identity !== after.identity) throw Error('FORM_MONITOR_IDENTITY_CHANGED');
  const priorById = new Map(before.forms.map(form => [form.id, form]));
  return stations.flatMap(station => {
    const family = after.forms.filter(form => form.station === station);
    const root = family[0]?.root;
    if (!root || before.forms.some(form => form.station === station && form.root !== root)) throw Error('FORM_MONITOR_ROOT_CHANGED');
    const forms: FormChange[] = [];
    let predecessor: Form | undefined;
    for (const form of [...family].sort((a, b) => a.revision - b.revision)) {
      const old = priorById.get(form.id);
      if (old && (old.station !== station || old.revision !== form.revision)) throw Error('FORM_MONITOR_LINEAGE_CHANGED');
      if (old?.definitions?.length && form.definitions === null && form.deleted === '0')
        throw Error('FORM_MONITOR_DEFINITIONS_UNCONFIRMED');
      const physical = old?.catalog ? old : predecessor;
      const logical = old ?? predecessor;
      const columns = physical?.catalog && form.catalog ? diff(physical.columns, form.columns, value => value.name) : null;
      const keys = physical?.catalog && form.catalog
        ? diff(physical.keys, form.keys, value => physical === old ? value.name
          : value.name.replace(/^report_\d+(?=_)/, 'report'),
        (a, b) => same(a && { ...a, name: physical === old ? a.name : '' }, b && { ...b, name: physical === old ? b.name : '' }))
        : null;
      const definitions = logical?.definitions && form.definitions
        ? diff(logical.definitions, form.definitions, logicalKey,
          (a, b) => old ? same(a, b) : same(a && [a.type, a.label, a.address], b && [b.type, b.label, b.address]))
        : null;
      const sheets = logical?.sheets && form.sheets && old
        ? diff(logical.sheets, form.sheets, logicalKey) : null;
      const kinds: FormChange['kinds'] = [];
      if (!old) kinds.push('version');
      if (old && (old.publication !== form.publication || old.deleted !== form.deleted ||
          (old.name !== null && old.name !== form.name))) kinds.push('state');
      if (!same(physicalShape(old?.catalog ?? null), physicalShape(form.catalog)) ||
          (old?.catalog?.incarnation && form.catalog?.incarnation && old.catalog.incarnation !== form.catalog.incarnation)) kinds.push('table');
      if (columns?.length) kinds.push('columns');
      if (keys?.length) kinds.push('keys');
      if (definitions?.length || sheets?.length) kinds.push('definitions');
      if (kinds.length) forms.push({
        before: descriptorOf(old), after: descriptorOf(form), comparedWith: descriptorOf(physical),
        columns, keys, definitions, sheets, kinds, definitionCoverage: definitions !== null,
        sourceOnly: form.catalog ? form.columns.filter(col => !mapped[station].has(col.name)).map(col => col.name) : null,
      });
      if (published(form)) predecessor = form;
    }
    if (before.forms.some(form => form.station === station && !family.some(current => current.id === form.id)))
      throw Error('FORM_MONITOR_FORM_MISSING');
    const proof = applicableEvidence(forms, evidence[station]);
    return forms.length ? [{ station, forms, ...(proof ?? { compatibility: 'unknown' as const, issue: null }) }] : [];
  });
}

export function summaryKind(change: StationChange) {
  if (change.compatibility === 'blocked') return 'blocked' as const;
  if (change.forms.some(item => !item.before?.catalog && item.after?.catalog)) return 'table' as const;
  const columns = change.forms.flatMap(item => item.columns ?? []);
  if (columns.length) {
    if (columns.every(item => !item.before)) return 'added' as const;
    if (columns.every(item => !item.after)) return 'removed' as const;
    return 'columns' as const;
  }
  return change.forms.some(item => item.kinds.includes('version')) ? 'version' as const : 'structure' as const;
}

export { changeSummary };
