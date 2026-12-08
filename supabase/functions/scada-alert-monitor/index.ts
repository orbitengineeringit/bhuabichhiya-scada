import { createClient } from "@supabase/supabase-js";
import { timingSafeEqual } from "node:crypto";
import { alertConfig } from "../_shared/alertConfig.ts";
import { postSlack } from "../_shared/alertDelivery.ts";
import {
  acknowledgeAlerts,
  createSiteState,
  parseRetryAfter,
  planAlerts,
} from "../_shared/alertEngine.ts";
import {
  readAlertRows,
  SITE_ROW,
  stationEvidence,
} from "../_shared/alertStore.ts";

function authorized(request: Request) {
  const secret = Deno.env.get("ALERT_CRON_SECRET");
  const supplied = request.headers.get("x-alert-cron-secret");
  if (
    !secret || !/^[0-9a-f]{32,}$/i.test(secret) || !supplied ||
    supplied.length !== secret.length
  ) return false;
  const encode = new TextEncoder();
  const providedBytes = encode.encode(supplied);
  return providedBytes.length === supplied.length &&
    timingSafeEqual(encode.encode(secret), providedBytes);
}

function slackWebhook(): string | null {
  const raw = Deno.env.get(["SLACK", "ALERT", "WEBHOOK", "URL"].join("_"));
  if (!raw) return null;
  try {
    const url = new URL(raw);
    return url.origin === "https://hooks.slack.com" && !url.username &&
        !url.password &&
        url.pathname.startsWith("/services/") && !url.search && !url.hash
      ? url.href
      : null;
  } catch {
    return null;
  }
}

Deno.serve(async (request) => {
  if (request.method !== "POST") {
    return Response.json({ error: "Method not allowed" }, { status: 405 });
  }
  if (!authorized(request)) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }

  let action: unknown;
  try {
    const raw = await request.text();
    action = raw ? (JSON.parse(raw)?.action ?? "sweep") : "sweep";
  } catch {
    return Response.json({ error: "Invalid request body" }, { status: 400 });
  }
  if (action !== "sweep" && action !== "dry-run" && action !== "test") {
    return Response.json({ error: "Invalid action" }, { status: 400 });
  }

  try {
    const url = Deno.env.get("SUPABASE_URL");
    const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    if (!url || !key) throw new Error("SCADA alert database is unavailable");
    const database = createClient(url, key);
    const rows = await readAlertRows(database);
    const row = rows.get(SITE_ROW);
    if (!row) throw new Error("SCADA alert site state is missing");

    const now = Date.now();
    const site = {
      ...(row.state ?? createSiteState(Date.parse(row.created_at))),
      collector: row.collector ?? undefined,
      backoffUntil: row.retry_at ? Date.parse(row.retry_at) : undefined,
      lastDigestDate: row.last_digest_attempt ?? row.state?.lastDigestDate,
    };
    const evidence = Object.fromEntries(
      alertConfig.stations.map(({ id }) => [id, stationEvidence(rows.get(id))]),
    );
    const siteName = Deno.env.get("ALERT_SITE_NAME") || "Bhua Bicchiya";
    const offset = Deno.env.get("ALERT_DAILY_DIGEST_MINUTE_OFFSET");
    const digestMinute =
      offset && /^\d{1,2}$/.test(offset) && Number(offset) <= 30
        ? Number(offset)
        : 8;
    const plan = planAlerts(alertConfig, evidence, site, now, {
      siteName,
      digestMinute,
    });
    const isTest = action === "test";
    if (action === "dry-run" || Deno.env.get("ALERT_DRY_RUN") !== "false") {
      return Response.json({
        ok: true,
        dryRun: true,
        stationCount: alertConfig.stations.length,
        proposedEvents: plan.events,
      });
    }

    const text = isTest
      ? "[" + siteName + "] SCADA alert delivery test"
      : plan.text;
    if (!text) {
      return Response.json({ ok: true, delivered: false, eventCount: 0 });
    }
    const webhook = slackWebhook();
    if (!webhook) throw new Error("SCADA alert webhook is unavailable");
    const digest = plan.events.find(({ acknowledgement }) =>
      acknowledgement.type === "digest"
    )?.acknowledgement;
    const digestDate = !isTest && digest?.type === "digest"
      ? digest.date
      : null;

    const token = crypto.randomUUID();
    const { data: claim, error: claimError } = await database.rpc(
      "scada_alert_claim_delivery",
      {
        expected_version: row.version,
        token,
        sending_test: isTest,
        digest_date: digestDate,
      },
    ).abortSignal(AbortSignal.timeout(2_000));
    if (claimError) throw new Error("Failed to reserve an alert delivery");
    if (claim === "already_verified") {
      return Response.json({
        ok: true,
        alreadyVerified: true,
        slackStatus: 200,
      });
    }
    if (claim !== "claimed") {
      return Response.json({ ok: !isTest, delivered: false, reason: claim }, {
        status: isTest ? 409 : 200,
      });
    }

    const slack = await postSlack(webhook, text);
    const deliveredAt = Date.now();
    const delivered = slack.status === 200;
    // The collector heartbeat and backoff have their own database fields.
    const ack = delivered && !isTest
      ? acknowledgeAlerts(
        row.state ?? createSiteState(Date.parse(row.created_at)),
        plan.events,
        deliveredAt,
      )
      : null;
    const retryAt = slack.status === 429
      ? new Date(
        Math.min(
          parseRetryAfter(slack.retryAfter, deliveredAt),
          Date.UTC(9999, 11, 31),
        ),
      ).toISOString()
      : null;
    let saved = false;
    for (let attempt = 0; attempt < 2 && !saved; attempt++) {
      const { data, error } = await database.rpc(
        "scada_alert_finish_delivery",
        {
          token,
          delivery_status: slack.status,
          next_retry: retryAt,
          sent_test: isTest,
          delivered_state: ack,
          digest_date: digestDate,
        },
      ).abortSignal(AbortSignal.timeout(2_000));
      saved = data === true && !error;
    }
    if (!saved) {
      return Response.json({
        ok: false,
        delivered,
        slackStatus: slack.status,
        stateSaved: false,
      }, { status: 503 });
    }
    return Response.json(
      {
        ok: delivered,
        delivered,
        slackStatus: slack.status,
        eventCount: isTest ? 1 : plan.events.length,
      },
      { status: delivered ? 200 : 502 },
    );
  } catch {
    return Response.json({ error: "SCADA alert monitor could not complete" }, {
      status: 503,
    });
  }
});
