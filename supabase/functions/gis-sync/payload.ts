export const MAX_READING_AGE_MS = 15 * 60 * 1000;

// MQTT tag-id mapping per request
export const TAG = {
  intake: { pt: "INT-PT1", lt: "INT-LT", flow: "INT-Flow" },
  wtp: {
    inFlow: "WTP-Flow-IN",
    outFlow: "WTP-Flow-OUT",
    rawPh: "WTP-PH-IN",
    rawTr: "WTP-TA-IN",
    trPh: "WTP-PH",
    trTr: "WTP-TA",
    cl: "WTP-CL",
    cwr: "WTP-LT-CW",
    bw: "WTP-LT-BW",
    header: "WTP-CombinedPT1",
  },
  oht: (n: number) => ({
    pt: `OHT${n}-PT`,
    lt: `OHT${n}-LT`,
    // Flow-OUT is not installed on these OHTs — fall back to Flow-IN
    flow: `OHT${n}-Flow-IN`,
  }),
};

export interface HistorianRow {
  tag_id: string;
  value: number | string | null | undefined;
  timestamp: string;
}

export interface FreshReading {
  value: number;
  timestamp: string;
  tsMs: number;
}

export interface GisConfig {
  api_token: string;
  vendor_key: string;
  intake_device_id?: string | null;
  wtp_device_id?: string | null;
  oht1_device_id?: string | null;
  oht2_device_id?: string | null;
  oht3_device_id?: string | null;
  [key: string]: unknown;
}

export interface StationLiveness {
  intake: boolean;
  wtp: boolean;
  oht1: boolean;
  oht2: boolean;
  oht3: boolean;
}

export function toIstString(d: Date | string | number): string {
  const date = new Date(d);
  const ist = new Date(date.getTime() + 5.5 * 60 * 60 * 1000);
  const pad = (n: number, w = 2) => String(n).padStart(w, "0");
  return `${ist.getUTCFullYear()}-${pad(ist.getUTCMonth() + 1)}-${pad(ist.getUTCDate())}T` +
    `${pad(ist.getUTCHours())}:${pad(ist.getUTCMinutes())}:${pad(ist.getUTCSeconds())}.` +
    `${pad(ist.getUTCMilliseconds(), 3)}`;
}

export const mld = (m3hr: number | null | undefined): number =>
  m3hr == null || !Number.isFinite(Number(m3hr))
    ? 0
    : Number((Number(m3hr) * 0.024).toFixed(4));

export const num = (v: number | null | undefined): number =>
  v == null || !Number.isFinite(Number(v)) ? 0 : Number(v);

/**
 * Collects the newest valid reading per tag within the freshness window.
 * Ignores null/non-finite values and readings older than maxAgeMs relative to nowMs.
 */
export function collectFreshReadings(
  rows: HistorianRow[],
  nowMs: number,
  maxAgeMs = MAX_READING_AGE_MS,
): Map<string, FreshReading> {
  const latest = new Map<string, FreshReading>();
  for (const r of rows) {
    if (!r || !r.tag_id) continue;
    if (r.value === null || r.value === undefined || r.value === "") continue;
    const val = Number(r.value);
    if (!Number.isFinite(val)) continue;
    const tsMs = Date.parse(r.timestamp);
    if (!Number.isFinite(tsMs)) continue;
    if (nowMs - tsMs > maxAgeMs) continue;

    const prev = latest.get(r.tag_id);
    if (!prev || tsMs > prev.tsMs) {
      latest.set(r.tag_id, { value: val, timestamp: r.timestamp, tsMs });
    }
  }
  return latest;
}

export function getStationLiveness(
  latest: Map<string, Pick<FreshReading, "value" | "timestamp">>,
): StationLiveness {
  const hasAny = (ids: string[]) => ids.some((id) => latest.has(id));
  return {
    intake: hasAny(Object.values(TAG.intake)),
    wtp: hasAny(Object.values(TAG.wtp)),
    oht1: hasAny(Object.values(TAG.oht(1))),
    oht2: hasAny(Object.values(TAG.oht(2))),
    oht3: hasAny(Object.values(TAG.oht(3))),
  };
}

/**
 * Builds the Garud payload containing only stations that have fresh telemetry.
 * Returns payload: null when all 5 stations are offline.
 */
export function buildGarudPayload(
  cfg: GisConfig,
  latest: Map<string, Pick<FreshReading, "value" | "timestamp">>,
  nowDate: Date = new Date(),
): { payload: Record<string, unknown> | null; liveStations: StationLiveness } {
  const liveStations = getStationLiveness(latest);
  const anyLive =
    liveStations.intake ||
    liveStations.wtp ||
    liveStations.oht1 ||
    liveStations.oht2 ||
    liveStations.oht3;

  if (!anyLive) {
    return { payload: null, liveStations };
  }

  const v = (id: string) => latest.get(id)?.value;
  const nowIst = toIstString(nowDate);

  const payload: Record<string, unknown> = {
    auth: { token: cfg.api_token, vendorKey: cfg.vendor_key },
  };

  if (liveStations.intake) {
    payload.intake = {
      intakWell_Device_id: cfg.intake_device_id,
      intakeWellLevel_mtr: num(v(TAG.intake.lt)),
      outletFlow_mld: mld(v(TAG.intake.flow)),
      powerConsumption_Monthly_watt: 0,
      powerFactor_Live_watt: 0,
      headerDesignPressure: 3.0,
      headerActualPressure: num(v(TAG.intake.pt)),
      recordDateTime: nowIst,
    };
    payload.intakePumps = [
      { pumpNumber: 1, ratedPressure: 5.0, actualPressure: num(v(TAG.intake.pt)) },
    ];
  }

  const liveOhtNumbers = ([1, 2, 3] as const).filter(
    (n) => liveStations[`oht${n}` as keyof StationLiveness],
  );
  const liveOhts = liveOhtNumbers.map((n) => {
    const t = TAG.oht(n);
    const id = cfg[`oht${n}_device_id`];
    return {
      ohT_Device_id: id,
      inletFlow_mld: mld(v(t.flow)),
      waterLevel_mld: num(v(t.lt)),
      residualChlorine: 0,
      inletPressure: num(v(t.pt)),
      recordDateTime: nowIst,
    };
  });

  if (liveStations.wtp || liveOhts.length > 0) {
    const wtpUnit: Record<string, unknown> = {};
    if (liveStations.wtp) {
      wtpUnit.wtp = {
        wtP_Device_id: cfg.wtp_device_id,
        inletFlow_mld: mld(v(TAG.wtp.inFlow)),
        outletFlow_mld: mld(v(TAG.wtp.outFlow)),
        backwashLevel: num(v(TAG.wtp.bw)),
        cwrLevel: num(v(TAG.wtp.cwr)),
        powerConsumption_Monthly_watt: 0,
        powerFactor_Live_watt: 0,
        rawPh: num(v(TAG.wtp.rawPh)),
        rawTurbidity: num(v(TAG.wtp.rawTr)),
        treatedPh: num(v(TAG.wtp.trPh)),
        chlorine: num(v(TAG.wtp.cl)),
        treatedTurbidity: num(v(TAG.wtp.trTr)),
        headerDesignPressure: 4.0,
        headerActualPressure: num(v(TAG.wtp.header)),
        recordDateTime: nowIst,
      };
    }
    wtpUnit.pumps = [];
    wtpUnit.ohts = liveOhts;
    payload.wtpUnits = [wtpUnit];
  }

  return { payload, liveStations };
}
