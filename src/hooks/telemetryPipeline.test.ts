import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_OFFLINE_AFTER_MS,
  HOME_LIVE_WINDOW_MS,
  formatLastSeen,
  getHomeLiveStatus,
  getSectionConnectionSummary,
  getStationKey,
  getStationThresholds,
  getTagConnection,
  getTagStationKey,
  getTagThresholds,
  hasRecentUnitData,
  isTagLive,
  recordStationPacket,
  resetStationCadence,
} from '@/hooks/useTagConnection';
import {
  buildLatestHistorianMap,
  mergeConfigAndHistorianIntoTags,
  type HistorianLogSnapshotRow,
  type TagConfigRow,
  type TagData,
} from '@/contexts/ScadaContext';
import { buildRuntimeClientId, parseMqttPayload } from '@/contexts/MqttContext';
import {
  ALL_OHT_SENSORS,
  INTAKE_SENSORS,
  PT_TO_PUMP_MAP,
  VALID_INTAKE_KEYS,
  VALID_OHT_KEYS,
  VALID_WTP_KEYS,
  WTP_SENSORS,
  convertWtpCwrMetersToPct,
  normalizeIntakeMqttKey,
  normalizeOhtMqttKey,
  normalizeWtpMqttKey,
  resolveWtpCwrLevelPct,
} from '@/config/buaBicchiyaSensors';
import {
  applyTagUpdates,
  evaluateCorruptLogTransition,
  evaluateValidLogTransition,
  evaluateWatchdogTags,
  isCorruptNumericValue,
  isGatewayOfflineFromMap,
  isTagFreshlyConnected,
} from '@/hooks/useMqttTagSync';
import { filterValidTrendRows } from '@/lib/trendUtils';

const makeTag = (overrides: Partial<TagData> = {}): TagData => ({
  id: 'INT-PT1',
  label: 'Pressure 1 (PT)',
  value: 2.5,
  unit: 'Bar',
  timestamp: new Date(1_700_000_000_000),
  min: 0,
  max: 10,
  isActive: true,
  section: 'intake',
  status: 'connected',
  source: 'mqtt',
  lastDataTime: new Date(1_700_000_000_000),
  ...overrides,
});

const feedStationCadence = (stationKey: string, startMs: number, intervalsMs: number[]) => {
  let t = startMs;
  recordStationPacket(stationKey, t);
  for (const step of intervalsMs) {
    t += step;
    recordStationPacket(stationKey, t);
  }
  return t;
};

describe('useTagConnection station keys and defaults', () => {
  beforeEach(() => {
    resetStationCadence();
  });

  it('normalizes station keys for intake, wtp (including outlet metadata), and OHT-1..3', () => {
    assert.equal(getStationKey('intake'), 'intake');
    assert.equal(getStationKey('wtp', 'outlet'), 'wtp');
    assert.equal(getStationKey('oht', 'OHT-1'), 'oht:OHT-1');
    assert.equal(getStationKey('oht', 'OHT-2'), 'oht:OHT-2');
    assert.equal(getStationKey('oht', 'OHT-3'), 'oht:OHT-3');

    assert.equal(getTagStationKey(makeTag({ id: 'WTP-PH', section: 'wtp', subsection: 'outlet' })), 'wtp');
    assert.equal(getTagStationKey(makeTag({ id: 'OHT2-LT', section: 'oht', subsection: 'OHT-2' })), 'oht:OHT-2');
    assert.equal(getTagStationKey(makeTag({ id: 'OHT3-PT', section: 'oht', subsection: undefined })), 'oht:OHT-3');
  });

  it('uses 45m offline default before >=2 valid inter-packet intervals exist', () => {
    assert.equal(DEFAULT_OFFLINE_AFTER_MS, 2_700_000);
    assert.equal(HOME_LIVE_WINDOW_MS, 3_600_000);

    const t0 = 1_700_000_000_000;
    recordStationPacket('intake', t0);
    recordStationPacket('intake', t0 + 30_000); // only 1 interval so far
    const th = getStationThresholds('intake');
    assert.equal(th.observedIntervalMs, null);
    assert.equal(th.offlineAfterMs, 2_700_000);
  });

  it('ignores burst duplicates (< 5s) and outage recovery gaps (> 15m)', () => {
    const t0 = 1_700_000_000_000;
    recordStationPacket('intake', t0);
    recordStationPacket('intake', t0 + 1_500); // burst duplicate ignored
    recordStationPacket('intake', t0 + 4_000); // still < 5s from t0, ignored
    recordStationPacket('intake', t0 + 15_000); // interval 1 = 15_000
    recordStationPacket('intake', t0 + 30_000); // interval 2 = 15_000

    assert.equal(getStationThresholds('intake').observedIntervalMs, 15_000);

    // Outage gap > 15 min re-anchors without distorting observed interval
    recordStationPacket('intake', t0 + 30_000 + 20 * 60_000);
    assert.equal(getStationThresholds('intake').observedIntervalMs, 15_000);
  });
});

describe('useTagConnection per-station adaptive cadences (15s, 30s, 60s, 180s, 300s)', () => {
  beforeEach(() => {
    resetStationCadence();
  });

  it('computes expected adaptive offline thresholds (15-45m) for 15s, 30s, 60s, 180s, and 300s RTUs independently', () => {
    const t0 = 1_700_000_000_000;
    feedStationCadence('intake', t0, [15_000, 15_000]);
    feedStationCadence('wtp', t0, [30_000, 30_000]);
    feedStationCadence('oht:OHT-1', t0, [60_000, 60_000]);
    feedStationCadence('oht:OHT-2', t0, [180_000, 180_000]);
    feedStationCadence('oht:OHT-3', t0, [300_000, 300_000]);

    assert.deepEqual(getStationThresholds('intake'), {
      observedIntervalMs: 15_000,
      offlineAfterMs: 900_000,
    });
    assert.deepEqual(getStationThresholds('wtp'), {
      observedIntervalMs: 30_000,
      offlineAfterMs: 900_000,
    });
    assert.deepEqual(getStationThresholds('oht:OHT-1'), {
      observedIntervalMs: 60_000,
      offlineAfterMs: 900_000,
    });
    assert.deepEqual(getStationThresholds('oht:OHT-2'), {
      observedIntervalMs: 180_000,
      offlineAfterMs: 1_920_000,
    });
    assert.deepEqual(getStationThresholds('oht:OHT-3'), {
      observedIntervalMs: 300_000,
      offlineAfterMs: 2_700_000,
    });
    assert.deepEqual(
      getTagThresholds(makeTag({ id: 'WTP-PH', section: 'wtp', subsection: 'outlet' })),
      { observedIntervalMs: 30_000, offlineAfterMs: 900_000 }
    );
    assert.deepEqual(
      getTagThresholds(makeTag({ id: 'OHT2-PT', section: 'oht', subsection: 'OHT-2' })),
      { observedIntervalMs: 180_000, offlineAfterMs: 1_920_000 }
    );
  });

  it('keeps last received values connected indefinitely (never stale or hidden) and widens internal watchdog cadence', () => {
    const t0 = 1_700_000_000_000;
    const last15s = feedStationCadence('intake', t0, [15_000, 15_000, 15_000]);
    const intTag = makeTag({ id: 'INT-PT1', section: 'intake', lastDataTime: new Date(last15s), value: 3.1 });

    assert.equal(getTagConnection(intTag), 'connected');
    assert.equal(isTagLive(intTag), true);

    // 60s RTU slows down to 180s -> conservative upper estimate widens immediately on the first slow cycle
    feedStationCadence('oht:OHT-1', t0, [60_000, 60_000, 180_000]);
    const th = getStationThresholds('oht:OHT-1');
    assert.equal(th.observedIntervalMs, 180_000);
    assert.equal(th.offlineAfterMs, 1_920_000);
  });

  it('never marks received values as stale or no-data regardless of age (1m, 1h, 5h, 12h, 24h)', () => {
    const t0 = 1_700_000_000_000;
    const lastAt = feedStationCadence('oht:OHT-1', t0, [60_000, 60_000]);
    const activeTag = makeTag({
      id: 'OHT1-LT',
      section: 'oht',
      subsection: 'OHT-1',
      value: 62.5,
      lastDataTime: new Date(lastAt),
    });
    const zeroTag = makeTag({
      id: 'OHT1-Flow-IN',
      section: 'oht',
      subsection: 'OHT-1',
      value: 0,
      lastDataTime: new Date(lastAt),
    });
    const neverSeenTag = makeTag({
      id: 'OHT1-PT',
      section: 'oht',
      subsection: 'OHT-1',
      value: 0,
      lastDataTime: undefined,
      status: 'unknown',
    });

    assert.equal(getTagConnection(activeTag), 'connected');
    assert.equal(getTagConnection(zeroTag), 'inactive');
    assert.equal(isTagLive(activeTag), true);
    assert.equal(formatLastSeen(activeTag, lastAt + 301_000), '5m ago');

    // Even if internal watchdog set status='disconnected', display connection stays connected
    assert.equal(getTagConnection({ ...activeTag, status: 'disconnected' }), 'connected');
    assert.equal(isTagLive({ ...activeTag, status: 'disconnected' }), true);

    // Only tags that have never received data return no-data
    assert.equal(getTagConnection(neverSeenTag), 'no-data');
    assert.equal(isTagLive(neverSeenTag), false);
  });

  it('computes section connection summary ignoring notInstalled sensors and evaluates 1-hour Home Live/Offline status', () => {
    const t0 = 1_700_000_000_000;
    const lastAt = feedStationCadence('intake', t0, [15_000, 15_000]);
    const tags: TagData[] = [
      makeTag({ id: 'INT-PT1', value: 2.1, lastDataTime: new Date(lastAt) }),
      makeTag({ id: 'INT-PT2', value: 0, lastDataTime: new Date(lastAt) }),
      makeTag({ id: 'INT-KW', notInstalled: true, status: 'unknown', lastDataTime: undefined }),
    ];

    const summary = getSectionConnectionSummary(tags);
    assert.equal(summary.liveCount, 2);
    assert.equal(summary.offlineCount, 0);
    assert.equal(summary.state, 'live');
    assert.equal(summary.latestDataTime?.getTime(), lastAt);

    // Home 1-hour Live/Offline check: LIVE if >=1 unit (Intake, WTP, OHT) has data within 3600s
    const intakeTag = makeTag({ id: 'INT-PT1', section: 'intake', lastDataTime: new Date(lastAt) });
    const oldWtpTag = makeTag({ id: 'WTP-PH', section: 'wtp', lastDataTime: new Date(lastAt - 2 * 3_600_000) });
    const oldOhtTag = makeTag({ id: 'OHT1-LT', section: 'oht', lastDataTime: new Date(lastAt - 5 * 3_600_000) });

    assert.equal(hasRecentUnitData([intakeTag], lastAt + 3_599_000), true);
    assert.equal(hasRecentUnitData([intakeTag], lastAt + 3_601_000), false);

    // Intake within 1h, WTP & OHT > 1h -> Home is LIVE
    const oneLive = getHomeLiveStatus([intakeTag], [oldWtpTag], [oldOhtTag], lastAt + 1_800_000);
    assert.equal(oneLive.isLive, true);
    assert.equal(oneLive.intakeLive, true);
    assert.equal(oneLive.wtpLive, false);
    assert.equal(oneLive.ohtLive, false);

    // All three > 1h -> Home is OFFLINE
    const allOffline = getHomeLiveStatus([intakeTag], [oldWtpTag], [oldOhtTag], lastAt + 3_601_000);
    assert.equal(allOffline.isLive, false);
    assert.equal(allOffline.intakeLive, false);
    assert.equal(allOffline.wtpLive, false);
    assert.equal(allOffline.ohtLive, false);
  });
});

describe('ScadaContext historian hydration and live MQTT merge guard', () => {
  const nowMs = 1_700_003_600_000;

  beforeEach(() => {
    resetStationCadence();
  });

  it('hydrates historian rows regardless of age (10m, 5h, 24h) without marking stale or offline', () => {
    const freshTs = new Date(nowMs - 10 * 60_000).toISOString();
    const fiveHrTs = new Date(nowMs - 5 * 3_600_000).toISOString();
    const zeroTs = new Date(nowMs - 4 * 60_000).toISOString();
    const twentyFourHrTs = new Date(nowMs - 24 * 3_600_000).toISOString();

    const rows: HistorianLogSnapshotRow[] = [
      { section: 'intake', tag_id: 'INT-PT1', value: 3.4, timestamp: freshTs },
      { section: 'intake', tag_id: 'INT-PT2', value: 2.9, timestamp: fiveHrTs },
      { section: 'intake', tag_id: 'INT-LT', value: 0, timestamp: zeroTs },
      { section: 'intake', tag_id: 'INT-Flow', value: 85.5, timestamp: twentyFourHrTs },
    ];
    const latestMap = buildLatestHistorianMap(rows, nowMs);

    const prevTags: TagData[] = [
      makeTag({ id: 'INT-PT1', value: 0, status: 'unknown', source: undefined, lastDataTime: undefined }),
      makeTag({ id: 'INT-PT2', value: 0, status: 'unknown', source: undefined, lastDataTime: undefined }),
      makeTag({ id: 'INT-LT', value: 0, status: 'unknown', source: undefined, lastDataTime: undefined }),
      makeTag({ id: 'INT-Flow', value: 0, status: 'unknown', source: undefined, lastDataTime: undefined }),
    ];
    const tagConfigs: TagConfigRow[] = [
      { id: 'cfg-1', section: 'intake', tag_id: 'INT-PT1', high_setpoint: 8, low_setpoint: 1, alarm_enabled: true },
    ];

    const merged = mergeConfigAndHistorianIntoTags(prevTags, 'intake', tagConfigs, latestMap, nowMs);

    assert.equal(merged[0].value, 3.4);
    assert.equal(merged[0].source, 'historian');
    assert.equal(merged[0].status, 'connected');
    assert.equal(merged[0].dbId, 'cfg-1');
    assert.equal(merged[0].lastDataTime?.toISOString(), freshTs);
    assert.equal(getTagConnection(merged[0]), 'connected');

    // 5-hour-old row hydrates and displays normally
    assert.equal(merged[1].value, 2.9);
    assert.equal(merged[1].status, 'connected');
    assert.equal(merged[1].lastDataTime?.toISOString(), fiveHrTs);
    assert.equal(getTagConnection(merged[1]), 'connected');

    // Numeric 0 is valid telemetry and hydrates as connected (inactive / ZERO)
    assert.equal(merged[2].value, 0);
    assert.equal(merged[2].status, 'connected');
    assert.equal(merged[2].source, 'historian');
    assert.equal(getTagConnection(merged[2]), 'inactive');

    // 24-hour-old row hydrates and keeps value visible as 'connected'
    assert.equal(merged[3].value, 85.5);
    assert.equal(merged[3].status, 'connected');
    assert.equal(merged[3].lastDataTime?.toISOString(), twentyFourHrTs);
    assert.equal(getTagConnection(merged[3]), 'connected');
    assert.equal(isTagLive(merged[3]), true);
  });

  it('does not backfill an older value when the newest historian row is null', () => {
    const newestNullTs = new Date(nowMs - 60_000).toISOString();
    const olderValidTs = new Date(nowMs - 5 * 60_000).toISOString();

    const rows: HistorianLogSnapshotRow[] = [
      { section: 'wtp', tag_id: 'WTP-PH', value: null, timestamp: newestNullTs },
      { section: 'wtp', tag_id: 'WTP-PH', value: 7.2, timestamp: olderValidTs },
    ];
    const latestMap = buildLatestHistorianMap(rows, nowMs, DEFAULT_OFFLINE_AFTER_MS);
    const prevTags: TagData[] = [
      makeTag({ id: 'WTP-PH', section: 'wtp', subsection: 'outlet', value: 0, status: 'unknown', source: undefined, lastDataTime: undefined }),
    ];

    const merged = mergeConfigAndHistorianIntoTags(prevTags, 'wtp', [], latestMap, nowMs);
    assert.equal(merged[0].status, 'unknown');
    assert.equal(merged[0].lastDataTime, undefined);
    assert.equal(getTagConnection(merged[0]), 'no-data');
  });

  it('CRITICAL merge guard: never overwrites a tag that already received newer live MQTT', () => {
    const dbTs = new Date(nowMs - 180_000).toISOString();
    const mqttDate = new Date(nowMs - 2_000);

    const rows: HistorianLogSnapshotRow[] = [
      { section: 'intake', tag_id: 'INT-PT1', value: 2.1, timestamp: dbTs },
    ];
    const latestMap = buildLatestHistorianMap(rows, nowMs, DEFAULT_OFFLINE_AFTER_MS);
    const prevTags: TagData[] = [
      makeTag({
        id: 'INT-PT1',
        value: 4.8,
        source: 'mqtt',
        status: 'connected',
        lastDataTime: mqttDate,
        timestamp: mqttDate,
      }),
    ];
    const tagConfigs: TagConfigRow[] = [
      { id: 'cfg-pt1', section: 'intake', tag_id: 'INT-PT1', high_setpoint: 8, low_setpoint: 1, alarm_enabled: true },
    ];

    const merged = mergeConfigAndHistorianIntoTags(prevTags, 'intake', tagConfigs, latestMap, nowMs);
    assert.equal(merged[0].value, 4.8);
    assert.equal(merged[0].source, 'mqtt');
    assert.equal(merged[0].lastDataTime?.getTime(), mqttDate.getTime());
    // Still merges tag_config metadata cleanly
    assert.equal(merged[0].dbId, 'cfg-pt1');
  });
});

describe('MqttContext clientId collision prevention & useMqttTagSync helpers', () => {
  beforeEach(() => {
    resetStationCadence();
  });

  it('builds distinct runtime clientIds per tab while preserving configured base ID', () => {
    const tab1 = buildRuntimeClientId('bua-bicchiya-scada', 'tab1aaaa');
    const tab2 = buildRuntimeClientId('bua-bicchiya-scada', 'tab2bbbb');
    assert.equal(tab1, 'bua-bicchiya-scada-tab1aaaa');
    assert.equal(tab2, 'bua-bicchiya-scada-tab2bbbb');
    assert.notEqual(tab1, tab2);

    const fallback = buildRuntimeClientId(undefined, 'abcd1234');
    assert.equal(fallback, 'bhua_bicchiya-abcd1234');
  });

  it('applies atomic packet updates with identical packetTime across tag & derived pump', () => {
    const packetTime = new Date(1_700_000_000_000);
    const tags: TagData[] = [
      makeTag({ id: 'INT-PT1', value: 0, status: 'unknown', lastDataTime: undefined }),
      makeTag({ id: 'INT-Pump1', value: 0, status: 'unknown', lastDataTime: undefined }),
      makeTag({ id: 'INT-LT', value: 50, status: 'connected', lastDataTime: new Date(1_699_999_900_000) }),
    ];

    const updates = new Map<string, number>([
      ['INT-PT1', 3.2],
      ['INT-Pump1', 1],
    ]);

    const next = applyTagUpdates(tags, updates, packetTime, 'Orbit/BICHIYA/INTAKE/0000000001');
    assert.equal(next[0].value, 3.2);
    assert.equal(next[0].lastDataTime?.getTime(), packetTime.getTime());
    assert.equal(next[1].value, 1);
    assert.equal(next[1].lastDataTime?.getTime(), packetTime.getTime());
    assert.equal(next[2], tags[2]); // untouched tag keeps reference
  });

  it('watchdog respects adaptive station thresholds, skips alarms for aged historian tags, and gates gateway offline safely', () => {
    const t0 = 1_700_000_000_000;
    // Fast 15s intake (offline = 360s) vs slow 300s OHT-3 (offline = 900s)
    const intakeAt = feedStationCadence('intake', t0, [15_000, 15_000]);
    const wtpAt = feedStationCadence('wtp', t0, [30_000, 30_000]);
    const oht3At = feedStationCadence('oht:OHT-3', t0, [300_000, 300_000]);

    const checkAt = oht3At + 1_200_000; // 1200s elapsed (>900s intake/wtp, <2700s OHT-3!)
    const lastMap = new Map<string, number>([
      ['intake', intakeAt],
      ['wtp', wtpAt],
      ['oht:OHT-3', oht3At],
    ]);

    // OHT-3 is still live within its 2700s (45m) offline threshold -> gateway NOT offline
    assert.equal(isGatewayOfflineFromMap(lastMap, checkAt, []), false);

    // Once all observed stations pass their own offline thresholds -> gateway IS offline
    assert.equal(isGatewayOfflineFromMap(lastMap, oht3At + 2_701_000, []), true);

    const intakeMqtt = makeTag({ id: 'INT-PT1', section: 'intake', source: 'mqtt', status: 'connected', lastDataTime: new Date(intakeAt) });
    const oht3Mqtt = makeTag({ id: 'OHT3-LT', section: 'oht', subsection: 'OHT-3', source: 'mqtt', status: 'connected', lastDataTime: new Date(oht3At) });
    const wtpHistorianExpired = makeTag({
      id: 'WTP-PH',
      section: 'wtp',
      subsection: 'outlet',
      source: 'historian',
      status: 'connected',
      lastDataTime: new Date(wtpAt - 10_000),
    });

    assert.equal(isTagFreshlyConnected(oht3Mqtt, checkAt), true);

    const evalRes = evaluateWatchdogTags([intakeMqtt, oht3Mqtt, wtpHistorianExpired], oht3At + 1_200_000);
    assert.equal(evalRes.changed, true);
    // Intake (mqtt, >900s) disconnects + alarms; OHT-3 (mqtt, <2700s) stays connected; WTP (historian, >900s) disconnects silently without alarm!
    assert.equal(evalRes.nextTags[0].status, 'disconnected');
    assert.equal(evalRes.nextTags[1].status, 'connected');
    assert.equal(evalRes.nextTags[2].status, 'disconnected');
    assert.deepEqual(evalRes.disconnectAlarms.map(t => t.id), ['INT-PT1']);
  });
});

describe('Intake MQTT key normalization and live r_data payload flow', () => {
  beforeEach(() => {
    resetStationCadence();
  });

  it('normalizes Level2 and Rate_Rate while ignoring faulty Level1 and unmapped Level3 and preserving legacy Intake, WTP, and OHT aliases', () => {
    assert.equal(normalizeIntakeMqttKey('Level2'), 'LEVEL');
    assert.equal(normalizeIntakeMqttKey('level2'), 'LEVEL');
    assert.equal(normalizeIntakeMqttKey('Level'), 'LEVEL');
    assert.equal(normalizeIntakeMqttKey('Level1'), 'Level1');
    assert.equal(normalizeIntakeMqttKey('level1'), 'level1');
    assert.equal(normalizeIntakeMqttKey('Level3'), 'Level3');
    assert.equal(normalizeIntakeMqttKey('Rate_Rate'), 'FLOW');
    assert.equal(normalizeIntakeMqttKey('rate_rate'), 'FLOW');
    assert.equal(normalizeIntakeMqttKey('Rate_Rate1'), 'FLOW');
    assert.equal(normalizeIntakeMqttKey('FLOW_IN'), 'FLOW');
    assert.equal(normalizeIntakeMqttKey('PT_COM'), 'PT_03');
    assert.equal(normalizeIntakeMqttKey('Totalizer'), 'TOTALIZER');
    assert.equal(normalizeIntakeMqttKey('FLOW_TOTALIZER'), 'TOTALIZER');

    assert.ok(VALID_INTAKE_KEYS.includes('Level2'));
    assert.ok(VALID_INTAKE_KEYS.includes('Level'));
    assert.ok(!VALID_INTAKE_KEYS.includes('Level1'));
    assert.ok(!VALID_INTAKE_KEYS.includes('Level3'));
    assert.ok(VALID_INTAKE_KEYS.includes('Rate_Rate'));
    assert.ok(VALID_INTAKE_KEYS.includes('Rate_Rate1'));
    assert.ok(VALID_INTAKE_KEYS.includes('Totalizer'));

    assert.equal(normalizeOhtMqttKey('LT_level1'), 'LEVEL');
    assert.equal(normalizeOhtMqttKey('flow rate1'), 'FLOW');
    assert.equal(normalizeOhtMqttKey('Totalizer1'), 'TOTALIZER');
    assert.equal(normalizeWtpMqttKey('LT_level_per1'), 'CWR_LEVEL');
    assert.equal(normalizeWtpMqttKey('flow_rate1'), 'FLOW');
    assert.equal(normalizeWtpMqttKey('pump1_pt1'), 'PT_01');
    assert.equal(normalizeWtpMqttKey('pump2_pt'), 'PT_02');
    assert.equal(normalizeWtpMqttKey('pt_common'), 'PT_03');
    assert.equal(normalizeWtpMqttKey('chlorine'), 'CL');
  });

  it('parses and maps the live Intake params.r_data payload using Level2 (ignoring err:"2" Level1 and unmapped Level3) into canonical Intake tags and derived pumps', () => {
    const rawPayload = JSON.stringify({
      params: {
        dir: 'up',
        id: '00601926072200003818',
        r_data: [
          { name: 'Level1', err: '2' },
          { name: 'PT_01', value: '3', err: '0' },
          { name: 'PT_02', value: '0', err: '0' },
          { name: 'PT_03', value: '4', err: '0' },
          { name: 'Rate_Rate', value: '68.8763', err: '0' },
          { name: 'Totalizer', value: '9967', err: '0' },
          { name: 'Level2', value: '87', err: '0' },
          { name: 'Level3', value: '5701632', err: '0' },
        ],
      },
    });

    const parsedChunks = parseMqttPayload(rawPayload);
    const combinedPayload: Record<string, string | number | null> = {};
    parsedChunks.forEach(chunk => Object.assign(combinedPayload, chunk));

    const updates = new Map<string, number>();
    const corruptTags: string[] = [];
    for (const [rawKey, rawVal] of Object.entries(combinedPayload)) {
      const mqttKey = normalizeIntakeMqttKey(rawKey);
      if (!VALID_INTAKE_KEYS.includes(rawKey) && !VALID_INTAKE_KEYS.includes(mqttKey)) continue;
      const sensor = INTAKE_SENSORS.find(s => s.mqttKey === mqttKey || s.mqttKey === rawKey);
      if (!sensor) continue;
      if (rawVal === null || rawVal === undefined) {
        corruptTags.push(sensor.id);
        continue;
      }
      const numeric = typeof rawVal === 'string' ? parseFloat(rawVal) : rawVal;
      if (!Number.isFinite(numeric)) {
        corruptTags.push(sensor.id);
        continue;
      }
      const rounded = sensor.instrumentType === 'flow' ? Math.round(numeric * 10) / 10 : numeric;
      updates.set(sensor.id, rounded);
      const pumpId = PT_TO_PUMP_MAP[sensor.id];
      if (pumpId && sensor.instrumentType === 'pt') {
        updates.set(pumpId, rounded > 1.5 ? 1 : 0);
      }
    }

    assert.deepEqual(corruptTags, []);

    const baseTags: TagData[] = INTAKE_SENSORS.map(s => makeTag({
      id: s.id,
      label: s.label,
      unit: s.unit,
      min: s.min,
      max: s.max,
      mqttKey: s.mqttKey,
      section: 'intake',
      instrumentType: s.instrumentType,
      sensorType: s.type,
      notInstalled: s.notInstalled,
      value: 0,
      status: 'unknown',
      source: undefined,
      lastDataTime: undefined,
    }));

    const packetTime = new Date(1_700_000_000_000);
    const updatedTags = applyTagUpdates(baseTags, updates, packetTime, 'Orbit/BICHIYA/INTAKE/0000000001');
    const byId = new Map(updatedTags.map(t => [t.id, t]));

    assert.equal(byId.get('INT-LT')?.value, 87);
    assert.equal(byId.get('INT-PT1')?.value, 3);
    assert.equal(byId.get('INT-PT2')?.value, 0);
    assert.equal(byId.get('INT-CombinedPT')?.value, 4);
    assert.equal(byId.get('INT-Flow')?.value, 68.9);
    assert.equal(byId.get('INT-Totalizer')?.value, 9967);
    assert.equal(byId.get('INT-Pump1')?.value, 1);
    assert.equal(byId.get('INT-Pump2')?.value, 0);

    assert.equal(getTagConnection(byId.get('INT-LT')), 'connected');
    assert.equal(getTagConnection(byId.get('INT-PT2')), 'inactive');
  });

  it('treats err != "0" entries on Level2 in Intake r_data as null without overwriting healthy readings', () => {
    const rawPayload = JSON.stringify({
      params: {
        dir: 'up',
        id: '00601926072200003818',
        r_data: [
          { name: 'Level1', err: '2' },
          { name: 'Level2', value: '87', err: '1' },
          { name: 'Rate_Rate', value: '68.8763', err: '0' },
        ],
      },
    });

    const parsedChunks = parseMqttPayload(rawPayload);
    const combinedPayload: Record<string, string | number | null> = {};
    parsedChunks.forEach(chunk => Object.assign(combinedPayload, chunk));

    assert.equal(combinedPayload.Level1, null);
    assert.equal(combinedPayload.Level2, null);
    assert.equal(combinedPayload.Rate_Rate, '68.8763');
  });
});

describe('WTP / OHT RTU mapping, fault log deduplication, and trend null filtering', () => {
  beforeEach(() => {
    resetStationCadence();
  });

  it('parses and maps live WTP params.r_data packet using cwr_lvl_mtr fallback when LT_level_per1 has err:"2" without false null fault', () => {
    const rawPayload = JSON.stringify({
      params: {
        dir: 'up',
        id: '00601926072200006541',
        r_data: [
          { name: 'LT_level_per1', err: '2' },
          { name: 'flow_rate1', value: '68.193', err: '0' },
          { name: 'totalizer1', value: '196608', err: '0' },
          { name: 'pump1_pt1', value: '0', err: '0' },
          { name: 'pump2_pt', value: '0', err: '0' },
          { name: 'pt_common', value: '2', err: '0' },
          { name: 'ph', value: '7.16', err: '0' },
          { name: 'chlorine', value: '0', err: '0' },
          { name: 'turbidity', value: '0', err: '0' },
          { name: 'cwr_lvl_mtr', value: '3', err: '0' },
        ],
      },
    });

    const parsedChunks = parseMqttPayload(rawPayload);
    const combinedPayload: Record<string, string | number | null> = {};
    parsedChunks.forEach(chunk => Object.assign(combinedPayload, chunk));

    assert.equal(combinedPayload.LT_level_per1, null);
    assert.equal(combinedPayload.cwr_lvl_mtr, '3');
    assert.equal(combinedPayload.ph, '7.16');
    assert.equal(combinedPayload.chlorine, '0');
    assert.equal(combinedPayload.turbidity, '0');

    const cwrRes = resolveWtpCwrLevelPct(combinedPayload);
    assert.deepEqual(cwrRes, { hasInput: true, value: 75, source: 'meter_fallback' });

    const effectiveEntries: Array<[string, string | number | null]> = [];
    for (const [k, v] of Object.entries(combinedPayload)) {
      if (normalizeWtpMqttKey(k) === 'CWR_LEVEL') continue;
      effectiveEntries.push([k, v]);
    }
    if (cwrRes.hasInput) effectiveEntries.push(['CWR_LEVEL', cwrRes.value]);

    const updates = new Map<string, number>();
    const corruptTags: string[] = [];
    for (const [rawKey, rawVal] of effectiveEntries) {
      const mqttKey = normalizeWtpMqttKey(rawKey);
      if (!VALID_WTP_KEYS.includes(rawKey) && !VALID_WTP_KEYS.includes(mqttKey)) continue;
      const sensor = WTP_SENSORS.find(s => s.mqttKey === mqttKey || s.mqttKey === rawKey);
      if (!sensor) continue;
      if (rawVal === null || rawVal === undefined) {
        corruptTags.push(sensor.id);
        continue;
      }
      const numeric = typeof rawVal === 'string' ? parseFloat(rawVal) : rawVal;
      if (!Number.isFinite(numeric) || isCorruptNumericValue(sensor, numeric)) {
        corruptTags.push(sensor.id);
        continue;
      }
      const rounded =
        sensor.instrumentType === 'flow' || sensor.instrumentType === 'turbidity'
          ? Math.round(numeric * 10) / 10
          : sensor.instrumentType === 'totalizer'
            ? numeric
            : Math.round(numeric * 100) / 100;
      updates.set(sensor.id, rounded);
    }

    assert.deepEqual(corruptTags, []);

    const baseTags: TagData[] = WTP_SENSORS.map(s => makeTag({
      id: s.id,
      label: s.label,
      unit: s.unit,
      min: s.min,
      max: s.max,
      mqttKey: s.mqttKey,
      section: 'wtp',
      subsection: s.subsection,
      instrumentType: s.instrumentType,
      sensorType: s.type,
      notInstalled: s.notInstalled,
      value: 0,
      status: 'unknown',
      source: undefined,
      lastDataTime: undefined,
    }));

    const packetTime = new Date(1_700_000_000_000);
    const updatedTags = applyTagUpdates(baseTags, updates, packetTime, 'Orbit/BICHIYA/WTP/0000000001');
    const byId = new Map(updatedTags.map(t => [t.id, t]));

    // cwr_lvl_mtr "3" (4m full scale) -> 75% on WTP-LT-CW with no null fault
    assert.equal(byId.get('WTP-LT-CW')?.value, 75);
    assert.equal(byId.get('WTP-LT-CW')?.status, 'connected');
    assert.equal(getTagConnection(byId.get('WTP-LT-CW')), 'connected');

    assert.equal(byId.get('WTP-Flow-IN')?.value, 68.2);
    assert.equal(byId.get('WTP-Totalizer')?.value, 196608);
    assert.equal(byId.get('WTP-PT1')?.value, 0);
    assert.equal(byId.get('WTP-PT2')?.value, 0);
    assert.equal(byId.get('WTP-CombinedPT1')?.value, 2);
    assert.equal(byId.get('WTP-PH')?.value, 7.16);
    assert.equal(byId.get('WTP-CL')?.value, 0);
    assert.equal(byId.get('WTP-TA')?.value, 0);

    assert.equal(getTagConnection(byId.get('WTP-PH')), 'connected');
    assert.equal(getTagConnection(byId.get('WTP-CL')), 'inactive');
    assert.equal(getTagConnection(byId.get('WTP-TA')), 'inactive');
  });

  it('prefers valid LT_level_per1 over cwr_lvl_mtr and rejects corrupt cwr_lvl_mtr bounds', () => {
    const cwrSensor = WTP_SENSORS.find(s => s.id === 'WTP-LT-CW')!;
    const primaryCheck = (v: number) => isCorruptNumericValue(cwrSensor, v);

    // Primary wins when valid alongside cwr_lvl_mtr (no collision drop)
    assert.deepEqual(
      resolveWtpCwrLevelPct({ LT_level_per1: '62', cwr_lvl_mtr: '2.49445' }, primaryCheck),
      { hasInput: true, value: 62, source: 'primary' }
    );

    // Linear 4m conversion exact rounding (2.49445 / 4 * 100 = 62.36125 -> 62.4)
    assert.equal(convertWtpCwrMetersToPct('2.49445'), 62.4);
    assert.equal(convertWtpCwrMetersToPct('4'), 100);
    assert.equal(convertWtpCwrMetersToPct('0'), 0);

    // Corrupt cwr_lvl_mtr (< -0.5 or > 6.0) with faulted LT_level_per1 emits null fault
    assert.deepEqual(
      resolveWtpCwrLevelPct({ LT_level_per1: null, cwr_lvl_mtr: '9' }, primaryCheck),
      { hasInput: true, value: null, source: 'meter_fallback' }
    );
    assert.deepEqual(
      resolveWtpCwrLevelPct({ LT_level_per1: null, cwr_lvl_mtr: '-1' }, primaryCheck),
      { hasInput: true, value: null, source: 'meter_fallback' }
    );
  });

  it('allows 32767 and 65535 on totalizer sensors while still rejecting them on non-totalizers and enforcing > 2*max', () => {
    const oht1Totalizer = ALL_OHT_SENSORS.find(s => s.id === 'OHT1-Totalizer')!;
    const oht1Lt = ALL_OHT_SENSORS.find(s => s.id === 'OHT1-LT')!;

    assert.equal(isCorruptNumericValue(oht1Totalizer, 32767), false);
    assert.equal(isCorruptNumericValue(oht1Totalizer, 65535), false);
    assert.equal(isCorruptNumericValue(oht1Totalizer, 3027160), true); // > sensor.max * 2.0 (1999998)

    assert.equal(isCorruptNumericValue(oht1Lt, 32767), true);
    assert.equal(isCorruptNumericValue(oht1Lt, 65535), true);
  });

  it('maps OHT-1, OHT-2, and OHT-3 RTU formats cleanly without cross-key collisions', () => {
    const cases = [
      { sub: 'OHT-1', prefix: 'OHT1', keys: { LT_level1: '100', Pressure: '0', totalizer1: '42316', 'flow rate1': '0' } },
      { sub: 'OHT-2', prefix: 'OHT2', keys: { LT_Level: '72', Pressure: '0', Flow_rate: '0', Totalizer1: '48665' } },
      { sub: 'OHT-3', prefix: 'OHT3', keys: { LT_Level: '64', Pressure: '1.2', Flow_Rate: '18.4', Totalizer1: '51200' } },
    ];

    for (const c of cases) {
      const sensors = ALL_OHT_SENSORS.filter(s => s.subsection === c.sub);
      const mapped = new Map<string, number>();
      for (const [rawKey, rawVal] of Object.entries(c.keys)) {
        const mqttKey = normalizeOhtMqttKey(rawKey);
        assert.ok(VALID_OHT_KEYS.includes(rawKey) || VALID_OHT_KEYS.includes(mqttKey));
        const sensor = sensors.find(s => s.mqttKey === mqttKey);
        assert.ok(sensor, `Missing sensor for ${c.sub} ${rawKey}`);
        mapped.set(sensor.id, parseFloat(rawVal));
      }
      assert.equal(mapped.size, 4);
      assert.ok(mapped.has(`${c.prefix}-LT`));
      assert.ok(mapped.has(`${c.prefix}-PT`));
      assert.ok(mapped.has(`${c.prefix}-Flow-IN`));
      assert.ok(mapped.has(`${c.prefix}-Totalizer`));
    }
  });

  it('deduplicates repeated err:"2" null faults and resets lastSaved on recovery', () => {
    const t0 = 1_700_000_000_000;

    // First corrupt/err:"2" packet queues one null fault row
    const firstFault = evaluateCorruptLogTransition(undefined, t0);
    assert.equal(firstFault.shouldQueue, true);
    assert.equal(firstFault.reason, 'alarm');
    assert.equal(firstFault.value, null);
    assert.deepEqual(firstFault.nextSaved, { value: null, at: t0, inAlarm: true });

    // Second & third repeated err:"2" packets 15s later do NOT spam pendingLogs
    const repeatFault = evaluateCorruptLogTransition(firstFault.nextSaved, t0 + 15_000);
    assert.equal(repeatFault.shouldQueue, false);
    assert.equal(repeatFault.nextSaved, undefined);

    // Sensor recovers to a normal analog reading -> resets lastSaved without queuing spam
    const recoverNormal = evaluateValidLogTransition(firstFault.nextSaved, 'analog', 55, false, t0 + 30_000);
    assert.equal(recoverNormal.shouldQueue, false);
    assert.deepEqual(recoverNormal.nextSaved, { value: 55, at: t0 + 30_000, inAlarm: false });

    // A subsequent fault transition queues again cleanly
    const secondFault = evaluateCorruptLogTransition(recoverNormal.nextSaved, t0 + 45_000);
    assert.equal(secondFault.shouldQueue, true);
    assert.equal(secondFault.reason, 'alarm');

    // Recovering directly from fault to abnormal reading (e.g., chlorine = 0) logs the abnormal value
    const recoverAbnormal = evaluateValidLogTransition(secondFault.nextSaved, 'analog', 0, true, t0 + 60_000);
    assert.equal(recoverAbnormal.shouldQueue, true);
    assert.equal(recoverAbnormal.reason, 'alarm');
    assert.equal(recoverAbnormal.value, 0);

    // Uninstalled sensors never queue null faults
    const notInstalledFault = evaluateCorruptLogTransition(undefined, t0, true);
    assert.equal(notInstalledFault.shouldQueue, false);
  });

  it('filters null fault rows out of numeric trends without dropping genuine zero readings', () => {
    const filtered = filterValidTrendRows([
      { timestamp: '2026-12-15T09:00:00Z', value: 7.08 },
      { timestamp: '2026-12-15T09:05:00Z', value: null },
      { timestamp: '2026-12-15T09:10:00Z', value: 0 },
      { timestamp: '2026-12-15T09:15:00Z', value: undefined },
      { timestamp: '2026-12-15T09:20:00Z', value: '' },
      { timestamp: '2026-12-15T09:25:00Z', value: '7.16' },
    ]);

    assert.deepEqual(filtered, [
      { timestamp: '2026-12-15T09:00:00Z', value: 7.08 },
      { timestamp: '2026-12-15T09:10:00Z', value: 0 },
      { timestamp: '2026-12-15T09:25:00Z', value: 7.16 },
    ]);
  });

  it('hydrates WTP pH=7, chlorine=0, turbidity=0 cleanly while keeping null LT offline', () => {
    const nowMs = 1_700_000_600_000;
    const ts = new Date(nowMs - 120_000).toISOString();
    const rows: HistorianLogSnapshotRow[] = [
      { section: 'wtp', tag_id: 'WTP-PH', value: 7, timestamp: ts },
      { section: 'wtp', tag_id: 'WTP-CL', value: 0, timestamp: ts },
      { section: 'wtp', tag_id: 'WTP-TA', value: 0, timestamp: ts },
      { section: 'wtp', tag_id: 'WTP-LT-CW', value: null, timestamp: ts },
    ];
    const latestMap = buildLatestHistorianMap(rows, nowMs, DEFAULT_OFFLINE_AFTER_MS);
    const prevTags: TagData[] = [
      makeTag({ id: 'WTP-PH', section: 'wtp', subsection: 'outlet', value: 0, status: 'unknown', source: undefined, lastDataTime: undefined }),
      makeTag({ id: 'WTP-CL', section: 'wtp', subsection: 'outlet', value: 0, status: 'unknown', source: undefined, lastDataTime: undefined }),
      makeTag({ id: 'WTP-TA', section: 'wtp', subsection: 'outlet', value: 0, status: 'unknown', source: undefined, lastDataTime: undefined }),
      makeTag({ id: 'WTP-LT-CW', section: 'wtp', value: 0, status: 'unknown', source: undefined, lastDataTime: undefined }),
    ];

    const merged = mergeConfigAndHistorianIntoTags(prevTags, 'wtp', [], latestMap, nowMs);
    assert.equal(merged[0].value, 7);
    assert.equal(getTagConnection(merged[0]), 'connected');
    assert.equal(merged[1].value, 0);
    assert.equal(getTagConnection(merged[1]), 'inactive');
    assert.equal(merged[2].value, 0);
    assert.equal(getTagConnection(merged[2]), 'inactive');
    assert.equal(getTagConnection(merged[3]), 'no-data');
  });
});
