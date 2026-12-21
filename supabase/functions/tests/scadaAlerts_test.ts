import assert from "node:assert/strict";
import {
  type AlertConfig,
  alertConfig,
  HOUR,
  MINUTE,
  type StationConfig,
} from "../_shared/alertConfig.ts";
import {
  emptyStationEvidence,
  isConfirmed,
  recordObservation,
  type StationEvidence,
} from "../_shared/alertEvidence.ts";
import {
  acknowledgeAlerts,
  createSiteState,
  parseRetryAfter,
  planAlerts,
} from "../_shared/alertEngine.ts";
import { parseMqttReadings } from "../_shared/alertMqtt.ts";
import { postSlack } from "../_shared/alertDelivery.ts";

const start = Date.parse("2026-01-15T00:00:00Z");
const { settings, stations } = alertConfig;
const intake = stations.find(({ id }) => id === "intake")!;
const isolated = stations.find(({ id }) => id === "oht3")!;
const pt = "INT-PT1";

function observe(
  station: StationConfig,
  previous: StationEvidence,
  at: number,
  readings: Record<string, number | null>,
  retained = false,
  payloadFingerprint?: string,
) {
  return recordObservation(station, settings, previous, {
    stationId: station.id,
    receivedAt: at,
    retained,
    readings,
    payloadFingerprint,
  });
}

function fill(
  station: StationConfig,
  previous: StationEvidence,
  at: number,
  readings: Record<string, number | null>,
  offsets = [0, 1, 2],
) {
  return offsets.reduce(
    (evidence, offset) =>
      observe(station, evidence, at + offset * MINUTE, readings),
    previous,
  );
}

function evidenceWithOthersOnline(
  target: StationConfig,
  evidence: StationEvidence,
  now: number,
) {
  return Object.fromEntries(stations.map((station) => [
    station.id,
    station.id === target.id
      ? evidence
      : observe(station, emptyStationEvidence(), now, {
        [
          Object.keys(station.tags).find((key) =>
            station.tags[key].mode !== "intentionally_off"
          )!
        ]: 1,
      }),
  ]));
}

function healthyCollector(
  site: ReturnType<typeof createSiteState>,
  now: number,
) {
  return {
    ...site,
    collector: {
      lastAttemptAt: now,
      lastSuccessAt: now,
      lastResult: "ok" as const,
    },
  };
}

function sweep(
  target: StationConfig,
  evidence: StationEvidence,
  now: number,
  site = createSiteState(start),
  config: AlertConfig = alertConfig,
) {
  return planAlerts(
    config,
    evidenceWithOthersOnline(target, evidence, now),
    healthyCollector(site, now),
    now,
  );
}

Deno.test("configured stations and commissioned pump logic match the SCADA inventory", () => {
  assert.deepEqual(stations.map(({ id }) => id), [
    "intake",
    "wtp",
    "oht1",
    "oht2",
    "oht3",
  ]);
  const installed = stations.flatMap((station) => Object.values(station.pumps))
    .filter((pump) => pump.mode !== "intentionally_off");
  assert.equal(installed.length, 4);
  assert.ok(
    installed.every((pump) =>
      pump.type === "pt_driven" && pump.runningAbove === 1.5
    ),
  );
  assert.equal(intake.tags["INT-Flow"].dependsOnTag?.enabled, false);
});

Deno.test("cold start uses last known historian timestamp and values without treating them as live", () => {
  const observed = start - 8 * HOUR;
  const seeded = emptyStationEvidence({
    lastActiveAt: observed,
    readings: { [pt]: 2.2 },
  });
  assert.equal(seeded.lastLiveAt, null);
  assert.equal(seeded.lastActiveAt, observed);
  assert.equal(seeded.readings[pt], 2.2);
  assert.equal(sweep(intake, seeded, start + 14 * MINUTE).events.length, 0);
  const critical = sweep(intake, seeded, start + 15 * MINUTE);
  assert.ok(critical.events.some((event) => event.kind === "offline-critical"));
  assert.match(critical.text ?? "", /15-Jan-2026|14-Jan-2026/i);
  assert.doesNotMatch(critical.text ?? "", /last active[^\n]*unavailable/i);
});

Deno.test("offline startup without history stays quiet until the warning threshold", () => {
  const empty = emptyStationEvidence();
  for (const age of [0, 14, 15, 29, 34]) {
    assert.equal(sweep(isolated, empty, start + age * MINUTE).events.length, 0);
  }
  const warned = sweep(isolated, empty, start + 35 * MINUTE);
  assert.equal(
    warned.events.filter((event) => event.kind === "offline-warning").length,
    1,
  );
  assert.match(warned.text ?? "", /\[Bhua Bicchiya \| OHT-3.*Block Colony.*\]/);
  assert.match(warned.text ?? "", /isolated station issue/i);
  assert.match(warned.text ?? "", /unavailable/i);
});

Deno.test("six-hour escalation and 24-hour reminders depend on Slack acknowledgment", () => {
  const evidence = observe(intake, emptyStationEvidence(), start, { [pt]: 1 });
  const site = createSiteState(start);
  const warningAt = start + 35 * MINUTE;
  const warned = sweep(intake, evidence, warningAt, site);
  const warnedSite = acknowledgeAlerts(site, warned.events, warningAt);
  assert.equal(
    sweep(intake, evidence, warningAt + MINUTE, warnedSite).events.length,
    0,
  );
  const criticalAt = start + 6 * HOUR;
  assert.equal(
    sweep(intake, evidence, criticalAt - MINUTE, warnedSite).events.length,
    0,
  );
  const critical = sweep(intake, evidence, criticalAt, warnedSite);
  assert.ok(critical.events.some((event) => event.kind === "offline-critical"));
  const criticalSite = acknowledgeAlerts(
    warnedSite,
    critical.events,
    criticalAt,
  );
  assert.equal(
    sweep(intake, evidence, criticalAt + 24 * HOUR - MINUTE, criticalSite)
      .events.length,
    0,
  );
  assert.ok(
    sweep(intake, evidence, criticalAt + 24 * HOUR, criticalSite).events.some((
      event,
    ) => event.kind === "offline-reminder"),
  );
});

Deno.test("all stations down produce one site-wide alert without attributing individual SIM failures", () => {
  const now = start + 35 * MINUTE;
  const site = healthyCollector(createSiteState(start), now);
  const result = planAlerts(alertConfig, {}, site, now);
  assert.equal(result.events.length, 1);
  assert.match(result.text ?? "", /site-wide|all stations/i);
  assert.match(result.text ?? "", /broker|collector/i);
  assert.doesNotMatch(result.text ?? "", /isolated station issue/i);
});

Deno.test("collector failure suppresses station SIM escalation even with recent station data", () => {
  const now = start + 35 * MINUTE;
  const site = {
    ...createSiteState(start),
    collector: {
      lastAttemptAt: now,
      lastSuccessAt: start,
      lastResult: "error" as const,
    },
  };
  const result = planAlerts(
    alertConfig,
    evidenceWithOthersOnline(isolated, emptyStationEvidence(), now),
    site,
    now,
  );
  assert.ok(result.events.some((event) => event.kind === "collector-offline"));
  assert.doesNotMatch(
    result.text ?? "",
    /check sim recharge|likely sim recharge/i,
  );
});

Deno.test("retained, out-of-order, blank and unmapped observations cannot renew liveness", () => {
  const live = observe(intake, emptyStationEvidence(), start, { [pt]: 2 });
  assert.strictEqual(
    observe(intake, live, start + 2 * MINUTE, { [pt]: 0 }, true),
    live,
  );
  assert.strictEqual(observe(intake, live, start - MINUTE, { [pt]: 0 }), live);
  assert.strictEqual(
    observe(intake, live, start + 2 * MINUTE, { "": 0, unknown: 99 }),
    live,
  );
  assert.equal(live.lastLiveAt, start);
  assert.equal(live.readings[pt], 2);
});

Deno.test("recovery needs a delivered outage and sustained fresh observations", () => {
  const site = createSiteState(start);
  const old = observe(intake, emptyStationEvidence(), start, { [pt]: 2 });
  const warningAt = start + 35 * MINUTE;
  const warning = sweep(intake, old, warningAt, site);
  const delivered = acknowledgeAlerts(site, warning.events, warningAt);
  const resumed = start + 40 * MINUTE;
  const first = observe(intake, old, resumed, { [pt]: 2 });
  assert.equal(sweep(intake, first, resumed, delivered).events.length, 0);
  assert.equal(
    sweep(intake, first, resumed + 10 * MINUTE, delivered).events.length,
    0,
  );
  const later = fill(intake, first, resumed, { [pt]: 2 }, [5, 10]);
  assert.equal(
    sweep(intake, later, resumed + 10 * MINUTE, site).events.length,
    0,
  );
  const recovery = sweep(intake, later, resumed + 10 * MINUTE, delivered);
  assert.equal(
    recovery.events.filter((event) => event.kind === "recovery").length,
    1,
  );
  assert.match(recovery.text ?? "", /40m|40 min/i);
  assert.match(recovery.text ?? "", /no confirmed field faults across 1\/6/i);
});

Deno.test("repeated offline/online transitions within two hours yield one flapping alert", () => {
  const evidence = fill(intake, emptyStationEvidence(), start, { [pt]: 2 }, [
    0,
    31,
    62,
    67,
    72,
  ]);
  const now = start + 72 * MINUTE;
  const site = createSiteState(start);
  const alerted = sweep(intake, evidence, now, site);
  assert.equal(
    alerted.events.filter((event) => event.kind === "flapping").length,
    1,
  );
  assert.match(alerted.text ?? "", /unstable power|weak 4G signal/i);
  assert.equal(
    sweep(
      intake,
      evidence,
      now + MINUTE,
      acknowledgeAlerts(site, alerted.events, now),
    ).events.length,
    0,
  );
});

Deno.test("pressure at -0.05 bar is standby drift; persistent negative, high, and invalid values fault", () => {
  const stable = fill(intake, emptyStationEvidence(), start, { [pt]: -0.05 });
  assert.equal(stable.faults[pt], undefined);
  for (
    const value of [-0.051, intake.tags[pt].maxValid + 1, null, NaN, Infinity]
  ) {
    const fault = fill(intake, emptyStationEvidence(), start, { [pt]: value });
    assert.equal(isConfirmed(fault.faults[pt], settings), true);
  }
  const fault = fill(intake, emptyStationEvidence(), start, { [pt]: -0.051 });
  assert.ok(
    sweep(intake, fault, start + 35 * MINUTE, createSiteState(start - HOUR))
      .events.every((event) => event.kind !== "sensor-fault"),
  );
  const live = fill(intake, emptyStationEvidence(), start + 30 * MINUTE, {
    [pt]: -0.051,
  });
  const result = sweep(intake, live, start + 32 * MINUTE);
  assert.ok(result.events.some((event) => event.kind === "sensor-fault"));
  assert.match(result.text ?? "", /FIELD \/ SENSOR FAULT/);
});

Deno.test("a good reading resets debounce and an observation gap resets stale fault evidence", () => {
  const initial = observe(intake, emptyStationEvidence(), start, { [pt]: 100 });
  assert.equal(isConfirmed(initial.faults[pt], settings), false);
  const healthy = observe(intake, initial, start + MINUTE, { [pt]: 0 });
  const next = observe(intake, healthy, start + 2 * MINUTE, { [pt]: 100 });
  assert.equal(next.faults[pt].count, 1);
  const elapsed = observe(intake, next, start + 5 * MINUTE, { [pt]: 100 });
  assert.equal(isConfirmed(elapsed.faults[pt], settings), true);
  const stale = observe(intake, elapsed, start + 30 * MINUTE, { [pt]: 100 });
  assert.equal(stale.faults[pt].count, 1);
});

Deno.test("physical feedback supports OFF standby and both trip modes", () => {
  const station = structuredClone(intake);
  station.pumps.feedback = {
    type: "physical_feedback",
    label: "Commissioning fixture",
    mode: "intermittent_or_standby",
    runTag: "RUN_FB",
    tripTag: "TRIP_FB",
  };
  assert.equal(
    fill(station, emptyStationEvidence(), start, { RUN_FB: 0, TRIP_FB: 0 })
      .faults.feedback,
    undefined,
  );
  assert.match(
    fill(station, emptyStationEvidence(), start, { RUN_FB: 0, TRIP_FB: 1 })
      .faults.feedback.reason,
    /^TRIP_FB/,
  );
  const inconsistent = fill(station, emptyStationEvidence(), start, {
    RUN_FB: 1,
    TRIP_FB: 1,
  });
  assert.match(inconsistent.faults.feedback.reason, /RUN_FB.*TRIP_FB/);
  assert.equal(isConfirmed(inconsistent.faults.feedback, settings), true);
});

Deno.test("wire-break flags, intentionally-off tags, maintenance, and flow dependency are configurable", () => {
  const station = structuredClone(intake);
  station.tags[pt].wireBreakTag = "WIRE_BREAK";
  assert.match(
    fill(station, emptyStationEvidence(), start, { [pt]: 0, WIRE_BREAK: 1 })
      .faults[pt].reason,
    /wire-break/,
  );
  assert.equal(
    fill(station, emptyStationEvidence(), start, { "INT-KW": null })
      .faults["INT-KW"],
    undefined,
  );
  station.tags[pt].mutedUntil = "2026-01-15T06:00:00+05:30";
  assert.equal(
    fill(station, emptyStationEvidence(), start, { [pt]: -1 }).faults[pt],
    undefined,
  );
  const process = { "INT-Flow": 0, "INT-CombinedPT": 2 };
  assert.equal(
    fill(station, emptyStationEvidence(), start, process).faults["INT-Flow"],
    undefined,
  );
  station.tags["INT-Flow"].dependsOnTag!.enabled = true;
  assert.equal(
    isConfirmed(
      fill(station, emptyStationEvidence(), start, process).faults["INT-Flow"],
      settings,
    ),
    true,
  );
});

Deno.test("per-tag impossible jump and flatline require explicit commissioning thresholds", () => {
  const station = structuredClone(intake);
  const normal = observe(station, emptyStationEvidence(), start, { [pt]: 0 });
  assert.equal(
    observe(station, normal, start + MINUTE, { [pt]: 10 }).faults[pt],
    undefined,
  );
  station.tags[pt].maxDeltaPerMin = 1;
  const baseline = observe(station, emptyStationEvidence(), start, { [pt]: 0 });
  const jumped = fill(station, baseline, start + MINUTE, { [pt]: 10 });
  assert.match(jumped.faults[pt].reason, /rate of change/);
  assert.equal(isConfirmed(jumped.faults[pt], settings), true);
  station.tags[pt].flatlineMinutes = 3;
  const flat = fill(station, emptyStationEvidence(), start, { [pt]: 2 }, [
    0,
    1,
    3,
    4,
    5,
  ]);
  assert.equal(flat.faults[pt].reason, "flatline");
  assert.equal(isConfirmed(flat.faults[pt], settings), true);
});

Deno.test("complete all-zero analog collapse triggers PLC freeze while partial zeros do not", () => {
  const base = start + 35 * MINUTE;
  const partial = fill(intake, emptyStationEvidence(), base, { [pt]: 0 });
  assert.equal(partial.zero, null);
  const zeros = Object.fromEntries(
    Object.entries(intake.tags)
      .filter(([, tag]) => tag.analog && tag.mode !== "intentionally_off")
      .map(([key]) => [key, 0]),
  );
  const complete = fill(intake, emptyStationEvidence(), base, zeros);
  assert.equal(isConfirmed(complete.zero, settings), true);
  const result = sweep(intake, complete, base + 2 * MINUTE);
  assert.ok(result.events.some((event) => event.kind === "link-frozen"));
  assert.match(result.text ?? "", /PLC \/ RS485 LINK FROZEN/);
});

Deno.test("a byte-for-byte frozen active process escalates after four hours", () => {
  const readings = Object.fromEntries(
    Object.entries(intake.tags)
      .filter(([, tag]) => tag.mode !== "intentionally_off")
      .map(([key]) => [key, 2]),
  );
  let evidence = emptyStationEvidence();
  const count = settings.freezeHours * 12;
  for (let cycle = 0; cycle <= count; cycle++) {
    const now = start + cycle * 5 * MINUTE;
    evidence = observe(
      intake,
      evidence,
      now,
      readings,
      false,
      "stable-payload",
    );
    if (cycle === count - 1) {
      assert.ok(
        !sweep(intake, evidence, now).events.some((event) =>
          event.kind === "link-frozen"
        ),
      );
    }
  }
  assert.ok(
    sweep(intake, evidence, start + settings.freezeHours * HOUR).events.some((
      event,
    ) => event.kind === "link-frozen"),
  );
  const changed = observe(
    intake,
    evidence,
    start + settings.freezeHours * HOUR + MINUTE,
    readings,
    false,
    "changed-payload",
  );
  assert.equal(changed.frozen?.count, 1);
});

Deno.test("sparse analog updates must refresh a coherent frame before confirming zero collapse", () => {
  const analog = Object.entries(intake.tags)
    .filter(([, tag]) => tag.analog && tag.mode !== "intentionally_off")
    .map(([key]) => key);
  let evidence = emptyStationEvidence();
  for (let i = 0; i < analog.length; i++) {
    evidence = observe(intake, evidence, start + i * MINUTE, {
      [analog[i]]: 0,
    });
  }
  assert.equal(evidence.zero, null);
  const frameAt = start + 10 * MINUTE;
  for (let cycle = 0; cycle < settings.faultConsecutive; cycle++) {
    for (let i = 0; i < analog.length; i++) {
      evidence = observe(intake, evidence, frameAt + cycle * MINUTE + i * 100, {
        [analog[i]]: 0,
      });
    }
    assert.equal(evidence.zero?.count, cycle + 1);
  }
  assert.equal(isConfirmed(evidence.zero, settings), true);
});

Deno.test("MQTT parser rejects duplicate JSON keys and partial corruption without zero-fill", () => {
  const aliases = new Map([["PT", pt], ["PT_01", pt], ["FLOW", "INT-Flow"]]);
  assert.deepEqual(
    Object.entries(parseMqttReadings('{"PT":2, "PT":0}', aliases)),
    [],
  );
  assert.deepEqual(Object.entries(parseMqttReadings('{"PT":2', aliases)), []);
  assert.deepEqual(
    Object.entries(
      parseMqttReadings('{"PT_01":0,"PT":3,"":"0","FLOW":"  "}', aliases),
    ),
    [],
  );
  const partial = parseMqttReadings(
    '{"equipment_data":"{\\"PT\\":{\\"value\\":-0.06}}","other":0}',
    aliases,
  );
  assert.equal(partial[pt], -0.06);
  assert.equal(Object.hasOwn(partial, "INT-Flow"), false);
  const invalid = parseMqttReadings('{"tag":"PT","value":null}', aliases);
  assert.equal(invalid[pt], null);
});

Deno.test("daily digest is confined to 09:08–09:30 IST and acknowledgment survives restart", () => {
  const morning = Date.parse("2026-01-15T03:38:00Z");
  const site = createSiteState(start);
  for (
    const time of [morning - MINUTE, morning + 23 * MINUTE, morning + 8 * HOUR]
  ) {
    assert.ok(
      !sweep(intake, emptyStationEvidence(), time, site).events.some((event) =>
        event.kind === "digest"
      ),
    );
  }
  const plan = sweep(intake, emptyStationEvidence(), morning, site);
  const digest = plan.events.filter((event) => event.kind === "digest");
  assert.equal(digest.length, 1);
  assert.match(plan.text ?? "", /offline/i);
  assert.equal(
    sweep(intake, emptyStationEvidence(), morning + 22 * MINUTE, site).events
      .filter((event) => event.kind === "digest").length,
    1,
  );
  const restarted = JSON.parse(
    JSON.stringify(acknowledgeAlerts(site, digest, morning)),
  );
  assert.equal(
    sweep(intake, emptyStationEvidence(), morning + 5 * MINUTE, restarted)
      .events.filter((event) => event.kind === "digest").length,
    0,
  );
  assert.equal(
    sweep(intake, emptyStationEvidence(), morning + 24 * HOUR, restarted).events
      .filter((event) => event.kind === "digest").length,
    1,
  );
});

Deno.test("persisted backoff suppresses sends until its expiry and does not acknowledge events", () => {
  const now = start + 35 * MINUTE;
  const saved = JSON.parse(
    JSON.stringify({
      ...createSiteState(start),
      backoffUntil: now + 12 * MINUTE,
    }),
  );
  const evidence = emptyStationEvidence();
  assert.equal(sweep(intake, evidence, now + 11 * MINUTE, saved).text, null);
  assert.ok(
    sweep(intake, evidence, now + 12 * MINUTE, saved).events.some((event) =>
      event.kind === "offline-warning"
    ),
  );
});

Deno.test("Slack transport posts a single bundle and exposes HTTP 429 Retry-After", async () => {
  let calls = 0;
  const fetcher: typeof fetch = (_request, init) => {
    calls++;
    assert.equal(init?.method, "POST");
    assert.equal(JSON.parse(String(init?.body)).text, "one bundled message");
    assert.ok(init?.signal instanceof AbortSignal);
    return Promise.resolve(
      new Response("rate limited", {
        status: 429,
        headers: { "Retry-After": "720" },
      }),
    );
  };
  assert.deepEqual(
    await postSlack("https://example.invalid", "one bundled message", fetcher),
    { status: 429, retryAfter: "720" },
  );
  assert.equal(calls, 1);
});

Deno.test("Retry-After honors seconds, HTTP-date and missing-header fallback", () => {
  assert.equal(parseRetryAfter("720", start), start + 12 * MINUTE);
  assert.equal(
    parseRetryAfter(new Date(start + 2 * HOUR).toUTCString(), start),
    start + 2 * HOUR,
  );
  assert.equal(parseRetryAfter(null, start), start + 5 * MINUTE);
});
