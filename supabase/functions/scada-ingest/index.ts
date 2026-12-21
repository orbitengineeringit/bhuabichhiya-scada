import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import mqtt from "mqtt";
import {
  type FallbackTagRule,
  fingerprintProcessValues,
  MAX_MQTT_PACKET_LENGTH,
  parseMqttReadings,
} from "../_shared/alertMqtt.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-cron-key",
  "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
};

type Section = "intake" | "wtp" | "oht";
type Sensor = {
  id: string;
  mqttKey: string;
  label: string;
  unit: string;
  min: number;
  max: number;
  section: Section;
  subsection?: string;
  instrumentType: "pt" | "lt" | "flow" | "totalizer" | "kw" | "ph" | "turbidity" | "chlorine" | "pump" | "combined_pt";
};
type MqttConfig = {
  broker_url: string | null;
  client_id: string | null;
  intake_topic: string | null;
  wtp_topic: string | null;
  oht_topic: string | null;
  oht_topic_2: string | null;
  oht_topic_3: string | null;
};
type TopicTarget = { section: Section; subsection?: string };
type CapturedPacket = TopicTarget & {
  topic: string;
  payload: string;
  timestamp: Date;
};
type HistorianValue = { sensor: Sensor; value: number; topic: string; at: string };
type Capture = {
  packets: CapturedPacket[];
  byTag: Map<string, HistorianValue>;
  seenTopics: Set<string>;
  brokerReady: boolean;
  error?: Error;
};

const DEFAULT_TOPICS = {
  INTAKE: "Orbit/BICHIYA/INTAKE/0000000001",
  WTP: "Orbit/BICHIYA/WTP/0000000001",
  OHT1: "Orbit/BICHIYA/OHT01/0000000001",
  OHT2: "Orbit/BICHIYA/OHT02/0000000001",
  OHT3: "Orbit/BICHIYA/OHT03/0000000001",
};

const ohtSensors = (n: number): Sensor[] => {
  const prefix = `OHT${n}`;
  const subsection = `OHT-${n}`;
  return [
    { id: `${prefix}-PT`, mqttKey: "PT_01", label: "Pressure (PT)", unit: "Bar", min: 0, max: 10, section: "oht", subsection, instrumentType: "pt" },
    { id: `${prefix}-LT`, mqttKey: "LEVEL", label: "Level (LT)", unit: "%", min: 0, max: 100, section: "oht", subsection, instrumentType: "lt" },
    { id: `${prefix}-Flow-IN`, mqttKey: "FLOW", label: "Flow Meter (Inlet)", unit: "m³/hr", min: 0, max: 50, section: "oht", subsection, instrumentType: "flow" },
    { id: `${prefix}-Flow-OUT`, mqttKey: "FLOW_OUT", label: "Flow Meter (Outlet)", unit: "m³/hr", min: 0, max: 50, section: "oht", subsection, instrumentType: "flow" },
    { id: `${prefix}-Totalizer`, mqttKey: "TOTALIZER", label: "Totalizer", unit: "m³", min: 0, max: 999999, section: "oht", subsection, instrumentType: "totalizer" },
  ];
};

const SENSORS: Sensor[] = [
  ...ohtSensors(1), ...ohtSensors(2), ...ohtSensors(3),
  { id: "INT-PT1", mqttKey: "PT_01", label: "Pressure 1 (PT)", unit: "Bar", min: 0, max: 10, section: "intake", instrumentType: "pt" },
  { id: "INT-PT2", mqttKey: "PT_02", label: "Pressure 2 (PT)", unit: "Bar", min: 0, max: 10, section: "intake", instrumentType: "pt" },
  { id: "INT-CombinedPT", mqttKey: "PT_03", label: "Combined Pressure (P1+P2)", unit: "Bar", min: 0, max: 10, section: "intake", instrumentType: "combined_pt" },
  { id: "INT-LT", mqttKey: "LEVEL", label: "Level (LT)", unit: "%", min: 0, max: 100, section: "intake", instrumentType: "lt" },
  { id: "INT-Flow", mqttKey: "FLOW", label: "Flow Meter", unit: "m³/hr", min: 0, max: 200, section: "intake", instrumentType: "flow" },
  { id: "INT-Totalizer", mqttKey: "TOTALIZER", label: "Totalizer", unit: "m³", min: 0, max: 999999, section: "intake", instrumentType: "totalizer" },
  { id: "INT-KW", mqttKey: "KW", label: "Energy Meter", unit: "kW", min: 0, max: 100, section: "intake", instrumentType: "kw" },
  { id: "INT-Pump1", mqttKey: "", label: "VT Pump 1", unit: "", min: 0, max: 1, section: "intake", instrumentType: "pump" },
  { id: "INT-Pump2", mqttKey: "", label: "VT Pump 2", unit: "", min: 0, max: 1, section: "intake", instrumentType: "pump" },
  { id: "WTP-LT-BW", mqttKey: "BW_LEVEL", label: "Level - Backwash", unit: "%", min: 0, max: 100, section: "wtp", instrumentType: "lt" },
  { id: "WTP-LT-CW", mqttKey: "CWR_LEVEL", label: "Level - Clear Water", unit: "%", min: 0, max: 100, section: "wtp", instrumentType: "lt" },
  { id: "WTP-PT1", mqttKey: "PT_01", label: "HT Pump 1 PT", unit: "Bar", min: 0, max: 10, section: "wtp", instrumentType: "pt" },
  { id: "WTP-PT2", mqttKey: "PT_02", label: "HT Pump 2 PT", unit: "Bar", min: 0, max: 10, section: "wtp", instrumentType: "pt" },
  { id: "WTP-CombinedPT1", mqttKey: "PT_03", label: "Combined Pressure (P1+P2)", unit: "Bar", min: 0, max: 10, section: "wtp", instrumentType: "combined_pt" },
  { id: "WTP-PT3", mqttKey: "CWR_PT_04", label: "HT Pump 3 PT", unit: "Bar", min: 0, max: 10, section: "wtp", instrumentType: "pt" },
  { id: "WTP-PT4", mqttKey: "CWR_PT_05", label: "HT Pump 4 PT", unit: "Bar", min: 0, max: 10, section: "wtp", instrumentType: "pt" },
  { id: "WTP-CombinedPT2", mqttKey: "CWR_PT_06", label: "Combined Pressure (P3+P4)", unit: "Bar", min: 0, max: 10, section: "wtp", instrumentType: "combined_pt" },
  { id: "WTP-Flow-IN", mqttKey: "FLOW", label: "Flow Meter (Inlet)", unit: "m³/hr", min: 0, max: 200, section: "wtp", instrumentType: "flow" },
  { id: "WTP-Flow-OUT", mqttKey: "FLOW_OUT", label: "Flow Meter (Outlet)", unit: "m³/hr", min: 0, max: 200, section: "wtp", instrumentType: "flow" },
  { id: "WTP-Totalizer", mqttKey: "TOTALIZER", label: "Totalizer", unit: "m³", min: 0, max: 999999, section: "wtp", instrumentType: "totalizer" },
  { id: "WTP-PH-IN", mqttKey: "RAW_PH", label: "pH Analyzer (Inlet)", unit: "pH", min: 0, max: 14, section: "wtp", instrumentType: "ph" },
  { id: "WTP-TA-IN", mqttKey: "RAW_TR", label: "Turbidity (Inlet)", unit: "NTU", min: 0, max: 100, section: "wtp", instrumentType: "turbidity" },
  { id: "WTP-PH", mqttKey: "PH", label: "pH Analyzer (Outlet)", unit: "pH", min: 0, max: 14, section: "wtp", instrumentType: "ph" },
  { id: "WTP-CL", mqttKey: "CL", label: "Chlorine (Outlet)", unit: "mg/L", min: 0, max: 5, section: "wtp", instrumentType: "chlorine" },
  { id: "WTP-TA", mqttKey: "TR", label: "Turbidity (Outlet)", unit: "NTU", min: 0, max: 100, section: "wtp", instrumentType: "turbidity" },
  { id: "WTP-KW", mqttKey: "KW", label: "Energy Meter (MFM)", unit: "kW", min: 0, max: 100, section: "wtp", instrumentType: "kw" },
  { id: "WTP-Pump1", mqttKey: "", label: "HT Pump 1", unit: "", min: 0, max: 1, section: "wtp", instrumentType: "pump" },
  { id: "WTP-Pump2", mqttKey: "", label: "HT Pump 2", unit: "", min: 0, max: 1, section: "wtp", instrumentType: "pump" },
  { id: "WTP-Pump3", mqttKey: "", label: "HT Pump 3", unit: "", min: 0, max: 1, section: "wtp", instrumentType: "pump" },
  { id: "WTP-Pump4", mqttKey: "", label: "HT Pump 4", unit: "", min: 0, max: 1, section: "wtp", instrumentType: "pump" },
];

const PT_TO_PUMP: Record<string, string> = {
  "INT-PT1": "INT-Pump1", "INT-PT2": "INT-Pump2",
  "WTP-PT1": "WTP-Pump1", "WTP-PT2": "WTP-Pump2", "WTP-PT3": "WTP-Pump3", "WTP-PT4": "WTP-Pump4",
};

const OHT_ALIASES: ReadonlyArray<[string, string]> = [
  ["LT", "LEVEL"],
  ["LT_LEVEL", "LEVEL"],
  ["LT_LEVEL1", "LEVEL"],
  ["LT_LEVEL_PER1", "LEVEL"],
  ["PT", "PT_01"],
  ["PRESSURE", "PT_01"],
  ["FLOW_IN", "FLOW"],
  ["FLOW RATE", "FLOW"],
  ["FLOW_RATE", "FLOW"],
  ["FLOW RATE1", "FLOW"],
  ["FLOW_RATE1", "FLOW"],
  ["FLOW_TOTALIZER", "TOTALIZER"],
  ["TOTALIZER1", "TOTALIZER"],
];

const INTAKE_ALIASES: ReadonlyArray<[string, string]> = [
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
];

const WTP_ALIASES: ReadonlyArray<[string, string]> = [
  ["LT_LEVEL_PER", "WTP-LT-CW"],
  ["LT_LEVEL_PER1", "WTP-LT-CW"],
  ["FLOW_RATE1", "WTP-Flow-IN"],
  ["TOTALIZER1", "WTP-Totalizer"],
  ["PUMP1_PT1", "WTP-PT1"],
  ["PUMP2_PT", "WTP-PT2"],
  ["PT_COMMON", "WTP-CombinedPT1"],
  ["PH", "WTP-PH"],
  ["CHLORINE", "WTP-CL"],
  ["TURBIDITY", "WTP-TA"],
  ["FLOW_IN", "WTP-Flow-IN"],
  ["FLOW_TOTALIZER", "WTP-Totalizer"],
  ["CW_PH", "WTP-PH"],
  ["CW_CL", "WTP-CL"],
  ["CW_TR", "WTP-TA"],
];

export function convertCwrMetersToPercent(mtr: number): number | null {
  if (!Number.isFinite(mtr) || mtr < -0.5 || mtr > 6.0) return null;
  return Math.round(Math.min(100, Math.max(0, (mtr / 4) * 100)) * 10) / 10;
}

const WTP_FALLBACKS: ReadonlyMap<string, FallbackTagRule> = new Map([
  [
    "CWR_LVL_MTR",
    {
      targetTag: "WTP-LT-CW",
      transform: convertCwrMetersToPercent,
      tokenPrefix: "mtr:",
    },
  ],
]);

const DERIVED_PUMPS = new Set(["INT-Pump1", "INT-Pump2", "WTP-Pump1", "WTP-Pump2"]);
const MAX_PUMP_DELTA_SECONDS = 900;
const HISTORIAN_THROTTLE_MS = 270_000;

export function stationKeyForHistorian(section: string, tagId: string): string {
  if (section === "oht") {
    const match = /^OHT([123])-/i.exec(tagId);
    if (match) return `oht-${match[1]}`;
  }
  return section;
}

export function shouldWriteStationHistorian(
  latestSavedMsByStation: ReadonlyMap<string, number>,
  stationKey: string,
  nowMs: number,
  throttleMs = HISTORIAN_THROTTLE_MS,
): boolean {
  const lastSavedMs = latestSavedMsByStation.get(stationKey);
  return lastSavedMs === undefined || nowMs - lastSavedMs >= throttleMs;
}

function getDefaultSetpoints(sensor: Sensor): { high: number | null; low: number | null } {
  switch (sensor.instrumentType) {
    case 'pt': // Pressure: high at 80% of max, low at 10% of max
      return { high: sensor.max * 0.8, low: sensor.max * 0.1 };
    case 'lt': // Level: high at 90%, low at 15%
      return { high: sensor.max * 0.9, low: sensor.max * 0.15 };
    case 'flow': // Flow: high at 90% of max, low at 0 (no low alarm)
      return { high: sensor.max * 0.9, low: null };
    case 'ph': // pH: normal range 6.5-8.5
      return { high: 8.5, low: 6.5 };
    case 'turbidity': // Turbidity: high alarm only
      return { high: sensor.section === 'wtp' && (sensor.id.includes('TA-IN') || sensor.id.includes('RAW')) ? 50 : 5, low: null };
    case 'chlorine': // Chlorine: 0.2-1.0 mg/L safe range
      return { high: 1.0, low: 0.2 };
    case 'combined_pt': // Combined pressure
      return { high: sensor.max * 0.8, low: sensor.max * 0.1 };
    default:
      return { high: null, low: null };
  }
}

const sensorsById = new Map(SENSORS.map((sensor) => [sensor.id, sensor]));

function readEngineeringValues(
  payload: string,
  target: TopicTarget,
  extraAliases?: Map<string, string>,
  rawTokens?: Map<string, string>,
) {
  const caseInsensitive = target.section === "oht" || target.section === "wtp" || target.section === "intake";
  const normalizeKey = caseInsensitive ? (key: string) => key.trim().toUpperCase() : undefined;
  const aliases = new Map(SENSORS.filter((sensor) =>
    sensor.section === target.section && sensor.subsection === target.subsection && sensor.mqttKey
  ).map((sensor) => [normalizeKey ? normalizeKey(sensor.mqttKey) : sensor.mqttKey, sensor.id]));
  if (target.section === "oht") {
    for (const [alias, key] of OHT_ALIASES) {
      const id = aliases.get(key);
      if (id) aliases.set(alias, id);
    }
  } else if (target.section === "wtp") {
    for (const [alias, id] of WTP_ALIASES) {
      aliases.set(alias, id);
    }
  } else if (target.section === "intake") {
    for (const [alias, id] of INTAKE_ALIASES) {
      aliases.set(alias, id);
    }
  }
  for (const [alias, id] of extraAliases ?? []) {
    aliases.set(normalizeKey ? normalizeKey(alias) : alias, id);
  }

  // The RTUs publish engineering units. Keep the sign and explicit invalid
  // readings here for alerting. The historian applies its existing clamp below.
  return parseMqttReadings(
    payload,
    aliases,
    normalizeKey,
    extraAliases?.size ? new Set(extraAliases.values()) : undefined,
    rawTokens,
    target.section === "wtp" ? WTP_FALLBACKS : undefined,
  );
}

function collectHistorianValues(
  byTag: Map<string, HistorianValue>,
  packet: CapturedPacket,
  readings: Record<string, number | null>,
) {
  const at = packet.timestamp.toISOString();
  for (const [id, reading] of Object.entries(readings)) {
    const sensor = sensorsById.get(id);
    if (!sensor || reading === null || reading > 1e30) continue;
    const value = Math.max(0, reading);
    byTag.set(id, { sensor, value, topic: packet.topic, at });
    const pump = sensorsById.get(PT_TO_PUMP[id]);
    if (pump) byTag.set(pump.id, { sensor: pump, value: value > 1.5 ? 1 : 0, topic: packet.topic, at });
  }
}

function topicSetup(cfg: MqttConfig | null) {
  const topics = {
    INTAKE: cfg?.intake_topic || DEFAULT_TOPICS.INTAKE,
    WTP: cfg?.wtp_topic || DEFAULT_TOPICS.WTP,
    OHT1: cfg?.oht_topic || DEFAULT_TOPICS.OHT1,
    OHT2: cfg?.oht_topic_2 || DEFAULT_TOPICS.OHT2,
    OHT3: cfg?.oht_topic_3 || DEFAULT_TOPICS.OHT3,
  };
  const topicToSection = new Map<string, TopicTarget>([
    [topics.INTAKE, { section: "intake" }],
    [topics.WTP, { section: "wtp" }],
    [topics.OHT1, { section: "oht", subsection: "OHT-1" }],
    [topics.OHT2, { section: "oht", subsection: "OHT-2" }],
    [topics.OHT3, { section: "oht", subsection: "OHT-3" }],
  ]);
  return { topics: [...topicToSection.keys()], topicToSection };
}

function normalizeBrokerUrl(url: string | null | undefined): string {
  let raw = url || "mqtt://broker.hivemq.com:1883";
  // For Deno backend, native TCP is much more reliable than WebSocket.
  // Convert websocket URLs to standard TCP URLs.
  if (raw.startsWith("wss://")) {
    if (raw.includes("broker.hivemq.com")) {
      return "mqtt://broker.hivemq.com:1883";
    }
    raw = raw.replace("wss://", "mqtts://");
    if (raw.includes(":8084")) raw = raw.replace(":8084", ":8883");
  } else if (raw.startsWith("ws://")) {
    if (raw.includes("broker.hivemq.com")) {
      return "mqtt://broker.hivemq.com:1883";
    }
    raw = raw.replace("ws://", "mqtt://");
    if (raw.includes(":8083")) raw = raw.replace(":8083", ":1883");
  }
  // Strip websocket path suffix /mqtt if present in TCP URLs
  if ((raw.startsWith("mqtt://") || raw.startsWith("mqtts://")) && raw.endsWith("/mqtt")) {
    raw = raw.slice(0, -5);
  }
  return raw;
}

async function collectSnapshot(cfg: MqttConfig | null): Promise<Capture> {
  const brokerUrl = normalizeBrokerUrl(cfg?.broker_url);
  const { topics, topicToSection } = topicSetup(cfg);
  const livePackets = new Map<string, CapturedPacket[]>();
  const byTag = new Map<string, HistorianValue>();
  const seenTopics = new Set<string>();
  const seenLiveTopics = new Set<string>();
  let subscribed = false;

  return await new Promise((resolve) => {
    const client = mqtt.connect(brokerUrl, {
      clientId: `${cfg?.client_id || "bua-bicchiya-backend"}-${crypto.randomUUID().slice(0, 8)}`,
      clean: true,
      connectTimeout: 10_000,
      reconnectPeriod: 0,
      keepalive: 15,
    });
    let settled = false;
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { client.end(true); } catch { /* ignore */ }
      resolve({
        packets: [...livePackets.values()].flat(),
        byTag,
        seenTopics,
        brokerReady: subscribed && topics.length === Object.keys(DEFAULT_TOPICS).length && !err,
        error: err,
      });
    };
    // Hard timeout: 95 seconds — ~80% duty cycle inside */2 cron while fitting comfortably under 112s pg_net timeout
    const timer = setTimeout(() => finish(), 95_000);

    client.on("connect", () => {
      client.subscribe(topics, { qos: 0 }, (err, grants) => {
        if (err || grants?.length !== topics.length || grants.some(({ qos }) => qos === 128)) {
          finish(err ?? new Error("MQTT broker did not grant all station subscriptions"));
          return;
        }
        subscribed = true;
        if (seenLiveTopics.size >= topics.length) finish();
      });
    });
    client.on("message", (topic, payload, mqttPacket) => {
      if (settled) return;
      const mapped = topicToSection.get(topic);
      if (!mapped || payload.byteLength > MAX_MQTT_PACKET_LENGTH) return;
      const timestamp = new Date();
      const raw = payload.toString();
      const readings = readEngineeringValues(raw, mapped);
      const captured = { ...mapped, topic, payload: raw, timestamp };
      const hasReadings = Object.keys(readings).length > 0;
      if (hasReadings) {
        seenTopics.add(topic);
        collectHistorianValues(byTag, captured, readings);
      }
      // Retained packets remain usable by the legacy historian path. Only
      // live packets can supply alert evidence or end a capture window early.
      if (mqttPacket.retain) return;
      const packets = livePackets.get(topic) ?? [];
      // Keep early consecutive samples and the latest sample per station.
      if (packets.length < 16) packets.push(captured);
      else packets[packets.length - 1] = captured;
      livePackets.set(topic, packets);
      if (hasReadings) seenLiveTopics.add(topic);
      // Give quieter topics the full bounded capture window until all five
      // stations have supplied a live reading.
      if (subscribed && seenLiveTopics.size >= topics.length) finish();
    });
    client.on("error", (err) => finish(err));
    client.on("close", () => finish(new Error("MQTT connection closed before the capture finished")));
  });
}

function queueAlertEvidence(
  database: SupabaseClient,
  collectorAttemptAt: number,
  collectorHealthy: boolean,
  capture?: Capture,
) {
  const task = (async () => {
    const [{ alertConfig, isMuted }, { storeAlertObservations }] = await Promise.all([
      import("../_shared/alertConfig.ts"),
      import("../_shared/alertStore.ts"),
    ]);
    const observations = await Promise.all((capture?.packets ?? []).map(async (packet) => {
      const station = alertConfig.stations.find(({ section, subsection }) =>
        section === packet.section && subsection === packet.subsection
      );
      if (!station) return null;
      const extraTags = [
        ...Object.values(station.tags).map(({ wireBreakTag }) => wireBreakTag),
        ...Object.values(station.pumps ?? {}).flatMap((pump) =>
          pump.type === "physical_feedback" ? [pump.runTag, pump.tripTag] : []
        ),
      ];
      const aliases = new Map(extraTags.filter((tag): tag is string => !!tag).map((tag) => [
        packet.section === "oht" || packet.section === "wtp" || packet.section === "intake"
          ? tag.trim().toUpperCase()
          : tag,
        tag,
      ]));
      const tokens = new Map<string, string>();
      const readings = readEngineeringValues(packet.payload, packet, aliases, tokens);
      const receivedAt = packet.timestamp.getTime();
      const activeTags = Object.entries(station.tags)
        .filter(([, tag]) => tag.mode !== "intentionally_off" && !isMuted(tag.mutedUntil, receivedAt))
        .map(([id]) => id);
      return {
        stationId: station.id,
        receivedAt,
        retained: false,
        readings,
        payloadFingerprint: await fingerprintProcessValues(activeTags, tokens),
      };
    }));
    await storeAlertObservations(database, observations.filter((observation) => observation !== null), {
      lastAttemptAt: collectorAttemptAt,
      lastResult: collectorHealthy ? "ok" : "error",
    });
  })().catch(() => console.warn("SCADA alert evidence was unavailable for this capture"));
  // EdgeRuntime holds the bounded write after the HTTP response.
  const edge = (globalThis as typeof globalThis & {
    EdgeRuntime?: { waitUntil(promise: Promise<void>): void };
  }).EdgeRuntime;
  try { edge?.waitUntil(task); } catch { /* Monitoring must not stop ingestion. */ }
}

async function updatePumpAnalytics(
  supabase: SupabaseClient,
  byTag: Map<string, HistorianValue>,
) {
  const pumpEntries = Array.from(byTag.values()).filter(({ sensor }) => DERIVED_PUMPS.has(sensor.id));
  if (pumpEntries.length === 0) return;

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const istDate = new Date(nowMs + 5.5 * 60 * 60 * 1000).toISOString().slice(0, 10);

  const { data: existingRows, error: fetchErr } = await supabase
    .from("pump_analytics")
    .select("pump_id,section,date,runtime_seconds,start_count,total_runtime_seconds,total_start_count,current_state,last_state_change,updated_at")
    .in("pump_id", pumpEntries.map(({ sensor }) => sensor.id))
    .order("date", { ascending: false });

  if (fetchErr) {
    console.error("Failed to fetch pump_analytics:", fetchErr.message);
    return;
  }

  const todayByPump = new Map<string, (typeof existingRows)[number]>();
  const latestByPump = new Map<string, (typeof existingRows)[number]>();
  for (const row of existingRows ?? []) {
    if (!latestByPump.has(row.pump_id)) latestByPump.set(row.pump_id, row);
    if (row.date === istDate && !todayByPump.has(row.pump_id)) todayByPump.set(row.pump_id, row);
  }

  const upserts = pumpEntries.map(({ sensor, value }) => {
    const isRunning = value > 0;
    const todayRow = todayByPump.get(sensor.id);
    const latestRow = todayRow ?? latestByPump.get(sensor.id);
    const prevState = Boolean(latestRow?.current_state);
    const refIso = latestRow?.updated_at ?? latestRow?.last_state_change;
    const refMs = refIso ? Date.parse(refIso) : NaN;
    const deltaSec = Number.isFinite(refMs)
      ? Math.max(0, Math.min(MAX_PUMP_DELTA_SECONDS, Math.round((nowMs - refMs) / 1000)))
      : 0;
    const addedRuntime = prevState ? deltaSec : 0;
    const addedStart = !prevState && isRunning ? 1 : 0;

    return {
      pump_id: sensor.id,
      section: sensor.section,
      date: istDate,
      runtime_seconds: Number(todayRow?.runtime_seconds ?? 0) + addedRuntime,
      start_count: Number(todayRow?.start_count ?? 0) + addedStart,
      total_runtime_seconds: Number(latestRow?.total_runtime_seconds ?? 0) + addedRuntime,
      total_start_count: Number(latestRow?.total_start_count ?? 0) + addedStart,
      current_state: isRunning,
      last_state_change: !latestRow || prevState !== isRunning
        ? nowIso
        : (latestRow.last_state_change ?? nowIso),
      updated_at: nowIso,
    };
  });

  const { error: upsertErr } = await supabase
    .from("pump_analytics")
    .upsert(upserts, { onConflict: "pump_id,date" });
  if (upsertErr) {
    console.error("Failed to upsert pump_analytics:", upsertErr.message);
  }
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });

  const started = Date.now();
  const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
  const supabase = createClient(supabaseUrl, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY")!;
  let collectorAttemptAt: number | undefined;
  let capture: Capture | undefined;
  let collectorHealthy = false;

  try {
    const { data: cfgRow } = await supabase.from("gis_config").select("cron_secret").order("created_at", { ascending: false }).limit(1).maybeSingle();
    const isCron = !!req.headers.get("x-cron-key") && req.headers.get("x-cron-key") === cfgRow?.cron_secret;
    if (!isCron) {
      const authHeader = req.headers.get("Authorization");
      if (!authHeader?.startsWith("Bearer ")) {
        return new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401, headers: { ...corsHeaders, "Content-Type": "application/json" } });
      }
      const userClient = createClient(supabaseUrl, anonKey, { global: { headers: { Authorization: authHeader } } });
      const { data: { user } } = await userClient.auth.getUser();
      if (!user) return new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401, headers: { ...corsHeaders, "Content-Type": "application/json" } });
    }

    collectorAttemptAt = Date.now();
    const { data: mqttCfg, error: mqttConfigError } = await supabase
      .from("mqtt_config")
      .select("*")
      .order("last_connected_at", { ascending: false, nullsFirst: false })
      .limit(1)
      .maybeSingle();
    capture = await collectSnapshot(mqttCfg as MqttConfig | null);
    if (capture.seenTopics.size === 0) {
      collectorHealthy = capture.brokerReady && !mqttConfigError;
      throw capture.error ?? new Error("No MQTT messages received during capture window");
    }
    const { byTag } = capture;

    const tagRows = Array.from(byTag.values()).map(({ sensor }) => {
      const defaults = getDefaultSetpoints(sensor);
      return {
        section: sensor.section,
        tag_id: sensor.id,
        label: sensor.label,
        unit: sensor.unit,
        is_active: true,
        activated_at: new Date().toISOString(),
        alarm_enabled: true,
        high_setpoint: defaults.high,
        low_setpoint: defaults.low,
      };
    });
    const uniqueTagRows = Array.from(new Map(tagRows.map(r => [`${r.section}-${r.tag_id}`, r])).values());
    if (uniqueTagRows.length > 0) {
      const { error: upsertTagErr } = await supabase
        .from("tag_config")
        .upsert(uniqueTagRows, { onConflict: "section,tag_id", ignoreDuplicates: true });
      if (upsertTagErr) console.error("Failed to upsert tag_config:", upsertTagErr.message);
    }

    const { data: configs, error: cfgErr } = uniqueTagRows.length > 0 ? await supabase
      .from("tag_config")
      .select("id,section,tag_id,high_setpoint,low_setpoint,alarm_enabled")
      .in("tag_id", uniqueTagRows.map(r => r.tag_id)) : { data: [], error: null };
    if (cfgErr) throw new Error(`tag_config lookup failed: ${cfgErr.message}`);
    const configMap = new Map((configs || []).map((r) => [`${r.section}-${r.tag_id}`, r.id]));

    const nowMs = Date.now();
    const throttleCutoffIso = new Date(nowMs - HISTORIAN_THROTTLE_MS).toISOString();
    const { data: recentBackendRows, error: recentErr } = await supabase
      .from("historian_logs")
      .select("section,tag_id,timestamp")
      .eq("source", "backend:5min")
      .gte("timestamp", throttleCutoffIso)
      .order("timestamp", { ascending: false });
    if (recentErr) throw new Error(`historian throttle lookup failed: ${recentErr.message}`);

    const latestSavedMsByStation = new Map<string, number>();
    for (const row of recentBackendRows ?? []) {
      const stationKey = stationKeyForHistorian(String(row.section), String(row.tag_id));
      const tsMs = Date.parse(String(row.timestamp));
      if (!Number.isFinite(tsMs)) continue;
      const prev = latestSavedMsByStation.get(stationKey);
      if (prev === undefined || tsMs > prev) latestSavedMsByStation.set(stationKey, tsMs);
    }

    const capturedStations = new Set<string>();
    const throttledStations = new Set<string>();
    const unthrottledEntries = Array.from(byTag.values()).filter(({ sensor }) => {
      const stationKey = stationKeyForHistorian(sensor.section, sensor.id);
      capturedStations.add(stationKey);
      const allowed = shouldWriteStationHistorian(latestSavedMsByStation, stationKey, nowMs);
      if (!allowed) throttledStations.add(stationKey);
      return allowed;
    });

    const logs = unthrottledEntries
      .filter(({ sensor }) => configMap.has(`${sensor.section}-${sensor.id}`))
      .map(({ sensor, value, at }) => ({
        tag_config_id: configMap.get(`${sensor.section}-${sensor.id}`),
        tag_id: sensor.id,
        section: sensor.section,
        value,
        timestamp: at,
        source: "backend:5min",
        mqtt_topic: null,
      }));

    const { error: insertErr } = logs.length > 0
      ? await supabase.from("historian_logs").insert(logs)
      : { error: null };
    if (insertErr) throw new Error(`historian insert failed: ${insertErr.message}`);
    collectorHealthy = capture.brokerReady && !mqttConfigError;

    // Backend Alarm Detection & Debounce
    const alarmsToInsert = [];
    const tenMinutesAgo = new Date(Date.now() - 10 * 60 * 1000).toISOString();

    for (const entry of unthrottledEntries) {
      const { sensor, value } = entry;
      // Threshold alarms are checked for analog instruments only
      if (sensor.instrumentType === "pump" || sensor.instrumentType === "totalizer") continue;

      const cfg = configs?.find(c => c.tag_id === sensor.id && c.section === sensor.section);
      const dbId = cfg?.id;
      const alarmEnabled = cfg ? cfg.alarm_enabled !== false : true;

      if (!alarmEnabled) continue;

      let highThreshold: number | null = null;
      let lowThreshold: number | null = null;
      if (!cfg) {
        const defaults = getDefaultSetpoints(sensor);
        highThreshold = defaults.high;
        lowThreshold = defaults.low;
      } else {
        highThreshold = cfg.high_setpoint !== null && cfg.high_setpoint !== undefined ? Number(cfg.high_setpoint) : null;
        lowThreshold = cfg.low_setpoint !== null && cfg.low_setpoint !== undefined ? Number(cfg.low_setpoint) : null;
      }

      let alarmType: "High" | "Low" | null = null;
      if (highThreshold !== null && value > highThreshold) {
        alarmType = "High";
      } else if (lowThreshold !== null && value < lowThreshold) {
        alarmType = "Low";
      }

      if (alarmType) {
        const thresholdVal = alarmType === "High" ? highThreshold : lowThreshold;
        // Debounce: check if same alarm was logged recently (within 10 mins)
        const { count, error: countErr } = await supabase
          .from("alarms")
          .select("id", { count: "exact", head: true })
          .eq("tag_id", sensor.id)
          .eq("alarm_type", alarmType)
          .gte("created_at", tenMinutesAgo);

        if (countErr) {
          console.error(`Alarm debounce check failed for ${sensor.id}:`, countErr.message);
        } else if ((count || 0) === 0) {
          alarmsToInsert.push({
            tag_id: sensor.id,
            tag_config_id: dbId || null,
            label: sensor.label,
            value,
            unit: sensor.unit,
            alarm_type: alarmType,
            message: `Alarm: ${sensor.label} ${alarmType} (${value.toFixed(2)} ${sensor.unit}) - Threshold: ${thresholdVal}`,
            section: sensor.section,
            source: "backend:5min",
            acknowledged: false,
            email_sent: false,
          });
        }
      }
    }

    if (alarmsToInsert.length > 0) {
      const { error: alarmErr } = await supabase.from("alarms").insert(alarmsToInsert);
      if (alarmErr) console.error("Failed to insert backend alarms:", alarmErr.message);
    }

    await updatePumpAnalytics(supabase, byTag);

    if (logs.length > 0) {
      const { error: refreshErr } = await supabase.rpc("refresh_consumption_from_historian", {
        _from: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
        _to: new Date().toISOString(),
      });
      if (refreshErr) {
        console.error("Failed to refresh consumption_data:", refreshErr.message);
      }
    }

    return new Response(JSON.stringify({
      success: true,
      saved_count: logs.length,
      skipped_throttled_stations: throttledStations.size,
      received_topics: capture.seenTopics.size,
      duration_ms: Date.now() - started,
    }), { status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" } });
  } catch (err) {
    console.error("scada-ingest failed", err);
    return new Response(JSON.stringify({ success: false, error: err instanceof Error ? err.message : String(err), duration_ms: Date.now() - started }), {
      status: 500,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  } finally {
    if (collectorAttemptAt !== undefined) queueAlertEvidence(supabase, collectorAttemptAt, collectorHealthy, capture);
  }
});
