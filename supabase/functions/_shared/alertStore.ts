import type { SupabaseClient } from "@supabase/supabase-js";
import { alertConfig } from "./alertConfig.ts";
import {
  emptyStationEvidence,
  recordObservation,
  type StationEvidence,
  type StationObservation,
} from "./alertEvidence.ts";
import type { SiteState } from "./alertEngine.ts";

type History = {
  lastActiveAt: number | null;
  readings: Record<string, number>;
};
type CollectorResult = { lastAttemptAt: number; lastResult: "ok" | "error" };
type AlertRow = {
  station_id: string;
  created_at: string;
  version: number;
  history: History | null;
  evidence: StationEvidence | null;
  state: SiteState | null;
  collector: SiteState["collector"] | null;
  retry_at: string | null;
  last_digest_attempt: string | null;
};

export const SITE_ROW = "@site";
const stationIds = [SITE_ROW, ...alertConfig.stations.map(({ id }) => id)];

export async function readAlertRows(
  database: SupabaseClient,
  signal = AbortSignal.timeout(4_000),
) {
  async function read() {
    const { data, error } = await database.from("scada_alert_state")
      .select(
        "station_id,created_at,version,history,evidence,state,collector,retry_at,last_digest_attempt",
      )
      .in("station_id", stationIds)
      .abortSignal(signal);
    if (error) throw new Error("Failed to read SCADA alert state");
    return new Map((data as AlertRow[]).map((row) => [row.station_id, row]));
  }

  const rows = await read();
  if (rows.size === stationIds.length) return rows;
  const stationTags = Object.fromEntries(
    alertConfig.stations.map(({ id, section, tags }) => [
      id,
      { section, tags: Object.keys(tags) },
    ]),
  );
  const { error } = await database.rpc("scada_alert_bootstrap", {
    station_tags: stationTags,
  }).abortSignal(signal);
  if (error) throw new Error("Failed to initialize SCADA alert state");
  return await read();
}

export function stationEvidence(row?: AlertRow): StationEvidence {
  return row?.evidence ?? emptyStationEvidence(row?.history ?? undefined);
}

export async function storeAlertObservations(
  database: SupabaseClient,
  observations: StationObservation[],
  collector: CollectorResult,
) {
  const signal = AbortSignal.timeout(4_000);
  let pending = alertConfig.stations.filter(({ id }) =>
    observations.some((item) => item.stationId === id)
  );
  let heartbeat: CollectorResult | null = collector;

  for (let attempt = 0; attempt < 3; attempt++) {
    const rows = await readAlertRows(database, signal);
    const updates = pending.flatMap((station) => {
      const row = rows.get(station.id);
      if (!row) throw new Error("SCADA alert station state is missing");
      const previous = stationEvidence(row);
      let evidence = previous;
      for (const observation of observations) {
        if (observation.stationId === station.id) {
          evidence = recordObservation(
            station,
            alertConfig.settings,
            evidence,
            observation,
          );
        }
      }
      return evidence === previous
        ? []
        : [{ station_id: station.id, version: row.version, evidence }];
    });
    if (updates.length === 0 && !heartbeat) return;

    const { data, error } = await database.rpc("scada_alert_write_evidence", {
      updates,
      latest_collector: heartbeat,
    }).abortSignal(signal);
    if (error) throw new Error("Failed to record SCADA alert evidence");
    heartbeat = null;

    const stored = new Set(data as string[]);
    const conflicts = new Set(
      updates.filter(({ station_id }) => !stored.has(station_id)).map((
        { station_id },
      ) => station_id),
    );
    if (conflicts.size === 0) return;
    pending = pending.filter(({ id }) => conflicts.has(id));
  }
  throw new Error("SCADA alert station evidence changed during capture");
}
