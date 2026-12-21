/** PostgreSQL date keys follow Gregorian date validation, including BE-encoded years. */
export const validDate = (v:unknown):v is string => typeof v==='string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v+'T00:00:00Z')) && new Date(v+'T00:00:00Z').toISOString().slice(0,10)===v;

const buddhistOffset = 543;
// Website uses Buddhist years for contemporary inspection keys. Keep the corresponding
// Gregorian band disjoint, and display other years as recorded when the era is unknown.
export function inspectionYearOffset(year: number) {
  return year >= 1900 + buddhistOffset && year <= 2199 + buddhistOffset ? buddhistOffset : 0;
}

function buddhistYear(year: number) {
  if (inspectionYearOffset(year)) return year;
  return year >= 1900 && year <= 2199 ? year + buddhistOffset : null;
}

export function thaiInspectionYear(year: number) {
  const converted = buddhistYear(year);
  return converted ? `พ.ศ. ${converted}` : `ปี ${year} ตามข้อมูล`;
}

export function thaiInspectionDate(value: string) {
  if (!validDate(value)) return '';
  const [year, month, day] = value.split('-').map(Number);
  const converted = buddhistYear(year);
  return converted ? `${day}/${month}/${converted}` : `${day}/${month} ปี ${year} ตามข้อมูล`;
}

const shortMonths = ['ม.ค.','ก.พ.','มี.ค.','เม.ย.','พ.ค.','มิ.ย.','ก.ค.','ส.ค.','ก.ย.','ต.ค.','พ.ย.','ธ.ค.'];

export function inspectionSpan(values: (string | null | undefined)[]) {
  const dates = values.filter(validDate).map(value => {
    const [year, month, day] = value.split('-').map(Number);
    return { year: buddhistYear(year) ?? year, month, day };
  }).sort((a,b) => a.year-b.year || a.month-b.month || a.day-b.day);
  if (!dates.length) return 'ไม่พบวันตรวจ';
  const first = dates[0], last = dates[dates.length-1];
  const full = (date: typeof first) => `${date.day} ${shortMonths[date.month-1]} ${date.year}`;
  let range = full(last);
  if (first.year !== last.year) range = `${full(first)} – ${range}`;
  else if (first.month !== last.month) range = `${first.day} ${shortMonths[first.month-1]} – ${range}`;
  else if (first.day !== last.day) range = `${first.day} – ${range}`;
  return dates.length === values.length ? range : `${range} (มีวันตรวจ ${dates.length} คัน)`;
}
