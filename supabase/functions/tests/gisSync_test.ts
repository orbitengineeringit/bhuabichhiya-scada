import assert from "node:assert/strict";
import {
  buildGarudPayload,
  collectFreshReadings,
  MAX_READING_AGE_MS,
  TAG,
  type GisConfig,
} from "../gis-sync/payload.ts";

const cfg: GisConfig = {
  api_token: "test-token",
  vendor_key: "test-vendor",
  intake_device_id: "DEV-INT",
  wtp_device_id: "DEV-WTP",
  oht1_device_id: "DEV-OHT1",
  oht2_device_id: "DEV-OHT2",
  oht3_device_id: "DEV-OHT3",
};

const now = new Date("2026-12-09T12:00:00.000Z");
const nowMs = now.getTime();
const freshTs = new Date(nowMs - 2 * 60 * 1000).toISOString();
const boundaryFreshTs = new Date(nowMs - MAX_READING_AGE_MS).toISOString();
const staleTs = new Date(nowMs - MAX_READING_AGE_MS - 1).toISOString();

Deno.test("all 5 stations live produces full Garud payload with fresh readings only", () => {
  const latest = collectFreshReadings([
    // Older reading first to verify newest timestamp wins regardless of ordering
    { tag_id: TAG.intake.flow, value: 999, timestamp: boundaryFreshTs },
    { tag_id: TAG.intake.flow, value: 100, timestamp: freshTs },
    { tag_id: TAG.intake.lt, value: 4.5, timestamp: freshTs },
    { tag_id: TAG.intake.pt, value: 2.8, timestamp: freshTs },
    // Stale and null rows should be ignored
    { tag_id: TAG.wtp.inFlow, value: 500, timestamp: staleTs },
    { tag_id: TAG.wtp.inFlow, value: null, timestamp: freshTs },
    { tag_id: TAG.wtp.inFlow, value: 65.5938, timestamp: freshTs },
    { tag_id: TAG.wtp.cwr, value: 62, timestamp: freshTs },
    { tag_id: TAG.wtp.trPh, value: 7.9, timestamp: freshTs },
    { tag_id: TAG.oht(1).lt, value: 3.1, timestamp: freshTs },
    { tag_id: TAG.oht(2).pt, value: 1.4, timestamp: freshTs },
    { tag_id: TAG.oht(3).flow, value: 50, timestamp: boundaryFreshTs },
  ], nowMs);

  const { payload, liveStations } = buildGarudPayload(cfg, latest, now);
  assert.deepEqual(liveStations, {
    intake: true,
    wtp: true,
    oht1: true,
    oht2: true,
    oht3: true,
  });
  assert.ok(payload);
  assert.deepEqual(payload.auth, { token: "test-token", vendorKey: "test-vendor" });

  const intake = payload.intake as Record<string, unknown>;
  assert.equal(intake.intakWell_Device_id, "DEV-INT");
  assert.equal(intake.outletFlow_mld, 2.4); // 100 * 0.024
  assert.equal(intake.intakeWellLevel_mtr, 4.5);
  assert.equal(intake.headerActualPressure, 2.8);
  assert.equal(intake.recordDateTime, "2026-12-09T17:30:00.000");

  const intakePumps = payload.intakePumps as Array<Record<string, unknown>>;
  assert.equal(intakePumps.length, 1);
  assert.equal(intakePumps[0].actualPressure, 2.8);

  const wtpUnits = payload.wtpUnits as Array<Record<string, unknown>>;
  assert.equal(wtpUnits.length, 1);
  const wtp = wtpUnits[0].wtp as Record<string, unknown>;
  assert.equal(wtp.wtP_Device_id, "DEV-WTP");
  assert.equal(wtp.inletFlow_mld, Number((65.5938 * 0.024).toFixed(4)));
  assert.equal(wtp.cwrLevel, 62);
  assert.equal(wtp.treatedPh, 7.9);
  assert.deepEqual(wtpUnits[0].pumps, []);

  const ohts = wtpUnits[0].ohts as Array<Record<string, unknown>>;
  assert.equal(ohts.length, 3);
  assert.deepEqual(ohts.map((o) => o.ohT_Device_id), ["DEV-OHT1", "DEV-OHT2", "DEV-OHT3"]);
  assert.equal(ohts[2].inletFlow_mld, 1.2); // 50 * 0.024
});

Deno.test("OHT2 & OHT3 live when Intake, WTP, and OHT1 are offline keeps full required schema with 0 for offline stations", () => {
  const latest = collectFreshReadings([
    { tag_id: TAG.intake.pt, value: 2.2, timestamp: staleTs },
    { tag_id: TAG.wtp.cwr, value: 55, timestamp: staleTs },
    { tag_id: TAG.oht(1).lt, value: 4.2, timestamp: staleTs },
    { tag_id: TAG.oht(2).flow, value: 3.125, timestamp: freshTs },
    { tag_id: TAG.oht(2).pt, value: 2, timestamp: freshTs },
    { tag_id: TAG.oht(3).lt, value: 64, timestamp: freshTs },
    { tag_id: TAG.oht(3).pt, value: 2, timestamp: freshTs },
  ], nowMs);

  const { payload, liveStations } = buildGarudPayload(cfg, latest, now);
  assert.deepEqual(liveStations, {
    intake: false,
    wtp: false,
    oht1: false,
    oht2: true,
    oht3: true,
  });
  assert.ok(payload);

  const intake = payload.intake as Record<string, unknown>;
  assert.equal(intake.intakWell_Device_id, "DEV-INT");
  assert.equal(intake.intakeWellLevel_mtr, 0);
  assert.equal(intake.outletFlow_mld, 0);
  assert.equal(intake.headerActualPressure, 0);

  const intakePumps = payload.intakePumps as Array<Record<string, unknown>>;
  assert.equal(intakePumps.length, 1);
  assert.equal(intakePumps[0].actualPressure, 0);

  const wtpUnits = payload.wtpUnits as Array<Record<string, unknown>>;
  assert.equal(wtpUnits.length, 1);
  const wtp = wtpUnits[0].wtp as Record<string, unknown>;
  assert.equal(wtp.wtP_Device_id, "DEV-WTP");
  assert.equal(wtp.cwrLevel, 0);
  assert.equal(wtp.inletFlow_mld, 0);
  assert.deepEqual(wtpUnits[0].pumps, []);

  const ohts = wtpUnits[0].ohts as Array<Record<string, unknown>>;
  assert.equal(ohts.length, 3);
  assert.equal(ohts[0].ohT_Device_id, "DEV-OHT1");
  assert.equal(ohts[0].waterLevel_mld, 0);
  assert.equal(ohts[0].inletPressure, 0);
  assert.equal(ohts[1].ohT_Device_id, "DEV-OHT2");
  assert.equal(ohts[1].inletFlow_mld, 0.075);
  assert.equal(ohts[1].inletPressure, 2);
  assert.equal(ohts[2].ohT_Device_id, "DEV-OHT3");
  assert.equal(ohts[2].waterLevel_mld, 64);
  assert.equal(ohts[2].inletPressure, 2);
});

Deno.test("WTP-only live sends WTP values and 0s for offline Intake and OHTs", () => {
  const latest = collectFreshReadings([
    { tag_id: TAG.intake.flow, value: 120, timestamp: staleTs },
    { tag_id: TAG.wtp.cl, value: 0.85, timestamp: freshTs },
    { tag_id: TAG.oht(1).pt, value: 1.2, timestamp: staleTs },
  ], nowMs);

  const { payload, liveStations } = buildGarudPayload(cfg, latest, now);
  assert.deepEqual(liveStations, {
    intake: false,
    wtp: true,
    oht1: false,
    oht2: false,
    oht3: false,
  });
  assert.ok(payload);
  const intake = payload.intake as Record<string, unknown>;
  assert.equal(intake.outletFlow_mld, 0);
  assert.ok(payload.intakePumps);

  const wtpUnits = payload.wtpUnits as Array<Record<string, unknown>>;
  assert.equal(wtpUnits.length, 1);
  const wtp = wtpUnits[0].wtp as Record<string, unknown>;
  assert.equal(wtp.wtP_Device_id, "DEV-WTP");
  assert.equal(wtp.chlorine, 0.85);
  assert.deepEqual(wtpUnits[0].pumps, []);
  const ohts = wtpUnits[0].ohts as Array<Record<string, unknown>>;
  assert.equal(ohts.length, 3);
  assert.equal(ohts[0].inletPressure, 0);
});

Deno.test("Intake-only live sends Intake values and 0s for offline WTP and OHTs", () => {
  const latest = collectFreshReadings([
    { tag_id: TAG.intake.pt, value: 3.1, timestamp: freshTs },
    { tag_id: TAG.wtp.trPh, value: 7.4, timestamp: staleTs },
    { tag_id: TAG.oht(2).lt, value: 2.0, timestamp: staleTs },
  ], nowMs);

  const { payload, liveStations } = buildGarudPayload(cfg, latest, now);
  assert.deepEqual(liveStations, {
    intake: true,
    wtp: false,
    oht1: false,
    oht2: false,
    oht3: false,
  });
  assert.ok(payload);
  const intake = payload.intake as Record<string, unknown>;
  assert.equal(intake.headerActualPressure, 3.1);
  assert.ok(payload.intakePumps);
  const wtpUnits = payload.wtpUnits as Array<Record<string, unknown>>;
  assert.equal(wtpUnits.length, 1);
  const wtp = wtpUnits[0].wtp as Record<string, unknown>;
  assert.equal(wtp.treatedPh, 0);
  assert.equal((wtpUnits[0].ohts as Array<Record<string, unknown>>).length, 3);
});

Deno.test("all 5 stations offline returns null payload so sync is skipped", () => {
  const latest = collectFreshReadings([
    { tag_id: TAG.intake.pt, value: 2.5, timestamp: staleTs },
    { tag_id: TAG.wtp.cwr, value: 60, timestamp: staleTs },
    { tag_id: TAG.wtp.trPh, value: null, timestamp: freshTs },
    { tag_id: TAG.wtp.cl, value: "NaN", timestamp: freshTs },
    { tag_id: TAG.oht(1).lt, value: 3.3, timestamp: staleTs },
    { tag_id: TAG.oht(2).lt, value: 3.3, timestamp: staleTs },
    { tag_id: TAG.oht(3).lt, value: 3.3, timestamp: staleTs },
  ], nowMs);

  assert.equal(latest.size, 0);
  const { payload, liveStations } = buildGarudPayload(cfg, latest, now);
  assert.equal(payload, null);
  assert.deepEqual(liveStations, {
    intake: false,
    wtp: false,
    oht1: false,
    oht2: false,
    oht3: false,
  });
});

Deno.test("Intake RTU values (INT-LT = 75%, INT-Flow = 68.1977, INT-PT1 = 0) pass direct level to Garud and offline Intake sends 0", () => {
  const intakeOnlyLatest = collectFreshReadings([
    { tag_id: TAG.intake.lt, value: 75, timestamp: freshTs },
    { tag_id: TAG.intake.flow, value: 68.1977, timestamp: freshTs },
    { tag_id: TAG.intake.pt, value: 0, timestamp: freshTs },
  ], nowMs);

  const liveRes = buildGarudPayload(cfg, intakeOnlyLatest, now);
  assert.deepEqual(liveRes.liveStations, {
    intake: true,
    wtp: false,
    oht1: false,
    oht2: false,
    oht3: false,
  });
  assert.ok(liveRes.payload);
  const liveIntake = liveRes.payload.intake as Record<string, unknown>;
  assert.equal(liveIntake.intakeWellLevel_mtr, 75);
  assert.equal(liveIntake.outletFlow_mld, Number((68.1977 * 0.024).toFixed(4)));
  assert.equal(liveIntake.headerActualPressure, 0);
  const livePumps = liveRes.payload.intakePumps as Array<Record<string, unknown>>;
  assert.equal(livePumps[0].actualPressure, 0);

  // When Intake is stale/offline while another station is live, Intake must send 0s.
  const intakeOfflineLatest = collectFreshReadings([
    { tag_id: TAG.intake.lt, value: 75, timestamp: staleTs },
    { tag_id: TAG.intake.flow, value: 68.1977, timestamp: staleTs },
    { tag_id: TAG.intake.pt, value: 10, timestamp: staleTs },
    { tag_id: TAG.wtp.cwr, value: 62, timestamp: freshTs },
  ], nowMs);

  const offlineRes = buildGarudPayload(cfg, intakeOfflineLatest, now);
  assert.deepEqual(offlineRes.liveStations, {
    intake: false,
    wtp: true,
    oht1: false,
    oht2: false,
    oht3: false,
  });
  assert.ok(offlineRes.payload);
  const offlineIntake = offlineRes.payload.intake as Record<string, unknown>;
  assert.equal(offlineIntake.intakeWellLevel_mtr, 0);
  assert.equal(offlineIntake.outletFlow_mld, 0);
  assert.equal(offlineIntake.headerActualPressure, 0);
  const offlinePumps = offlineRes.payload.intakePumps as Array<Record<string, unknown>>;
  assert.equal(offlinePumps[0].actualPressure, 0);
});
