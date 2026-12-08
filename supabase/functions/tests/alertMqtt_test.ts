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
