import assert from "node:assert/strict";
import {
  alertConfig,
  MINUTE,
  type StationConfig,
} from "../_shared/alertConfig.ts";
import {
  emptyStationEvidence,
  recordObservation,
} from "../_shared/alertEvidence.ts";
import {
  type FallbackTagRule,
  fingerprintProcessValues,
  parseMqttReadings,
} from "../_shared/alertMqtt.ts";

const aliases = new Map([
  ["PT", "pressure"],
  ["PT_01", "pressure"],
  ["FLOW", "flow"],
  ["WIRE_BREAK", "wireBreak"],
]);

Deno.test("collector reads valid legacy envelopes without interpreting metadata as measurements", () => {
  for (
    const packet of [
      '{"PT":{"value":"-0.02"},"FLOW":5,"timestamp":"2040-01-01"}',
      '{"equipment_data":{"PT":{"value":"-0.02"},"FLOW":5}}',
      '{"equipment_data":"{\\"PT\\":\\"-0.02\\",\\"FLOW\\":5}"}',
      '[{"name":"PT","value":"-0.02"},{"FLOW":5}]',
      '{"tag":"PT","value":"-0.02"}\n{"FLOW":5}',
    ]
  ) {
    assert.deepEqual({ ...parseMqttReadings(packet, aliases) }, {
      pressure: -0.02,
      flow: 5,
    });
  }
});

Deno.test("full process fingerprints preserve original value bytes and ignore transport metadata", async () => {
  async function fingerprint(packet: string) {
    const tokens = new Map<string, string>();
    parseMqttReadings(packet, aliases, undefined, undefined, tokens);
    return await fingerprintProcessValues(["pressure", "flow"], tokens);
  }
  const first = await fingerprint(
    '{"PT":{"value":1.50},"FLOW":5,"timestamp":1}',
  );
  assert.match(first ?? "", /^[0-9a-f]{64}$/);
  assert.equal(
    first,
    await fingerprint('{"timestamp":2,"FLOW":5,"PT":{"value":1.50}}'),
  );
  assert.notEqual(
    first,
    await fingerprint('{"PT":{"value":1.5},"FLOW":5,"timestamp":1}'),
  );
  assert.equal(await fingerprint('{"PT":1.50}'), undefined);
});

Deno.test("collector rejects ambiguous JSON sequences and handles configured digital fault flags", () => {
  assert.deepEqual({
    ...parseMqttReadings('junk {"PT":1} {"FLOW":5}', aliases),
  }, {});
  assert.deepEqual({
    ...parseMqttReadings('{"PT":1} {"FLOW":5} garbage', aliases),
  }, {});
  assert.deepEqual({
    ...parseMqttReadings('{"PT":1} {"PT_01":0} {"FLOW":5}', aliases),
  }, { flow: 5 });
  assert.deepEqual(
    {
      ...parseMqttReadings(
        '{"wire_break":true,"PT":false}',
        aliases,
        (key) => key.toUpperCase(),
        new Set(["wireBreak"]),
      ),
    },
    { wireBreak: 1 },
  );
});

Deno.test("distinct same-millisecond packets merge without increasing duplicate evidence", () => {
  const station = alertConfig.stations[0];
  const sample = {
    stationId: station.id,
    receivedAt: MINUTE,
    retained: false,
    readings: { "INT-PT1": -0.1 },
  };
  const first = recordObservation(
    station,
    alertConfig.settings,
    emptyStationEvidence(),
    sample,
  );
  const distinct = recordObservation(station, alertConfig.settings, first, {
    ...sample,
    readings: { "INT-PT1": -0.2, "INT-PT2": 2.1 },
  });
  assert.equal(distinct.readings["INT-PT1"], -0.2);
  assert.equal(distinct.readings["INT-PT2"], 2.1);
  assert.equal(distinct.faults["INT-PT1"].count, 1);
  assert.equal(
    recordObservation(station, alertConfig.settings, distinct, {
      ...sample,
      readings: { "INT-PT1": -0.2, "INT-PT2": 2.1 },
    }),
    distinct,
  );
});

Deno.test("partial observations sustain unchanged process fingerprints between full frames", () => {
  const intake = alertConfig.stations[0];
  const station: StationConfig = {
    ...intake,
    tags: {
      "INT-PT1": intake.tags["INT-PT1"],
      "INT-PT2": intake.tags["INT-PT2"],
    },
  };
  const full = {
    stationId: station.id,
    retained: false,
    readings: { "INT-PT1": 1, "INT-PT2": 2 },
    receivedAt: MINUTE,
    payloadFingerprint: "raw process frame",
  };
  const first = recordObservation(
    station,
    alertConfig.settings,
    emptyStationEvidence(),
    full,
  );
  const partial = recordObservation(station, alertConfig.settings, first, {
    stationId: station.id,
    retained: false,
    readings: { "INT-PT1": 1 },
    receivedAt: 2 * MINUTE,
  });
  assert.equal(partial.frozen?.since, MINUTE);
  assert.equal(partial.frozen?.rawFingerprint, "raw process frame");
  const changed = recordObservation(station, alertConfig.settings, partial, {
    ...full,
    receivedAt: 3 * MINUTE,
    payloadFingerprint: "changed numeric lexeme",
  });
  assert.equal(changed.frozen?.since, 3 * MINUTE);
});

const wtpAliases = new Map([
  ["CWR_LEVEL", "WTP-LT-CW"],
  ["LT_LEVEL_PER", "WTP-LT-CW"],
  ["LT_LEVEL_PER1", "WTP-LT-CW"],
  ["FLOW", "WTP-Flow-IN"],
  ["FLOW_IN", "WTP-Flow-IN"],
  ["FLOW_RATE1", "WTP-Flow-IN"],
  ["TOTALIZER", "WTP-Totalizer"],
  ["FLOW_TOTALIZER", "WTP-Totalizer"],
  ["TOTALIZER1", "WTP-Totalizer"],
  ["PT_01", "WTP-PT1"],
  ["PUMP1_PT1", "WTP-PT1"],
  ["PT_02", "WTP-PT2"],
  ["PUMP2_PT", "WTP-PT2"],
  ["PT_03", "WTP-CombinedPT1"],
  ["PT_COMMON", "WTP-CombinedPT1"],
  ["PH", "WTP-PH"],
  ["CW_PH", "WTP-PH"],
  ["CL", "WTP-CL"],
  ["CW_CL", "WTP-CL"],
  ["CHLORINE", "WTP-CL"],
  ["TR", "WTP-TA"],
  ["CW_TR", "WTP-TA"],
  ["TURBIDITY", "WTP-TA"],
]);

const wtpFallbacks = new Map<string, FallbackTagRule>([
  [
    "CWR_LVL_MTR",
    {
      targetTag: "WTP-LT-CW",
      transform: (mtr) =>
        !Number.isFinite(mtr) || mtr < -0.5 || mtr > 6.0
          ? null
          : Math.round(Math.min(100, Math.max(0, (mtr / 4) * 100)) * 10) / 10,
      tokenPrefix: "mtr:",
    },
  ],
]);

const EXACT_WTP_PAYLOAD =
  '{"params":{"dir":"up","id":"00601926072200006541","r_data":[{"name":"LT_level_per1","value":"62","err":"0"},{"name":"flow_rate1","value":"65.5938","err":"0"},{"name":"totalizer1","value":"16915.2","err":"0"},{"name":"pump1_pt1","value":"0","err":"0"},{"name":"pump2_pt","value":"3.3857","err":"0"},{"name":"pt_common","value":"3.41557","err":"0"},{"name":"ph","value":"7.93647","err":"0"},{"name":"chlorine","value":"2.14327","err":"0"},{"name":"turbidity","value":"1.98197","err":"0"},{"name":"cwr_lvl_mtr","value":"2.49445","err":"0"}]}}';

Deno.test("parses exact Orbit/BICHIYA/WTP/0000000001 params.r_data payload into canonical WTP tags", () => {
  const aliasesWithParams = new Map(wtpAliases);
  aliasesWithParams.set("PARAMS", "shouldNotMatch");
  const tokens = new Map<string, string>();
  const readings = parseMqttReadings(
    EXACT_WTP_PAYLOAD,
    aliasesWithParams,
    (key) => key.toUpperCase(),
    undefined,
    tokens,
    wtpFallbacks,
  );
  assert.deepEqual(
    { ...readings },
    {
      "WTP-LT-CW": 62,
      "WTP-Flow-IN": 65.5938,
      "WTP-Totalizer": 16915.2,
      "WTP-PT1": 0,
      "WTP-PT2": 3.3857,
      "WTP-CombinedPT1": 3.41557,
      "WTP-PH": 7.93647,
      "WTP-CL": 2.14327,
      "WTP-TA": 1.98197,
    },
  );
  assert.equal(Object.hasOwn(readings, "shouldNotMatch"), false);
  assert.equal(tokens.get("WTP-LT-CW"), '"62"');
  assert.equal(tokens.get("WTP-CL"), '"2.14327"');
});

Deno.test("WTP CWR Level falls back to cwr_lvl_mtr (4m scale) when LT_level_per1 errors or is absent, without colliding", () => {
  const fallbackPayload = JSON.stringify({
    params: {
      dir: "up",
      id: "00601926072200006541",
      r_data: [
        { name: "LT_level_per1", err: "2" },
        { name: "flow_rate1", value: "65.5938", err: "0" },
        { name: "cwr_lvl_mtr", value: "3", err: "0" },
      ],
    },
  });
  const tokens = new Map<string, string>();
  const readings = parseMqttReadings(
    fallbackPayload,
    wtpAliases,
    (key) => key.toUpperCase(),
    undefined,
    tokens,
    wtpFallbacks,
  );
  assert.equal(readings["WTP-LT-CW"], 75);
  assert.equal(readings["WTP-Flow-IN"], 65.5938);
  assert.equal(tokens.get("WTP-LT-CW"), 'mtr:"3"');

  // Decimal meter value converts cleanly (2.49445 / 4 * 100 = 62.36125 -> 62.4)
  const decimalReadings = parseMqttReadings(
    JSON.stringify({
      params: { r_data: [{ name: "cwr_lvl_mtr", value: "2.49445", err: "0" }] },
    }),
    wtpAliases,
    (key) => key.toUpperCase(),
    undefined,
    undefined,
    wtpFallbacks,
  );
  assert.equal(decimalReadings["WTP-LT-CW"], 62.4);

  // Corrupt meter values (< -0.5 or > 6.0) or dual errors emit null fault without token
  for (const badMtr of [
    { name: "cwr_lvl_mtr", value: "-0.6", err: "0" },
    { name: "cwr_lvl_mtr", value: "6.5", err: "0" },
    { name: "cwr_lvl_mtr", value: "3", err: "1" },
  ]) {
    const badTokens = new Map<string, string>();
    const badReadings = parseMqttReadings(
      JSON.stringify({
        params: { r_data: [{ name: "LT_level_per1", err: "2" }, badMtr] },
      }),
      wtpAliases,
      (key) => key.toUpperCase(),
      undefined,
      badTokens,
      wtpFallbacks,
    );
    assert.equal(badReadings["WTP-LT-CW"], null);
    assert.equal(badTokens.has("WTP-LT-CW"), false);
  }
});

Deno.test("handles non-zero r_data err flags as null faults without rawTokens and guards duplicate collisions", () => {
  const faultPayload = JSON.stringify({
    params: {
      dir: "up",
      id: "00601926072200006541",
      r_data: [
        { name: "LT_level_per1", value: "62", err: "0" },
        { name: "flow_rate1", value: "0", err: "1" },
        { name: "ph", value: "7.5", err: 2 },
        { name: "chlorine", value: "2.1", err: "" },
      ],
    },
  });
  const tokens = new Map<string, string>();
  const readings = parseMqttReadings(
    faultPayload,
    wtpAliases,
    (key) => key.toUpperCase(),
    undefined,
    tokens,
  );
  assert.deepEqual(
    { ...readings },
    {
      "WTP-LT-CW": 62,
      "WTP-Flow-IN": null,
      "WTP-PH": null,
      "WTP-CL": 2.1,
    },
  );
  assert.equal(tokens.has("WTP-Flow-IN"), false);
  assert.equal(tokens.has("WTP-PH"), false);
  assert.equal(tokens.get("WTP-LT-CW"), '"62"');
  assert.equal(tokens.get("WTP-CL"), '"2.1"');

  // Duplicate canonical tag collision across r_data entries drops the tag and token.
  const collisionPayload = JSON.stringify({
    params: {
      r_data: [
        { name: "ph", value: "7.5", err: "0" },
        { name: "CW_PH", value: "7.6", err: "1" },
        { name: "chlorine", value: "2.1", err: "0" },
      ],
    },
  });
  const collisionTokens = new Map<string, string>();
  const collisionReadings = parseMqttReadings(
    collisionPayload,
    wtpAliases,
    (key) => key.toUpperCase(),
    undefined,
    collisionTokens,
  );
  assert.deepEqual({ ...collisionReadings }, { "WTP-CL": 2.1 });
  assert.equal(collisionTokens.has("WTP-PH"), false);
});

Deno.test("fingerprintProcessValues is stable across WTP r_data metadata changes and matches active WTP config tags", async () => {
  const wtpStation = alertConfig.stations.find((s) => s.id === "wtp");
  assert.ok(wtpStation);
  assert.equal(wtpStation.tags["WTP-KW"].mode, "intentionally_off");

  const activeTags = Object.entries(wtpStation.tags)
    .filter(([, tag]) => tag.mode !== "intentionally_off")
    .map(([id]) => id);

  async function fp(packet: string) {
    const tokens = new Map<string, string>();
    parseMqttReadings(packet, wtpAliases, (key) => key.toUpperCase(), undefined, tokens);
    return await fingerprintProcessValues(activeTags, tokens);
  }

  const first = await fp(EXACT_WTP_PAYLOAD);
  assert.match(first ?? "", /^[0-9a-f]{64}$/);

  const reorderedSameValues = JSON.stringify({
    params: {
      dir: "up",
      id: "99999999999999999999",
      r_data: [
        { name: "turbidity", value: "1.98197", err: "0" },
        { name: "chlorine", value: "2.14327", err: "0" },
        { name: "ph", value: "7.93647", err: "0" },
        { name: "pt_common", value: "3.41557", err: "0" },
        { name: "pump2_pt", value: "3.3857", err: "0" },
        { name: "pump1_pt1", value: "0", err: "0" },
        { name: "totalizer1", value: "16915.2", err: "0" },
        { name: "flow_rate1", value: "65.5938", err: "0" },
        { name: "LT_level_per1", value: "62", err: "0" },
      ],
    },
  });
  assert.equal(first, await fp(reorderedSameValues));

  const changedLexeme = EXACT_WTP_PAYLOAD.replace('"62"', '"62.0"');
  assert.notEqual(first, await fp(changedLexeme));

  const faultedActiveTag = EXACT_WTP_PAYLOAD.replace(
    '{"name":"ph","value":"7.93647","err":"0"}',
    '{"name":"ph","value":"7.93647","err":"1"}',
  );
  assert.equal(await fp(faultedActiveTag), undefined);
});

const oht1Aliases = new Map([
  ["LEVEL", "OHT1-LT"],
  ["LT", "OHT1-LT"],
  ["LT_LEVEL1", "OHT1-LT"],
  ["LT_LEVEL_PER1", "OHT1-LT"],
  ["PT_01", "OHT1-PT"],
  ["PT", "OHT1-PT"],
  ["PRESSURE", "OHT1-PT"],
  ["FLOW", "OHT1-Flow-IN"],
  ["FLOW_IN", "OHT1-Flow-IN"],
  ["FLOW RATE1", "OHT1-Flow-IN"],
  ["FLOW_RATE1", "OHT1-Flow-IN"],
  ["TOTALIZER", "OHT1-Totalizer"],
  ["FLOW_TOTALIZER", "OHT1-Totalizer"],
  ["TOTALIZER1", "OHT1-Totalizer"],
]);

const EXACT_OHT1_PAYLOAD =
  '{"params":{"dir":"up","id":"00601926072200007056","r_data":[{"name":"LT_level1","value":"100","err":"0"},{"name":"Pressure","value":"1","err":"0"},{"name":"totalizer1","value":"22153","err":"0"},{"name":"flow rate1","value":"0.0282545","err":"0"}]}}';

Deno.test("parses exact Orbit/BICHIYA/OHT01/0000000001 params.r_data payload into canonical OHT1 tags", () => {
  const aliasesWithParams = new Map(oht1Aliases);
  aliasesWithParams.set("PARAMS", "shouldNotMatch");
  const tokens = new Map<string, string>();
  const readings = parseMqttReadings(
    EXACT_OHT1_PAYLOAD,
    aliasesWithParams,
    (key) => key.trim().toUpperCase(),
    undefined,
    tokens,
  );
  assert.deepEqual(
    { ...readings },
    {
      "OHT1-LT": 100,
      "OHT1-PT": 1,
      "OHT1-Totalizer": 22153,
      "OHT1-Flow-IN": 0.0282545,
    },
  );
  assert.equal(Object.hasOwn(readings, "shouldNotMatch"), false);
  assert.equal(tokens.get("OHT1-LT"), '"100"');
  assert.equal(tokens.get("OHT1-PT"), '"1"');
  assert.equal(tokens.get("OHT1-Totalizer"), '"22153"');
  assert.equal(tokens.get("OHT1-Flow-IN"), '"0.0282545"');

  const defensiveReadings = parseMqttReadings(
    '{"params":{"r_data":[{"name":" LT_level_per1 ","value":"84.5","err":"0"},{"name":"FLOW_RATE1","value":"12.5","err":"0"}]}}',
    oht1Aliases,
    (key) => key.trim().toUpperCase(),
  );
  assert.deepEqual(
    { ...defensiveReadings },
    {
      "OHT1-LT": 84.5,
      "OHT1-Flow-IN": 12.5,
    },
  );
});

Deno.test("handles non-zero OHT1 r_data err flags as null faults without rawTokens", () => {
  const faultPayload = JSON.stringify({
    params: {
      dir: "up",
      id: "00601926072200007056",
      r_data: [
        { name: "LT_level1", value: "100", err: "0" },
        { name: "Pressure", value: "1", err: "2" },
        { name: "totalizer1", value: "22153", err: "" },
        { name: "flow rate1", value: "0", err: "1" },
      ],
    },
  });
  const tokens = new Map<string, string>();
  const readings = parseMqttReadings(
    faultPayload,
    oht1Aliases,
    (key) => key.trim().toUpperCase(),
    undefined,
    tokens,
  );
  assert.deepEqual(
    { ...readings },
    {
      "OHT1-LT": 100,
      "OHT1-PT": null,
      "OHT1-Totalizer": 22153,
      "OHT1-Flow-IN": null,
    },
  );
  assert.equal(tokens.has("OHT1-PT"), false);
  assert.equal(tokens.has("OHT1-Flow-IN"), false);
  assert.equal(tokens.get("OHT1-LT"), '"100"');
  assert.equal(tokens.get("OHT1-Totalizer"), '"22153"');
});

Deno.test("fingerprintProcessValues is stable across OHT1 r_data metadata changes and matches active OHT1 config tags", async () => {
  const oht1Station = alertConfig.stations.find((s) => s.id === "oht1");
  assert.ok(oht1Station);
  assert.equal(oht1Station.tags["OHT1-Flow-OUT"].mode, "intentionally_off");
  assert.equal(oht1Station.tags["OHT1-FCV"].mode, "intentionally_off");

  const activeTags = Object.entries(oht1Station.tags)
    .filter(([, tag]) => tag.mode !== "intentionally_off")
    .map(([id]) => id);

  async function fp(packet: string) {
    const tokens = new Map<string, string>();
    parseMqttReadings(
      packet,
      oht1Aliases,
      (key) => key.trim().toUpperCase(),
      undefined,
      tokens,
    );
    return await fingerprintProcessValues(activeTags, tokens);
  }

  const first = await fp(EXACT_OHT1_PAYLOAD);
  assert.match(first ?? "", /^[0-9a-f]{64}$/);

  const reorderedSameValues = JSON.stringify({
    params: {
      dir: "down",
      id: "99999999999999999999",
      r_data: [
        { name: "flow rate1", value: "0.0282545", err: "0" },
        { name: "totalizer1", value: "22153", err: "0" },
        { name: "Pressure", value: "1", err: "0" },
        { name: "LT_level1", value: "100", err: "0" },
      ],
    },
  });
  assert.equal(first, await fp(reorderedSameValues));

  const changedLexeme = EXACT_OHT1_PAYLOAD.replace('"100"', '"100.0"');
  assert.notEqual(first, await fp(changedLexeme));

  const faultedActiveTag = EXACT_OHT1_PAYLOAD.replace(
    '{"name":"flow rate1","value":"0.0282545","err":"0"}',
    '{"name":"flow rate1","value":"0.0282545","err":"1"}',
  );
  assert.equal(await fp(faultedActiveTag), undefined);
});

const oht2Aliases = new Map([
  ["LEVEL", "OHT2-LT"],
  ["LT", "OHT2-LT"],
  ["LT_LEVEL", "OHT2-LT"],
  ["LT_LEVEL1", "OHT2-LT"],
  ["LT_LEVEL_PER1", "OHT2-LT"],
  ["PT_01", "OHT2-PT"],
  ["PT", "OHT2-PT"],
  ["PRESSURE", "OHT2-PT"],
  ["FLOW", "OHT2-Flow-IN"],
  ["FLOW_IN", "OHT2-Flow-IN"],
  ["FLOW RATE", "OHT2-Flow-IN"],
  ["FLOW_RATE", "OHT2-Flow-IN"],
  ["FLOW RATE1", "OHT2-Flow-IN"],
  ["FLOW_RATE1", "OHT2-Flow-IN"],
  ["TOTALIZER", "OHT2-Totalizer"],
  ["FLOW_TOTALIZER", "OHT2-Totalizer"],
  ["TOTALIZER1", "OHT2-Totalizer"],
]);

const EXACT_OHT2_PAYLOAD =
  '{"params":{"dir":"up","id":"00601926072200002993","r_data":[{"name":"LT_Level","value":"0","err":"0"},{"name":"Pressure","value":"0","err":"0"},{"name":"Flow Rate","value":"0","err":"0"},{"name":"Totalizer","value":"48887","err":"0"}]}}';

Deno.test("parses exact Orbit/BICHIYA/OHT02/0000000001 params.r_data payload into canonical OHT2 tags", () => {
  const aliasesWithParams = new Map(oht2Aliases);
  aliasesWithParams.set("PARAMS", "shouldNotMatch");
  const tokens = new Map<string, string>();
  const readings = parseMqttReadings(
    EXACT_OHT2_PAYLOAD,
    aliasesWithParams,
    (key) => key.trim().toUpperCase(),
    undefined,
    tokens,
  );
  assert.deepEqual(
    { ...readings },
    {
      "OHT2-LT": 0,
      "OHT2-PT": 0,
      "OHT2-Flow-IN": 0,
      "OHT2-Totalizer": 48887,
    },
  );
  assert.equal(Object.hasOwn(readings, "shouldNotMatch"), false);
  assert.equal(tokens.get("OHT2-LT"), '"0"');
  assert.equal(tokens.get("OHT2-PT"), '"0"');
  assert.equal(tokens.get("OHT2-Flow-IN"), '"0"');
  assert.equal(tokens.get("OHT2-Totalizer"), '"48887"');

  const defensiveReadings = parseMqttReadings(
    '{"params":{"r_data":[{"name":" LT_level ","value":"42.5","err":"0"},{"name":"FLOW_RATE","value":"18.2","err":"0"}]}}',
    oht2Aliases,
    (key) => key.trim().toUpperCase(),
  );
  assert.deepEqual(
    { ...defensiveReadings },
    {
      "OHT2-LT": 42.5,
      "OHT2-Flow-IN": 18.2,
    },
  );
});

Deno.test("handles non-zero OHT2 r_data err flags as null faults without rawTokens", () => {
  const faultPayload = JSON.stringify({
    params: {
      dir: "up",
      id: "00601926072200002993",
      r_data: [
        { name: "LT_Level", value: "0", err: "0" },
        { name: "Pressure", value: "0", err: "2" },
        { name: "Flow Rate", value: "0", err: "1" },
        { name: "Totalizer", value: "48887", err: "" },
      ],
    },
  });
  const tokens = new Map<string, string>();
  const readings = parseMqttReadings(
    faultPayload,
    oht2Aliases,
    (key) => key.trim().toUpperCase(),
    undefined,
    tokens,
  );
  assert.deepEqual(
    { ...readings },
    {
      "OHT2-LT": 0,
      "OHT2-PT": null,
      "OHT2-Flow-IN": null,
      "OHT2-Totalizer": 48887,
    },
  );
  assert.equal(tokens.has("OHT2-PT"), false);
  assert.equal(tokens.has("OHT2-Flow-IN"), false);
  assert.equal(tokens.get("OHT2-LT"), '"0"');
  assert.equal(tokens.get("OHT2-Totalizer"), '"48887"');
});

Deno.test("fingerprintProcessValues is stable across OHT2 r_data metadata changes and matches active OHT2 config tags", async () => {
  const oht2Station = alertConfig.stations.find((s) => s.id === "oht2");
  assert.ok(oht2Station);
  assert.equal(oht2Station.tags["OHT2-Flow-OUT"].mode, "intentionally_off");
  assert.equal(oht2Station.tags["OHT2-FCV"].mode, "intentionally_off");

  const activeTags = Object.entries(oht2Station.tags)
    .filter(([, tag]) => tag.mode !== "intentionally_off")
    .map(([id]) => id);

  async function fp(packet: string) {
    const tokens = new Map<string, string>();
    parseMqttReadings(
      packet,
      oht2Aliases,
      (key) => key.trim().toUpperCase(),
      undefined,
      tokens,
    );
    return await fingerprintProcessValues(activeTags, tokens);
  }

  const first = await fp(EXACT_OHT2_PAYLOAD);
  assert.match(first ?? "", /^[0-9a-f]{64}$/);

  const reorderedSameValues = JSON.stringify({
    params: {
      dir: "down",
      id: "99999999999999999999",
      r_data: [
        { name: "Totalizer", value: "48887", err: "0" },
        { name: "Flow Rate", value: "0", err: "0" },
        { name: "Pressure", value: "0", err: "0" },
        { name: "LT_Level", value: "0", err: "0" },
      ],
    },
  });
  assert.equal(first, await fp(reorderedSameValues));

  const changedLexeme = EXACT_OHT2_PAYLOAD.replace(
    '{"name":"LT_Level","value":"0","err":"0"}',
    '{"name":"LT_Level","value":"0.0","err":"0"}',
  );
  assert.notEqual(first, await fp(changedLexeme));

  const faultedActiveTag = EXACT_OHT2_PAYLOAD.replace(
    '{"name":"Flow Rate","value":"0","err":"0"}',
    '{"name":"Flow Rate","value":"0","err":"1"}',
  );
  assert.equal(await fp(faultedActiveTag), undefined);
});

const oht3Aliases = new Map([
  ["LEVEL", "OHT3-LT"],
  ["LT", "OHT3-LT"],
  ["LT_LEVEL", "OHT3-LT"],
  ["LT_LEVEL1", "OHT3-LT"],
  ["LT_LEVEL_PER1", "OHT3-LT"],
  ["PT_01", "OHT3-PT"],
  ["PT", "OHT3-PT"],
  ["PRESSURE", "OHT3-PT"],
  ["FLOW", "OHT3-Flow-IN"],
  ["FLOW_IN", "OHT3-Flow-IN"],
  ["FLOW RATE", "OHT3-Flow-IN"],
  ["FLOW_RATE", "OHT3-Flow-IN"],
  ["FLOW RATE1", "OHT3-Flow-IN"],
  ["FLOW_RATE1", "OHT3-Flow-IN"],
  ["TOTALIZER", "OHT3-Totalizer"],
  ["FLOW_TOTALIZER", "OHT3-Totalizer"],
  ["TOTALIZER1", "OHT3-Totalizer"],
]);

const EXACT_OHT3_PAYLOAD =
  '{"params":{"dir":"up","id":"00601926072200003472","r_data":[{"name":"LT_Level","value":"81","err":"0"},{"name":"Pressure","value":"10","err":"0"},{"name":"Flow_Rate","value":"51.2235","err":"0"},{"name":"Totalizer1","value":"102338","err":"0"}]}}';

Deno.test("parses exact Orbit/BICHIYA/OHT03/0000000001 params.r_data payload into canonical OHT3 tags", () => {
  const aliasesWithParams = new Map(oht3Aliases);
  aliasesWithParams.set("PARAMS", "shouldNotMatch");
  const tokens = new Map<string, string>();
  const readings = parseMqttReadings(
    EXACT_OHT3_PAYLOAD,
    aliasesWithParams,
    (key) => key.trim().toUpperCase(),
    undefined,
    tokens,
  );
  assert.deepEqual(
    { ...readings },
    {
      "OHT3-LT": 81,
      "OHT3-PT": 10,
      "OHT3-Flow-IN": 51.2235,
      "OHT3-Totalizer": 102338,
    },
  );
  assert.equal(Object.hasOwn(readings, "shouldNotMatch"), false);
  assert.equal(tokens.get("OHT3-LT"), '"81"');
  assert.equal(tokens.get("OHT3-PT"), '"10"');
  assert.equal(tokens.get("OHT3-Flow-IN"), '"51.2235"');
  assert.equal(tokens.get("OHT3-Totalizer"), '"102338"');
});

Deno.test("handles non-zero OHT3 r_data err flags as null faults without rawTokens", () => {
  const faultPayload = JSON.stringify({
    params: {
      dir: "up",
      id: "00601926072200003472",
      r_data: [
        { name: "LT_Level", value: "81", err: "0" },
        { name: "Pressure", value: "10", err: "2" },
        { name: "Flow_Rate", value: "51.2235", err: "1" },
        { name: "Totalizer1", value: "102338", err: "" },
      ],
    },
  });
  const tokens = new Map<string, string>();
  const readings = parseMqttReadings(
    faultPayload,
    oht3Aliases,
    (key) => key.trim().toUpperCase(),
    undefined,
    tokens,
  );
  assert.deepEqual(
    { ...readings },
    {
      "OHT3-LT": 81,
      "OHT3-PT": null,
      "OHT3-Flow-IN": null,
      "OHT3-Totalizer": 102338,
    },
  );
  assert.equal(tokens.has("OHT3-PT"), false);
  assert.equal(tokens.has("OHT3-Flow-IN"), false);
  assert.equal(tokens.get("OHT3-LT"), '"81"');
  assert.equal(tokens.get("OHT3-Totalizer"), '"102338"');
});

Deno.test("fingerprintProcessValues is stable across OHT3 r_data metadata changes and matches active OHT3 config tags", async () => {
  const oht3Station = alertConfig.stations.find((s) => s.id === "oht3");
  assert.ok(oht3Station);
  assert.equal(oht3Station.tags["OHT3-Flow-OUT"].mode, "intentionally_off");
  assert.equal(oht3Station.tags["OHT3-FCV"].mode, "intentionally_off");

  const activeTags = Object.entries(oht3Station.tags)
    .filter(([, tag]) => tag.mode !== "intentionally_off")
    .map(([id]) => id);

  async function fp(packet: string) {
    const tokens = new Map<string, string>();
    parseMqttReadings(
      packet,
      oht3Aliases,
      (key) => key.trim().toUpperCase(),
      undefined,
      tokens,
    );
    return await fingerprintProcessValues(activeTags, tokens);
  }

  const first = await fp(EXACT_OHT3_PAYLOAD);
  assert.match(first ?? "", /^[0-9a-f]{64}$/);

  const reorderedSameValues = JSON.stringify({
    params: {
      dir: "down",
      id: "99999999999999999999",
      r_data: [
        { name: "Totalizer1", value: "102338", err: "0" },
        { name: "Flow_Rate", value: "51.2235", err: "0" },
        { name: "Pressure", value: "10", err: "0" },
        { name: "LT_Level", value: "81", err: "0" },
      ],
    },
  });
  assert.equal(first, await fp(reorderedSameValues));

  const changedLexeme = EXACT_OHT3_PAYLOAD.replace('"81"', '"81.0"');
  assert.notEqual(first, await fp(changedLexeme));

  const faultedActiveTag = EXACT_OHT3_PAYLOAD.replace(
    '{"name":"Flow_Rate","value":"51.2235","err":"0"}',
    '{"name":"Flow_Rate","value":"51.2235","err":"1"}',
  );
  assert.equal(await fp(faultedActiveTag), undefined);
});

Deno.test("recordObservation treats OHT3-Flow-IN 51.2235 and OHT3-PT 10 as valid with zero faults under 200 m3/hr ceiling", () => {
  for (const [stationId, tagId] of [
    ["oht1", "OHT1-Flow-IN"],
    ["oht2", "OHT2-Flow-IN"],
    ["oht3", "OHT3-Flow-IN"],
  ] as const) {
    const station = alertConfig.stations.find((s) => s.id === stationId);
    assert.ok(station);
    assert.equal(station.tags[tagId].maxValid, 200);
  }

  const oht3Station = alertConfig.stations.find((s) => s.id === "oht3")!;
  const readings = parseMqttReadings(
    EXACT_OHT3_PAYLOAD,
    oht3Aliases,
    (key) => key.trim().toUpperCase(),
  );
  const evidence = recordObservation(
    oht3Station,
    alertConfig.settings,
    emptyStationEvidence(),
    {
      stationId: "oht3",
      receivedAt: MINUTE,
      retained: false,
      readings,
    },
  );
  assert.deepEqual(evidence.faults, {});
  assert.deepEqual(evidence.readings, {
    "OHT3-LT": 81,
    "OHT3-PT": 10,
    "OHT3-Flow-IN": 51.2235,
    "OHT3-Totalizer": 102338,
  });

  const overCeiling = recordObservation(
    oht3Station,
    alertConfig.settings,
    evidence,
    {
      stationId: "oht3",
      receivedAt: 2 * MINUTE,
      retained: false,
      readings: { ...readings, "OHT3-Flow-IN": 200.1 },
    },
  );
  assert.equal(
    overCeiling.faults["OHT3-Flow-IN"]?.reason,
    "above valid maximum (200)",
  );
});

const intakeAliases = new Map([
  ["LEVEL", "INT-LT"],
  ["LEVEL2", "INT-LT"],
  ["PT_01", "INT-PT1"],
  ["PT_02", "INT-PT2"],
  ["PT_03", "INT-CombinedPT"],
  ["PT_COM", "INT-CombinedPT"],
  ["RATE_RATE", "INT-Flow"],
  ["RATE_RATE1", "INT-Flow"],
  ["FLOW", "INT-Flow"],
  ["FLOW_IN", "INT-Flow"],
  ["TOTALIZER", "INT-Totalizer"],
  ["TOTALIZER1", "INT-Totalizer"],
  ["FLOW_TOTALIZER", "INT-Totalizer"],
  ["KW", "INT-KW"],
]);

const EXACT_INTAKE_PAYLOAD =
  '{"params":{"dir":"up","id":"00601926072200003818","r_data":[{"name":"Level","value":"75","err":"0"},{"name":"PT_01","value":"0","err":"0"},{"name":"PT_02","value":"10","err":"0"},{"name":"PT_03","value":"0","err":"0"},{"name":"Rate_Rate1","value":"68.1977","err":"0"},{"name":"Totalizer","value":"392","err":"0"}]}}';

Deno.test("parses exact Orbit/BICHIYA/INTAKE/0000000001 params.r_data payload and legacy Intake keys into canonical tags", () => {
  const aliasesWithParams = new Map(intakeAliases);
  aliasesWithParams.set("PARAMS", "shouldNotMatch");
  const tokens = new Map<string, string>();
  const readings = parseMqttReadings(
    EXACT_INTAKE_PAYLOAD,
    aliasesWithParams,
    (key) => key.trim().toUpperCase(),
    undefined,
    tokens,
  );
  assert.deepEqual(
    { ...readings },
    {
      "INT-LT": 75,
      "INT-PT1": 0,
      "INT-PT2": 10,
      "INT-CombinedPT": 0,
      "INT-Flow": 68.1977,
      "INT-Totalizer": 392,
    },
  );
  assert.equal(Object.hasOwn(readings, "shouldNotMatch"), false);
  assert.equal(tokens.get("INT-LT"), '"75"');
  assert.equal(tokens.get("INT-PT1"), '"0"');
  assert.equal(tokens.get("INT-PT2"), '"10"');
  assert.equal(tokens.get("INT-CombinedPT"), '"0"');
  assert.equal(tokens.get("INT-Flow"), '"68.1977"');
  assert.equal(tokens.get("INT-Totalizer"), '"392"');

  // Legacy Intake keys and whitespace/case variations resolve identically.
  const legacyReadings = parseMqttReadings(
    '{" Level ": "64.5", "pt_01": 1.8, "pt_02": 0, "pt_com": 1.85, "flow_in": "52.4", "flow_totalizer": "1024", "kw": "14.2"}',
    intakeAliases,
    (key) => key.trim().toUpperCase(),
  );
  assert.deepEqual(
    { ...legacyReadings },
    {
      "INT-LT": 64.5,
      "INT-PT1": 1.8,
      "INT-PT2": 0,
      "INT-CombinedPT": 1.85,
      "INT-Flow": 52.4,
      "INT-Totalizer": 1024,
      "INT-KW": 14.2,
    },
  );

  const rDataLegacy = parseMqttReadings(
    '{"params":{"r_data":[{"name":"LEVEL","value":"80","err":"0"},{"name":"PT_COM","value":"2.5","err":"0"},{"name":"FLOW","value":"70","err":"0"},{"name":"totalizer1","value":"500","err":"0"}]}}',
    intakeAliases,
    (key) => key.trim().toUpperCase(),
  );
  assert.deepEqual(
    { ...rDataLegacy },
    {
      "INT-LT": 80,
      "INT-CombinedPT": 2.5,
      "INT-Flow": 70,
      "INT-Totalizer": 500,
    },
  );
});

Deno.test("handles non-zero Intake r_data err flags as null faults without rawTokens and guards duplicate collisions", () => {
  const faultPayload = JSON.stringify({
    params: {
      dir: "up",
      id: "00601926072200003818",
      r_data: [
        { name: "Level", value: "75", err: "0" },
        { name: "PT_01", value: "0", err: "1" },
        { name: "PT_02", value: "10", err: "" },
        { name: "Rate_Rate1", value: "68.1977", err: 2 },
        { name: "Totalizer", value: "392", err: "0" },
      ],
    },
  });
  const tokens = new Map<string, string>();
  const readings = parseMqttReadings(
    faultPayload,
    intakeAliases,
    (key) => key.trim().toUpperCase(),
    undefined,
    tokens,
  );
  assert.deepEqual(
    { ...readings },
    {
      "INT-LT": 75,
      "INT-PT1": null,
      "INT-PT2": 10,
      "INT-Flow": null,
      "INT-Totalizer": 392,
    },
  );
  assert.equal(tokens.has("INT-PT1"), false);
  assert.equal(tokens.has("INT-Flow"), false);
  assert.equal(tokens.get("INT-LT"), '"75"');
  assert.equal(tokens.get("INT-PT2"), '"10"');
  assert.equal(tokens.get("INT-Totalizer"), '"392"');

  // Duplicate canonical tag collision across r_data aliases drops the tag and token.
  const collisionPayload = JSON.stringify({
    params: {
      r_data: [
        { name: "Rate_Rate1", value: "68.1977", err: "0" },
        { name: "FLOW_IN", value: "68.0", err: "0" },
        { name: "Level", value: "75", err: "0" },
      ],
    },
  });
  const collisionTokens = new Map<string, string>();
  const collisionReadings = parseMqttReadings(
    collisionPayload,
    intakeAliases,
    (key) => key.trim().toUpperCase(),
    undefined,
    collisionTokens,
  );
  assert.deepEqual({ ...collisionReadings }, { "INT-LT": 75 });
  assert.equal(collisionTokens.has("INT-Flow"), false);
});

Deno.test("fingerprintProcessValues is stable across Intake r_data metadata changes and matches active Intake config tags", async () => {
  const intakeStation = alertConfig.stations.find((s) => s.id === "intake");
  assert.ok(intakeStation);
  assert.equal(intakeStation.tags["INT-KW"].mode, "intentionally_off");

  const activeTags = Object.entries(intakeStation.tags)
    .filter(([, tag]) => tag.mode !== "intentionally_off")
    .map(([id]) => id);

  async function fp(packet: string) {
    const tokens = new Map<string, string>();
    parseMqttReadings(
      packet,
      intakeAliases,
      (key) => key.trim().toUpperCase(),
      undefined,
      tokens,
    );
    return await fingerprintProcessValues(activeTags, tokens);
  }

  const first = await fp(EXACT_INTAKE_PAYLOAD);
  assert.match(first ?? "", /^[0-9a-f]{64}$/);

  const reorderedSameValues = JSON.stringify({
    params: {
      dir: "down",
      id: "99999999999999999999",
      r_data: [
        { name: "Totalizer", value: "392", err: "0" },
        { name: "Rate_Rate1", value: "68.1977", err: "0" },
        { name: "PT_03", value: "0", err: "0" },
        { name: "PT_02", value: "10", err: "0" },
        { name: "PT_01", value: "0", err: "0" },
        { name: "Level", value: "75", err: "0" },
      ],
    },
  });
  assert.equal(first, await fp(reorderedSameValues));

  const changedLexeme = EXACT_INTAKE_PAYLOAD.replace('"75"', '"75.0"');
  assert.notEqual(first, await fp(changedLexeme));

  const faultedActiveTag = EXACT_INTAKE_PAYLOAD.replace(
    '{"name":"Rate_Rate1","value":"68.1977","err":"0"}',
    '{"name":"Rate_Rate1","value":"68.1977","err":"1"}',
  );
  assert.equal(await fp(faultedActiveTag), undefined);
});

Deno.test("recordObservation treats Intake Level 75%, PT_02 10, Rate_Rate1 68.1977, Totalizer 392 as valid with zero faults", () => {
  const intakeStation = alertConfig.stations.find((s) => s.id === "intake");
  assert.ok(intakeStation);
  assert.equal(intakeStation.tags["INT-LT"].label, "Intake Level (%)");
  assert.equal(intakeStation.tags["INT-LT"].minValid, 0);
  assert.equal(intakeStation.tags["INT-LT"].maxValid, 100);
  assert.deepEqual(intakeStation.pumps["INT-Pump1"], {
    label: "VT Pump 1",
    mode: "intermittent_or_standby",
    type: "pt_driven",
    pressureTag: "INT-PT1",
    runningAbove: 1.5,
  });
  assert.deepEqual(intakeStation.pumps["INT-Pump2"], {
    label: "VT Pump 2",
    mode: "intermittent_or_standby",
    type: "pt_driven",
    pressureTag: "INT-PT2",
    runningAbove: 1.5,
  });

  const readings = parseMqttReadings(
    EXACT_INTAKE_PAYLOAD,
    intakeAliases,
    (key) => key.trim().toUpperCase(),
  );
  const evidence = recordObservation(
    intakeStation,
    alertConfig.settings,
    emptyStationEvidence(),
    {
      stationId: "intake",
      receivedAt: MINUTE,
      retained: false,
      readings,
    },
  );
  assert.deepEqual(evidence.faults, {});
  assert.deepEqual(evidence.readings, {
    "INT-LT": 75,
    "INT-PT1": 0,
    "INT-PT2": 10,
    "INT-CombinedPT": 0,
    "INT-Flow": 68.1977,
    "INT-Totalizer": 392,
  });

  const overCeiling = recordObservation(
    intakeStation,
    alertConfig.settings,
    evidence,
    {
      stationId: "intake",
      receivedAt: 2 * MINUTE,
      retained: false,
      readings: { ...readings, "INT-LT": 100.1 },
    },
  );
  assert.equal(
    overCeiling.faults["INT-LT"]?.reason,
    "above valid maximum (100)",
  );

  const belowFloor = recordObservation(
    intakeStation,
    alertConfig.settings,
    evidence,
    {
      stationId: "intake",
      receivedAt: 3 * MINUTE,
      retained: false,
      readings: { ...readings, "INT-LT": -0.1 },
    },
  );
  assert.equal(
    belowFloor.faults["INT-LT"]?.reason,
    "below valid minimum (0)",
  );
});

const LIVE_INTAKE_LEVEL2_PAYLOAD =
  '{"params":{"dir":"up","id":"00601926072200003818","r_data":[{"name":"Level1","err":"2"},{"name":"PT_01","value":"3","err":"0"},{"name":"PT_02","value":"0","err":"0"},{"name":"PT_03","value":"4","err":"0"},{"name":"Rate_Rate","value":"68.8763","err":"0"},{"name":"Totalizer","value":"9967","err":"0"},{"name":"Level2","value":"87","err":"0"},{"name":"Level3","value":"5701632","err":"0"}]}}';

Deno.test("parses live Orbit/BICHIYA/INTAKE/0000000001 Level2/Rate_Rate payload, ignores Level1 err:2 and Level3, derives Intake pumps, and validates recordObservation", async () => {
  const intakeStation = alertConfig.stations.find((s) => s.id === "intake");
  assert.ok(intakeStation);

  const tokens = new Map<string, string>();
  const readings = parseMqttReadings(
    LIVE_INTAKE_LEVEL2_PAYLOAD,
    intakeAliases,
    (key) => key.trim().toUpperCase(),
    undefined,
    tokens,
  );
  assert.deepEqual(
    { ...readings },
    {
      "INT-LT": 87,
      "INT-PT1": 3,
      "INT-PT2": 0,
      "INT-CombinedPT": 4,
      "INT-Flow": 68.8763,
      "INT-Totalizer": 9967,
    },
  );
  assert.equal(tokens.get("INT-LT"), '"87"');
  assert.equal(tokens.get("INT-PT1"), '"3"');
  assert.equal(tokens.get("INT-PT2"), '"0"');
  assert.equal(tokens.get("INT-CombinedPT"), '"4"');
  assert.equal(tokens.get("INT-Flow"), '"68.8763"');
  assert.equal(tokens.get("INT-Totalizer"), '"9967"');

  const pump1 = intakeStation.pumps["INT-Pump1"];
  const pump2 = intakeStation.pumps["INT-Pump2"];
  assert.equal(pump1.type, "pt_driven");
  assert.equal(pump2.type, "pt_driven");
  if (pump1.type === "pt_driven" && pump2.type === "pt_driven") {
    const pt1 = readings[pump1.pressureTag];
    const pt2 = readings[pump2.pressureTag];
    assert.equal(typeof pt1 === "number" && pt1 > pump1.runningAbove ? 1 : 0, 1);
    assert.equal(typeof pt2 === "number" && pt2 > pump2.runningAbove ? 1 : 0, 0);
  }

  const activeTags = Object.entries(intakeStation.tags)
    .filter(([, tag]) => tag.mode !== "intentionally_off")
    .map(([id]) => id);
  const payloadFingerprint = await fingerprintProcessValues(activeTags, tokens);
  assert.match(payloadFingerprint ?? "", /^[0-9a-f]{64}$/);

  const evidence = recordObservation(
    intakeStation,
    alertConfig.settings,
    emptyStationEvidence(),
    {
      stationId: "intake",
      receivedAt: MINUTE,
      retained: false,
      readings,
      payloadFingerprint,
    },
  );
  assert.deepEqual(evidence.faults, {});
  assert.deepEqual(evidence.readings, {
    "INT-LT": 87,
    "INT-PT1": 3,
    "INT-PT2": 0,
    "INT-CombinedPT": 4,
    "INT-Flow": 68.8763,
    "INT-Totalizer": 9967,
  });
  assert.equal(evidence.lastLiveAt, MINUTE);
});

Deno.test("handles err: '1' faults on Level2/Rate_Rate, ignores stale Level1/Level3, and guards duplicate alias collisions", async () => {
  const intakeStation = alertConfig.stations.find((s) => s.id === "intake");
  assert.ok(intakeStation);
  const activeTags = Object.entries(intakeStation.tags)
    .filter(([, tag]) => tag.mode !== "intentionally_off")
    .map(([id]) => id);

  const faultPayload = JSON.stringify({
    params: {
      dir: "up",
      id: "00601926072200003818",
      r_data: [
        { name: "Level1", value: "99", err: "0" },
        { name: "Level2", value: "87", err: "1" },
        { name: "Level3", value: "5701632", err: "0" },
        { name: "PT_01", value: "3", err: "0" },
        { name: "PT_02", value: "0", err: "0" },
        { name: "PT_03", value: "4", err: "0" },
        { name: "Rate_Rate", value: "68.8763", err: "1" },
        { name: "Totalizer", value: "9967", err: "0" },
      ],
    },
  });
  const tokens = new Map<string, string>();
  const readings = parseMqttReadings(
    faultPayload,
    intakeAliases,
    (key) => key.trim().toUpperCase(),
    undefined,
    tokens,
  );
  assert.deepEqual(
    { ...readings },
    {
      "INT-LT": null,
      "INT-PT1": 3,
      "INT-PT2": 0,
      "INT-CombinedPT": 4,
      "INT-Flow": null,
      "INT-Totalizer": 9967,
    },
  );
  assert.equal(tokens.has("INT-LT"), false);
  assert.equal(tokens.has("INT-Flow"), false);
  assert.equal(tokens.get("INT-PT1"), '"3"');
  assert.equal(tokens.get("INT-PT2"), '"0"');
  assert.equal(tokens.get("INT-CombinedPT"), '"4"');
  assert.equal(tokens.get("INT-Totalizer"), '"9967"');
  assert.equal(await fingerprintProcessValues(activeTags, tokens), undefined);

  const evidence = recordObservation(
    intakeStation,
    alertConfig.settings,
    emptyStationEvidence(),
    {
      stationId: "intake",
      receivedAt: MINUTE,
      retained: false,
      readings,
    },
  );
  assert.equal(evidence.faults["INT-LT"]?.reason, "invalid reading");
  assert.equal(evidence.faults["INT-Flow"]?.reason, "invalid reading");
  assert.equal(evidence.faults["INT-PT1"], undefined);
  assert.equal(evidence.faults["INT-PT2"], undefined);

  const collisionPayload = JSON.stringify({
    params: {
      r_data: [
        { name: "Level2", value: "87", err: "0" },
        { name: "Level", value: "75", err: "0" },
        { name: "Rate_Rate", value: "68.8763", err: "0" },
        { name: "Rate_Rate1", value: "70.1203", err: "0" },
        { name: "Totalizer", value: "9967", err: "0" },
      ],
    },
  });
  const collisionTokens = new Map<string, string>();
  const collisionReadings = parseMqttReadings(
    collisionPayload,
    intakeAliases,
    (key) => key.trim().toUpperCase(),
    undefined,
    collisionTokens,
  );
  assert.deepEqual({ ...collisionReadings }, { "INT-Totalizer": 9967 });
  assert.equal(collisionTokens.has("INT-LT"), false);
  assert.equal(collisionTokens.has("INT-Flow"), false);
});
