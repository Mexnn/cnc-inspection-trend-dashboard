import { expect, it } from 'vitest';
import { inspectionSpan } from '../../src/lib/calendar-date';

it('formats inspection dates with a shared month or Buddhist year only once', () => {
  expect(inspectionSpan(['2026-12-21','2569-12-21'])).toBe('21 ธ.ค. 2569');
  expect(inspectionSpan(['2026-12-02','2026-11-29'])).toBe('29 พ.ย. – 2 ธ.ค. 2569');
  expect(inspectionSpan(['2026-12-31','2027-01-02'])).toBe('31 ธ.ค. 2569 – 2 ม.ค. 2570');
});

it('identifies incomplete inspection dates', () => {
  expect(inspectionSpan([null, '2026-12-21'])).toBe('21 ธ.ค. 2569 (มีวันตรวจ 1 คัน)');
  expect(inspectionSpan([undefined, '2026-02-30'])).toBe('ไม่พบวันตรวจ');
});
