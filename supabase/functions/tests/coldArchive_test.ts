import assert from "node:assert/strict";
import {
  ARCHIVE_CSV_HEADER,
  buildMonthlyArchiveCsv,
  escapeCsvCell,
  getClosedArchiveMonths,
  gunzipToText,
  gzipText,
} from "../_shared/coldArchiveFormat.ts";

Deno.test("getClosedArchiveMonths returns only fully closed UTC months <= cutoff", () => {
  const months = getClosedArchiveMonths(
    "2026-06-20T18:00:00.000Z",
    "2026-10-19T12:00:00.000Z"
  );
  assert.deepEqual(
    months.map((m) => m.monthKey),
    ["2026-06", "2026-07", "2026-08", "2026-09"]
  );
  assert.equal(months[0].periodStart, "2026-06-01T00:00:00.000Z");
  assert.equal(months[0].periodEnd, "2026-07-01T00:00:00.000Z");
  assert.equal(months[3].periodEnd, "2026-10-01T00:00:00.000Z");
});

Deno.test("escapeCsvCell quotes commas, quotes, and newlines properly", () => {
  assert.equal(escapeCsvCell("INT-LT"), "INT-LT");
  assert.equal(escapeCsvCell('High, "Alert"\nCheck'), '"High, ""Alert""\nCheck"');
});

Deno.test("buildMonthlyArchiveCsv + gzipText/gunzipToText round-trips all record types", async () => {
  const csv = buildMonthlyArchiveCsv({
    rawLogs: [
      { timestamp: "2026-09-15T10:05:00.000Z", section: "intake", tag_id: "INT-LT", value: 87 },
    ],
    aggregates: [
      {
        bucket_start: "2026-09-15T10:00:00.000Z",
        section: "intake",
        tag_id: "INT-LT",
        min_value: 85,
        max_value: 89,
        avg_value: 87.25,
        sample_count: 12,
      },
    ],
    pumpAnalytics: [
      { date: "2026-09-15", section: "intake", pump_id: "INT-Pump1", runtime_seconds: 3600, start_count: 2 },
    ],
    consumption: [
      { date: "2026-09-15", hour: 10, section: "intake", hourly_consumption: 120.5, daily_consumption: 0 },
    ],
    alarms: [
      {
        created_at: "2026-09-15T10:06:00.000Z",
        section: "intake",
        tag_id: "INT-LT",
        value: 92,
        alarm_type: "HIGH",
        message: "Level high, check pump",
      },
    ],
  });

  assert.ok(csv.startsWith(ARCHIVE_CSV_HEADER));
  const gz = await gzipText(csv);
  assert.ok(gz.byteLength > 0);
  const restored = await gunzipToText(gz);
  assert.equal(restored, csv);
  assert.match(restored, /Raw,2026-09-15T10:05:00\.000Z,intake,INT-LT,87/);
  assert.match(restored, /Aggregate,2026-09-15T10:00:00\.000Z,intake,INT-LT,,85\.0000,89\.0000,87\.2500,12/);
  assert.match(restored, /Alarm,2026-09-15T10:06:00\.000Z,intake,INT-LT,92,,,,,,,,"HIGH: Level high, check pump"/);
});
