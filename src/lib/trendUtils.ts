export interface NumericHistoryRow {
  timestamp: string;
  value: number;
}

/**
 * Filter raw `historian_logs` or `historian_aggregates` rows to valid finite numeric
 * readings, excluding `null` fault rows so `Number(null)` is never coerced to `0`,
 * while preserving genuine `0` readings.
 */
export const filterValidTrendRows = (
  rows: ReadonlyArray<{ timestamp: string; value: number | string | null | undefined }>
): NumericHistoryRow[] => {
  const valid: NumericHistoryRow[] = [];
  for (const row of rows) {
    if (row.value === null || row.value === undefined) continue;
    if (typeof row.value === 'string' && row.value.trim() === '') continue;
    const numeric = Number(row.value);
    if (!Number.isFinite(numeric)) continue;
    valid.push({ timestamp: row.timestamp, value: numeric });
  }
  return valid;
};
