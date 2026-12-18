export interface ArchiveRawRow {
  timestamp: string;
  section: string;
  tag_id: string;
  value: number | string | null;
}

export interface ArchiveAggregateRow {
  bucket_start: string;
  section: string;
  tag_id: string;
  min_value: number | string | null;
  max_value: number | string | null;
  avg_value: number | string | null;
  sample_count: number | null;
}

export interface ArchivePumpRow {
  date: string;
  section: string;
  pump_id: string;
  runtime_seconds: number | null;
  start_count: number | null;
}

export interface ArchiveConsumptionRow {
  date: string;
  hour: number | null;
  section: string;
  hourly_consumption: number | null;
  daily_consumption: number | null;
}

export interface ArchiveAlarmRow {
  created_at: string;
  section: string;
  tag_id: string;
  value: number | string | null;
  alarm_type: string;
  message: string;
}

export interface ClosedMonthWindow {
  monthKey: string;
  periodStart: string;
  periodEnd: string;
}

export const ARCHIVE_CSV_HEADER =
  "Type,Timestamp/Date,Section,Tag/Pump ID,Value,Min,Max,Avg,Samples,Runtime(s),Starts,Consumption,AlarmDetail\n";

export function escapeCsvCell(value: unknown): string {
  if (value === null || value === undefined) return "";
  const str = String(value);
  if (str.includes(",") || str.includes('"') || str.includes("\n") || str.includes("\r")) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function formatNum(v: unknown, decimals: number): string {
  if (v === null || v === undefined || v === "") return "";
  const n = Number(v);
  return Number.isFinite(n) ? n.toFixed(decimals) : "";
}

/**
 * Build a unified CSV payload containing 5-min raw logs, hourly aggregates,
 * daily pump analytics, consumption data, and alarms for one archive window.
 */
export function buildMonthlyArchiveCsv(params: {
  rawLogs?: ArchiveRawRow[];
  aggregates?: ArchiveAggregateRow[];
  pumpAnalytics?: ArchivePumpRow[];
  consumption?: ArchiveConsumptionRow[];
  alarms?: ArchiveAlarmRow[];
}): string {
  const parts: string[] = [ARCHIVE_CSV_HEADER];

  for (const row of params.rawLogs ?? []) {
    parts.push(
      `Raw,${escapeCsvCell(row.timestamp)},${escapeCsvCell(row.section)},${escapeCsvCell(row.tag_id)},${row.value ?? ""},,,,,,,,\n`
    );
  }

  for (const row of params.aggregates ?? []) {
    parts.push(
      `Aggregate,${escapeCsvCell(row.bucket_start)},${escapeCsvCell(row.section)},${escapeCsvCell(row.tag_id)},,${formatNum(row.min_value, 4)},${formatNum(row.max_value, 4)},${formatNum(row.avg_value, 4)},${row.sample_count ?? ""},,,,\n`
    );
  }

  for (const row of params.pumpAnalytics ?? []) {
    parts.push(
      `PumpDaily,${escapeCsvCell(row.date)},${escapeCsvCell(row.section)},${escapeCsvCell(row.pump_id)},,,,,,${row.runtime_seconds ?? ""},${row.start_count ?? ""},,\n`
    );
  }

  for (const row of params.consumption ?? []) {
    const hasHour = row.hour !== null && row.hour !== undefined;
    const ts = hasHour ? `${row.date} ${String(row.hour).padStart(2, "0")}:00` : row.date;
    const consumptionVal = hasHour ? row.hourly_consumption : row.daily_consumption;
    parts.push(
      `Consumption,${escapeCsvCell(ts)},${escapeCsvCell(row.section)},,,,,,,,,${formatNum(consumptionVal, 2)},\n`
    );
  }

  for (const row of params.alarms ?? []) {
    const detail = `${row.alarm_type || ""}: ${row.message || ""}`.trim();
    parts.push(
      `Alarm,${escapeCsvCell(row.created_at)},${escapeCsvCell(row.section)},${escapeCsvCell(row.tag_id)},${row.value ?? ""},,,,,,,,${escapeCsvCell(detail)}\n`
    );
  }

  return parts.join("");
}

/**
 * Compute all closed UTC calendar months from oldestIso whose end timestamp
 * is <= cutoffIso (meaning the entire month is eligible for cold archiving).
 */
export function getClosedArchiveMonths(oldestIso: string, cutoffIso: string): ClosedMonthWindow[] {
  const oldest = new Date(oldestIso);
  const cutoff = new Date(cutoffIso);
  if (Number.isNaN(oldest.getTime()) || Number.isNaN(cutoff.getTime())) return [];

  let cursor = new Date(Date.UTC(oldest.getUTCFullYear(), oldest.getUTCMonth(), 1, 0, 0, 0, 0));
  const windows: ClosedMonthWindow[] = [];

  while (true) {
    const next = new Date(Date.UTC(cursor.getUTCFullYear(), cursor.getUTCMonth() + 1, 1, 0, 0, 0, 0));
    if (next.getTime() > cutoff.getTime()) break;

    const year = cursor.getUTCFullYear();
    const month = String(cursor.getUTCMonth() + 1).padStart(2, "0");
    windows.push({
      monthKey: `${year}-${month}`,
      periodStart: cursor.toISOString(),
      periodEnd: next.toISOString(),
    });
    cursor = next;
  }

  return windows;
}

export async function gzipText(text: string): Promise<Uint8Array> {
  const stream = new Blob([text]).stream().pipeThrough(new CompressionStream("gzip"));
  const buf = await new Response(stream).arrayBuffer();
  return new Uint8Array(buf);
}

export async function gunzipToText(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const stream = new Blob([copy]).stream().pipeThrough(new DecompressionStream("gzip"));
  return await new Response(stream).text();
}
