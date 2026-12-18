import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { matchesAssetFilters, parseColdArchiveCsv, parseCsvLine } from './coldArchive';

describe('coldArchive CSV parsing & filtering', () => {
  it('parses quoted CSV fields with commas and escaped quotes', () => {
    const cols = parseCsvLine('Alarm,2026-09-15T10:00:00Z,intake,INT-LT,92,,,,,,,,"HIGH: Level, ""Check"""');
    assert.equal(cols[0], 'Alarm');
    assert.equal(cols[3], 'INT-LT');
    assert.equal(cols[4], '92');
    assert.equal(cols[12], 'HIGH: Level, "Check"');
  });

  it('prefers Raw rows when present in archive and falls back to Aggregate when Raw is absent', () => {
    const withRaw = [
      'Type,Timestamp/Date,Section,Tag/Pump ID,Value,Min,Max,Avg,Samples,Runtime(s),Starts,Consumption,AlarmDetail',
      'Raw,2026-09-15T10:05:00Z,intake,INT-LT,87,,,,,,,,',
      'Aggregate,2026-09-15T10:00:00Z,intake,INT-LT,,85,89,87.5,12,,,,',
    ].join('\n');

    const parsedRaw = parseColdArchiveCsv(withRaw, 'a1');
    assert.equal(parsedRaw.length, 1);
    assert.equal(parsedRaw[0].kind, 'Raw');
    assert.equal(parsedRaw[0].value, 87);

    const aggOnly = [
      'Type,Timestamp/Date,Section,Tag/Pump ID,Value,Min,Max,Avg,Samples,Runtime(s),Starts,Consumption,AlarmDetail',
      'Aggregate,2026-09-15T10:00:00Z,intake,INT-LT,,85,89,87.5,12,,,,',
      'PumpDaily,2026-09-15,intake,INT-Pump1,,,,,,3600,2,,',
    ].join('\n');

    const parsedAgg = parseColdArchiveCsv(aggOnly, 'a2');
    assert.equal(parsedAgg.length, 1);
    assert.equal(parsedAgg[0].kind, 'Aggregate');
    assert.equal(parsedAgg[0].value, 87.5);
  });

  it('matches intake, wtp, and oht asset filters accurately', () => {
    assert.equal(matchesAssetFilters({ section: 'intake', tag_id: 'INT-LT' }, ['all']), true);
    assert.equal(matchesAssetFilters({ section: 'intake', tag_id: 'INT-LT' }, ['intake']), true);
    assert.equal(matchesAssetFilters({ section: 'intake', tag_id: 'INT-LT' }, ['wtp']), false);
    assert.equal(matchesAssetFilters({ section: 'oht', tag_id: 'OHT2-LT' }, ['oht-2']), true);
    assert.equal(matchesAssetFilters({ section: 'oht', tag_id: 'OHT2-LT' }, ['oht-1']), false);
  });
});
