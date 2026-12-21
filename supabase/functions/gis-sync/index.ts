// MPGARUD SCADA-to-GIS Telemetry sync (Version 1.0)
// Pushes latest sensor values for Intake + WTP + 3 OHTs to MP Urban GIS portal.
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.0";
import {
  buildGarudPayload,
  collectFreshReadings,
  MAX_READING_AGE_MS,
  shouldRetryIncompleteSync,
  TAG,
  type FreshReading,
  type HistorianRow,
  type StationLiveness,
} from "./payload.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-cron-key",
  "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
};

const CRON_SECRET_TTL_MS = 5 * 60 * 1000;
const PAGE_SIZE = 1000;

// Cache the cron secret briefly across warm invocations to avoid extra DB reads while picking up rotations.
let cachedCronSecret: { value: string; expiresAt: number } | null = null;
async function getCronSecret(client: ReturnType<typeof createClient>): Promise<string | null> {
  if (cachedCronSecret && Date.now() < cachedCronSecret.expiresAt) {
    return cachedCronSecret.value;
  }
  const { data, error } = await client
    .from("gis_config")
    .select("cron_secret")
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error || !data?.cron_secret) {
    console.error("getCronSecret failed:", error?.message);
    cachedCronSecret = null;
    return null;
  }
  const secret = data.cron_secret as string;
  cachedCronSecret = { value: secret, expiresAt: Date.now() + CRON_SECRET_TTL_MS };
  return secret;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });

  const started = Date.now();
  const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
  const supabaseAnonKey = Deno.env.get("SUPABASE_ANON_KEY")!;

  // Service-role client for reading credentials, vault, and writing audit log
  const supabase = createClient(
    supabaseUrl,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  );

  // --- AuthN/AuthZ ---
  // Allow either: (a) signed-in user (browser trigger) OR
  // (b) internal pg_cron call carrying the shared secret in x-cron-key header.
  const cronKey = req.headers.get("x-cron-key");
  const expectedCronKey = await getCronSecret(supabase);
  const isCron = !!cronKey && !!expectedCronKey && cronKey === expectedCronKey;
  console.log("auth-check", {
    hasCronKey: !!cronKey,
    hasExpected: !!expectedCronKey,
    expectedLen: expectedCronKey?.length ?? 0,
    cronKeyLen: cronKey?.length ?? 0,
    isCron,
  });

  if (!isCron) {
    const authHeader = req.headers.get("Authorization");
    if (!authHeader?.startsWith("Bearer ")) {
      return new Response(JSON.stringify({ error: "Unauthorized" }), {
        status: 401, headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }
    const userClient = createClient(supabaseUrl, supabaseAnonKey, {
      global: { headers: { Authorization: authHeader } },
    });
    const { data: { user }, error: userErr } = await userClient.auth.getUser();
    if (userErr || !user) {
      return new Response(JSON.stringify({ error: "Unauthorized" }), {
        status: 401, headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }
  }

  let mode: string | undefined;
  try {
    const rawBody = await req.text();
    if (rawBody) {
      const parsed = JSON.parse(rawBody);
      if (parsed && typeof parsed.mode === "string") mode = parsed.mode;
    }
  } catch { /* ignore empty or non-JSON bodies */ }

  let endpoint = "";
  let requestPayload: Record<string, unknown> | null = null;
  let sanitisedPayload: Record<string, unknown> | null = null;
  let responseStatus: number | null = null;
  let responseBody = "";
  let success = false;
  let skipped = false;
  let liveStations: StationLiveness | null = null;
  let errorMessage: string | null = null;

  try {
    const now = new Date();
    const nowMs = now.getTime();
    let prevSuccessLog: { triggered_at: string; live_stations: StationLiveness | null } | null = null;

    if (mode === "retry_if_incomplete") {
      const hourStart = new Date(now);
      hourStart.setUTCMinutes(0, 0, 0);
      const { data: prevLog, error: prevErr } = await supabase
        .from("gis_sync_logs")
        .select("triggered_at, live_stations")
        .eq("success", true)
        .gte("triggered_at", hourStart.toISOString())
        .order("triggered_at", { ascending: false })
        .limit(1)
        .maybeSingle();
      if (prevErr) throw new Error(`gis_sync_logs lookup: ${prevErr.message}`);

      if (prevLog?.live_stations) {
        const prevLive = prevLog.live_stations as StationLiveness;
        const allPrevLive = prevLive.intake && prevLive.wtp && prevLive.oht1 && prevLive.oht2 && prevLive.oht3;
        if (allPrevLive) {
          return new Response(JSON.stringify({
            success: true,
            skipped: true,
            reason: "already_complete_this_hour",
          }), { status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" } });
        }
        prevSuccessLog = { triggered_at: prevLog.triggered_at as string, live_stations: prevLive };
      }
    }

    // 1) Load GIS config
    const { data: cfg, error: cfgErr } = await supabase
      .from("gis_config").select("*")
      .order("created_at", { ascending: false }).limit(1).maybeSingle();
    if (cfgErr || !cfg) throw new Error(cfgErr?.message || "gis_config row missing");
    endpoint = cfg.base_url;

    // 2) Collect every needed tag id and fetch fresh readings within the 60-minute window
    const intakeIds = Object.values(TAG.intake);
    const wtpIds = Object.values(TAG.wtp);
    const ohtIds = [1, 2, 3].flatMap((n) => Object.values(TAG.oht(n)));
    const allIds = [...intakeIds, ...wtpIds, ...ohtIds];

    const cutoffIso = new Date(nowMs - MAX_READING_AGE_MS).toISOString();

    const latest = new Map<string, FreshReading>();
    for (let page = 0; page < 20; page++) {
      const from = page * PAGE_SIZE;
      const to = from + PAGE_SIZE - 1;
      const { data: rows, error: hErr } = await supabase
        .from("historian_logs")
        .select("tag_id, value, timestamp")
        .in("tag_id", allIds)
        .gte("timestamp", cutoffIso)
        .order("timestamp", { ascending: false })
        .order("id", { ascending: true })
        .range(from, to);
      if (hErr) throw new Error(`historian_logs: ${hErr.message}`);

      const batch = (rows ?? []) as HistorianRow[];
      const pageLatest = collectFreshReadings(batch, nowMs, MAX_READING_AGE_MS);
      for (const [tagId, reading] of pageLatest) {
        const existing = latest.get(tagId);
        if (!existing || reading.tsMs > existing.tsMs) {
          latest.set(tagId, reading);
        }
      }

      if (batch.length < PAGE_SIZE || latest.size >= allIds.length) {
        break;
      }
    }

    // 3) Build payload only for live stations
    const built = buildGarudPayload(cfg, latest, now);
    liveStations = built.liveStations;
    requestPayload = built.payload;

    if (mode === "retry_if_incomplete" && prevSuccessLog?.live_stations) {
      const lastSyncMs = Date.parse(prevSuccessLog.triggered_at);
      if (
        Number.isFinite(lastSyncMs) &&
        !shouldRetryIncompleteSync(prevSuccessLog.live_stations, liveStations, lastSyncMs, latest)
      ) {
        return new Response(JSON.stringify({
          success: true,
          skipped: true,
          reason: "no_new_station_data",
        }), { status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" } });
      }
    }

    if (!requestPayload) {
      skipped = true;
      success = true;
      responseStatus = null;
      responseBody = "skipped: all stations offline";
      errorMessage = "Skipped Garud sync: all stations offline (no fresh readings within 60 min)";
    } else {
      // 4) POST to government endpoint with 20s timeout
      const resp = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(requestPayload),
        signal: AbortSignal.timeout(20_000),
      });
      responseStatus = resp.status;
      responseBody = await resp.text();
      success = resp.ok;
      if (!resp.ok) errorMessage = `HTTP ${resp.status}`;
    }
  } catch (err) {
    errorMessage = err instanceof Error ? err.message : String(err);
    success = false;
  }

  const duration = Date.now() - started;

  // Build a credential-free copy of the payload for the audit log AND the HTTP response.
  if (requestPayload) {
    sanitisedPayload = { ...requestPayload, auth: "[REDACTED]" };
  }

  // 5) Audit log (always)
  try {
    const { error: logErr } = await supabase.from("gis_sync_logs").insert({
      endpoint, request_payload: sanitisedPayload, response_status: responseStatus,
      response_body: responseBody, success, error_message: errorMessage, duration_ms: duration,
      live_stations: liveStations,
    });
    if (logErr) console.error("gis_sync_logs insert failed:", logErr.message);
  } catch (err) {
    console.error("gis_sync_logs insert threw:", err instanceof Error ? err.message : String(err));
  }

  return new Response(JSON.stringify({
    success,
    skipped,
    live_stations: liveStations,
    proof: { endpoint, status: responseStatus, response: responseBody, duration_ms: duration },
    request_payload: sanitisedPayload,
    error: errorMessage,
  }), { status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" } });
});