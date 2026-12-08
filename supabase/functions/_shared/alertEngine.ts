import {
  type AlertConfig,
  type AlertSettings,
  HOUR,
  isMuted,
  MINUTE,
  type StationConfig,
} from "./alertConfig.ts";
import {
  emptyStationEvidence,
  type FaultEvidence,
  isConfirmed,
  type StationEvidence,
} from "./alertEvidence.ts";

type Severity = "warning" | "critical";
type Outage = { from: number; severity: Severity; sentAt: number };

export type CollectorHealth = {
  lastAttemptAt: number;
  lastSuccessAt: number | null;
  lastResult: "ok" | "error";
};

export type SiteState = {
  startedAt: number;
  offline: Record<string, Outage>;
  faults: Record<string, Record<string, { since: number; reason: string }>>;
  frozen: Record<string, number>;
  flapping: Record<string, number>;
  collector?: CollectorHealth;
  collectorIncident?: Outage;
  lastDigestDate?: string;
  backoffUntil?: number;
};

type Acknowledgement =
  | { type: "offline"; from: Record<string, number>; severity: Severity }
  | { type: "recovery" }
  | { type: "fault"; faults: Record<string, FaultEvidence> }
  | { type: "frozen" | "flapping"; since: number }
  | { type: "collector-offline"; from: number; severity: Severity }
  | { type: "collector-recovered" }
  | { type: "digest"; date: string };

export type AlertEvent = {
  kind:
    | "offline-warning"
    | "offline-critical"
    | "offline-reminder"
    | "collector-offline"
    | "collector-recovered"
    | "recovery"
    | "sensor-fault"
    | "link-frozen"
    | "flapping"
    | "digest";
  stationIds: string[];
  text: string;
  acknowledgement: Acknowledgement;
};

type StationHealth = {
  config: StationConfig;
  evidence: StationEvidence;
  offline: boolean;
  offlineFrom: number;
  stable: boolean;
  flapSince: number | null;
  link: { since: number; reason: string } | null;
  faults: Record<string, FaultEvidence>;
};

export function createSiteState(startedAt: number): SiteState {
  return { startedAt, offline: {}, faults: {}, frozen: {}, flapping: {} };
}

export function parseRetryAfter(
  retryAfter: string | null,
  now: number,
): number {
  const value = retryAfter?.trim();
  if (value && /^\d+$/.test(value)) {
    const seconds = Number(value);
    // Use bounded valid JavaScript timestamps even for oversized headers.
    return Math.min(now + seconds * 1000, 8_640_000_000_000_000);
  }
  const date = value ? Date.parse(value) : NaN;
  return Number.isFinite(date) && date > now ? date : now + 5 * MINUTE;
}

const months = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];
const digits = (value: number) => String(value).padStart(2, "0");
const ist = (at: number) => new Date(at + 5.5 * HOUR);

export function formatIstTime(at: number): string {
  const local = ist(at);
  const hour = local.getUTCHours();
  return `${digits(local.getUTCDate())}-${
    months[local.getUTCMonth()]
  }-${local.getUTCFullYear()} ` +
    `${digits(hour % 12 || 12)}:${digits(local.getUTCMinutes())} ${
      hour < 12 ? "AM" : "PM"
    } IST`;
}

function duration(from: number, to: number): string {
  const seconds = Math.max(0, Math.floor((to - from) / 1000));
  return [
    [Math.floor(seconds / 86_400), "d"],
    [Math.floor(seconds % 86_400 / 3600), "h"],
    [Math.floor(seconds % 3600 / 60), "m"],
    [seconds % 60, "s"],
  ].filter(([value]) => value !== 0).map(([value, unit]) => `${value}${unit}`)
    .join(" ") || "0s";
}

function stationHealth(
  config: StationConfig,
  evidence: StationEvidence,
  site: SiteState,
  settings: AlertSettings,
  now: number,
): StationHealth {
  const grace = settings.offlineGraceMinutes * MINUTE;
  const live = evidence.lastLiveAt;
  const offline = live === null || now - live >= grace;
  const offlineFrom = Math.min(
    live ?? evidence.lastActiveAt ?? site.startedAt,
    now,
  );
  const onlineSince = evidence.onlineSince ?? now;
  const maxGap = settings.maxObservationGapMinutes * MINUTE;
  const stable = !offline && live !== null && now - live <= maxGap &&
    live - onlineSince >= settings.recoveryStableMinutes * MINUTE;
  const window = settings.flapWindowMinutes * MINUTE;
  const edges = offline && live !== null
    ? [...evidence.transitions, live + grace]
    : evidence.transitions;
  const recentEdges = edges.filter((edge) => now - edge <= window);
  const flapSince = recentEdges.length >= settings.flapTransitions
    ? evidence.flapSince ?? recentEdges[0]
    : null;
  const faults: Record<string, FaultEvidence> = {};
  let link: StationHealth["link"] = null;
  if (!offline && !isMuted(config.mutedUntil, now)) {
    for (const [key, fault] of Object.entries(evidence.faults)) {
      const rule = config.tags[key] ?? config.pumps[key];
      if (
        rule && rule.mode !== "intentionally_off" &&
        !isMuted(rule.mutedUntil, now) &&
        now - fault.at <= maxGap && fault.since >= onlineSince &&
        isConfirmed(fault, settings)
      ) {
        faults[key] = fault;
      }
    }
    if (
      evidence.zero && now - evidence.zero.at <= maxGap &&
      isConfirmed(evidence.zero, settings)
    ) {
      link = {
        since: evidence.zero.since,
        reason:
          "All monitored analog instruments reported zero in consecutive sets.",
      };
    } else if (
      evidence.frozen && now - evidence.frozen.at <= maxGap &&
      evidence.frozen.at - evidence.frozen.since >= settings.freezeHours * HOUR
    ) {
      link = {
        since: evidence.frozen.since,
        reason: `Process payload unchanged for ${
          duration(evidence.frozen.since, evidence.frozen.at)
        } while MQTT packets continued.`,
      };
    }
  }
  return {
    config,
    evidence,
    offline,
    offlineFrom,
    stable,
    flapSince,
    link,
    faults,
  };
}

function due(
  from: number,
  notice: Outage | undefined,
  now: number,
  settings: AlertSettings,
): "offline-warning" | "offline-critical" | "offline-reminder" | null {
  const elapsed = now - from;
  const current = notice?.from === from ? notice : undefined;
  if (elapsed >= settings.criticalMinutes * MINUTE) {
    if (current?.severity !== "critical") return "offline-critical";
    if (now - current.sentAt >= settings.criticalReminderMinutes * MINUTE) {
      return "offline-reminder";
    }
  }
  if (elapsed >= settings.warningMinutes * MINUTE && !current) {
    return "offline-warning";
  }
  return null;
}

function title(
  siteName: string,
  station: string,
  message: string,
  now: number,
): string {
  return `[${siteName} | ${station}] ${message} · ${formatIstTime(now)}`;
}

function lastActive(station: StationHealth): string {
  const at = station.evidence.lastActiveAt;
  return at === null ? "Unavailable" : formatIstTime(at);
}

function offlineAlert(
  stations: StationHealth[],
  kind: "offline-warning" | "offline-critical" | "offline-reminder",
  siteName: string,
  now: number,
  siteWide: boolean,
): AlertEvent {
  const warning = kind === "offline-warning";
  const wording = warning
    ? "⚠️ OFFLINE WARNING"
    : kind === "offline-critical"
    ? "🔴 CRITICAL OFFLINE"
    : "🔴 CRITICAL OFFLINE REMINDER";
  const first = stations[0];
  const details = siteWide
    ? "Possible MQTT broker, collector, site-wide power, or network outage."
    : `Isolated Station Issue: Check SIM Recharge / RTU Power / Signal at ${first.config.name}.\n` +
      (warning
        ? "Probable cause: power cut, temporary 4G signal drop, or RTU reboot."
        : "Probable cause: expired recharge, failed SIM, prolonged power loss, or RTU hardware failure.");
  const lines = stations.map((station) =>
    `${siteWide ? `${station.config.name} · ` : ""}Last active: ${
      lastActive(station)
    } · Offline for ${duration(station.offlineFrom, now)}`
  );
  return {
    kind,
    stationIds: stations.map((station) => station.config.id),
    text: [
      title(
        siteName,
        siteWide ? "All stations" : first.config.name,
        wording,
        now,
      ),
      details,
      ...lines,
    ].join("\n"),
    acknowledgement: {
      type: "offline",
      from: Object.fromEntries(
        stations.map((station) => [station.config.id, station.offlineFrom]),
      ),
      severity: warning ? "warning" : "critical",
    },
  };
}

function collectorAlerts(
  site: SiteState,
  settings: AlertSettings,
  now: number,
  siteName: string,
  stations: StationHealth[],
): { blocked: boolean; event?: AlertEvent } {
  if (!site.collector) return { blocked: false };
  const { lastAttemptAt, lastSuccessAt, lastResult } = site.collector;
  const from = Math.min(lastSuccessAt ?? site.startedAt, now);
  const stale = now - lastAttemptAt >= settings.offlineGraceMinutes * MINUTE;
  if (lastResult === "error" || stale) {
    const kind = due(from, site.collectorIncident, now, settings);
    const reason = stale
      ? "No recent collector heartbeat."
      : "The collector reported a broker or ingestion failure.";
    const severity = kind === "offline-warning" ? "warning" : "critical";
    return {
      blocked: true,
      event: kind
        ? {
          kind: "collector-offline",
          stationIds: stations.map((station) => station.config.id),
          text: [
            title(
              siteName,
              "All stations",
              severity === "warning"
                ? "⚠️ OFFLINE WARNING (COLLECTOR / BROKER)"
                : kind === "offline-critical"
                ? "🔴 CRITICAL OFFLINE (COLLECTOR / BROKER)"
                : "🔴 CRITICAL OFFLINE REMINDER (COLLECTOR / BROKER)",
              now,
            ),
            `${reason} Possible MQTT broker, collector, site-wide power, or network outage.`,
            ...stations.map((station) =>
              `${station.config.name} · Last active: ${lastActive(station)}`
            ),
          ].join("\n"),
          acknowledgement: { type: "collector-offline", from, severity },
        }
        : undefined,
    };
  }
  return {
    blocked: false,
    event: site.collectorIncident && lastSuccessAt !== null
      ? {
        kind: "collector-recovered",
        stationIds: [],
        text: title(siteName, "Collector", "✅ BROKER COLLECTION RESUMED", now),
        acknowledgement: { type: "collector-recovered" },
      }
      : undefined,
  };
}

function recoveryHealth(station: StationHealth, now: number): string {
  if (station.link) return "Telemetry receiving with PLC / RS485 link fault.";
  const faults = Object.keys(station.faults);
  if (faults.length) {
    return `Telemetry receiving with field faults: ${
      faults.map((key) => faultLabel(station.config, key)).join(", ")
    }.`;
  }
  const monitored = Object.entries(station.config.tags)
    .filter(([, tag]) =>
      tag.mode !== "intentionally_off" && !isMuted(tag.mutedUntil, now)
    );
  const observed = monitored.filter(([key]) => {
    const sample = station.evidence.samples[key];
    return sample && sample.value !== null &&
      sample.at >= (station.evidence.onlineSince ?? Infinity);
  });
  const observationStatus = observed.length === monitored.length
    ? "Telemetry receiving. No confirmed field faults."
    : `Telemetry receiving. No confirmed field faults across ${observed.length}/${monitored.length} monitored readings since return.`;
  const pumpStates = Object.values(station.config.pumps)
    .filter((pump) =>
      pump.mode !== "intentionally_off" && !isMuted(pump.mutedUntil, now)
    )
    .map((pump) => {
      const key = pump.type === "pt_driven" ? pump.pressureTag : pump.runTag;
      const sample = station.evidence.samples[key];
      if (
        !sample || sample.value === null ||
        sample.at < (station.evidence.onlineSince ?? Infinity)
      ) {
        return `${pump.label} unknown`;
      }
      const running = pump.type === "pt_driven"
        ? sample.value > pump.runningAbove
        : sample.value === 1;
      return `${pump.label} ${running ? "running" : "off"}${
        pump.type === "pt_driven" ? " (PT inferred)" : ""
      }`;
    });
  return [observationStatus, ...pumpStates].join(" · ");
}

function faultLabel(config: StationConfig, key: string): string {
  return config.tags[key]?.label ?? config.pumps[key]?.label ?? key;
}

function stationEvents(
  station: StationHealth,
  site: SiteState,
  siteName: string,
  now: number,
): AlertEvent[] {
  const { config, evidence } = station;
  const id = config.id;
  const events: AlertEvent[] = [];
  if (isMuted(config.mutedUntil, now)) return events;
  if (station.flapSince !== null && site.flapping[id] !== station.flapSince) {
    events.push({
      kind: "flapping",
      stationIds: [id],
      text: title(
        siteName,
        config.name,
        "⚡ UNSTABLE POWER / WEAK 4G SIGNAL (SIM Recharge OK)",
        now,
      ) +
        "\nLive packets have returned between outages. Check RTU power and cellular signal.",
      acknowledgement: { type: "flapping", since: station.flapSince },
    });
  }
  const notice = site.offline[id];
  if (notice && station.stable && station.flapSince === null) {
    const outage = evidence.lastOutage;
    const resumed = outage && outage.from >= notice.from
      ? outage.resumedAt
      : evidence.firstLiveAt !== null && evidence.firstLiveAt > notice.from
      ? evidence.firstLiveAt
      : evidence.onlineSince ?? now;
    events.push({
      kind: "recovery",
      stationIds: [id],
      text: title(siteName, config.name, "✅ BACK ONLINE", now) +
        `\nDowntime: ${duration(notice.from, resumed)} · First live packet: ${
          formatIstTime(resumed)
        }\n` +
        recoveryHealth(station, now),
      acknowledgement: { type: "recovery" },
    });
  }
  if (station.link && site.frozen[id] !== station.link.since) {
    events.push({
      kind: "link-frozen",
      stationIds: [id],
      text: title(
        siteName,
        config.name,
        "🟠 PLC / RS485 LINK FROZEN (RTU & SIM Online)",
        now,
      ) +
        `\n${station.link.reason}`,
      acknowledgement: { type: "frozen", since: station.link.since },
    });
  }
  const changes = Object.fromEntries(
    Object.entries(station.faults).filter(([key, fault]) => {
      const notified = site.faults[id]?.[key];
      return notified?.since !== fault.since ||
        notified?.reason !== fault.reason;
    }),
  );
  if (Object.keys(changes).length) {
    const details = Object.entries(changes).map(([key, fault]) =>
      `• ${faultLabel(config, key)}: ${fault.reason}`
    );
    events.push({
      kind: "sensor-fault",
      stationIds: [id],
      text: [
        title(
          siteName,
          config.name,
          "🟠 FIELD / SENSOR FAULT (RTU & SIM Online — Data Receiving)",
          now,
        ),
        ...details,
      ].join("\n"),
      acknowledgement: { type: "fault", faults: changes },
    });
  }
  return events;
}

function dailyDigest(
  stations: StationHealth[],
  site: SiteState,
  siteName: string,
  now: number,
  startMinute: number,
  endMinute: number,
): AlertEvent | null {
  const local = ist(now);
  const minute = local.getUTCMinutes();
  const date = local.toISOString().slice(0, 10);
  if (
    local.getUTCHours() !== 9 || minute < startMinute || minute > endMinute ||
    site.lastDigestDate === date
  ) {
    return null;
  }
  const offline = stations.filter((station) => station.offline);
  const issues = stations.filter((station) =>
    !station.offline &&
    (station.link || station.flapSince !== null ||
      Object.keys(station.faults).length)
  );
  return {
    kind: "digest",
    stationIds: stations.map((station) => station.config.id),
    text: [
      title(siteName, "All stations", "DAILY SCADA HEALTH", now),
      `Online: ${
        stations.length - offline.length
      }/${stations.length} · Offline: ${offline.length}`,
      `Offline units: ${
        offline.map((station) => station.config.name).join(", ") || "None"
      }`,
      `Online units with field or signal issues: ${
        issues.map((station) => station.config.name).join(", ") || "None"
      }`,
    ].join("\n"),
    acknowledgement: { type: "digest", date },
  };
}

export function planAlerts(
  config: AlertConfig,
  evidence: Record<string, StationEvidence>,
  site: SiteState,
  now: number,
  options?: { siteName?: string; digestMinute?: number },
): { events: AlertEvent[]; text: string | null } {
  const { settings } = config;
  if (
    now < (site.backoffUntil ?? 0) ||
    now - site.startedAt < settings.startupWarmupMinutes * MINUTE
  ) {
    return { events: [], text: null };
  }
  const siteName = options?.siteName ?? config.siteName;
  const stations = config.stations.map((station) =>
    stationHealth(
      station,
      evidence[station.id] ?? emptyStationEvidence(),
      site,
      settings,
      now,
    )
  );
  const events: AlertEvent[] = [];
  const collector = collectorAlerts(site, settings, now, siteName, stations);
  if (collector.event) events.push(collector.event);
  if (!collector.blocked) {
    const watched = stations.filter((station) =>
      !isMuted(station.config.mutedUntil, now)
    );
    const allOffline = watched.length > 0 &&
      stations.every((station) => station.offline);
    const peerReceiving = stations.some(({ evidence }) =>
      evidence.lastLiveAt !== null &&
      now - evidence.lastLiveAt <= settings.maxObservationGapMinutes * MINUTE
    );
    if (allOffline) {
      // Qualify the entire outage at the age of the most recently seen station.
      const latest = Math.max(...watched.map((station) => station.offlineFrom));
      const anyCritical = now - latest >= settings.criticalMinutes * MINUTE;
      const changes = watched.map((station) =>
        due(station.offlineFrom, site.offline[station.config.id], now, settings)
      );
      if (anyCritical && changes.includes("offline-critical")) {
        events.push(
          offlineAlert(watched, "offline-critical", siteName, now, true),
        );
      } else if (anyCritical && changes.includes("offline-reminder")) {
        events.push(
          offlineAlert(watched, "offline-reminder", siteName, now, true),
        );
      } else if (
        now - latest >= settings.warningMinutes * MINUTE &&
        changes.some(Boolean)
      ) {
        const newlyOffline = watched.some((station) =>
          site.offline[station.config.id]?.from !== station.offlineFrom
        );
        if (newlyOffline) {
          events.push(
            offlineAlert(watched, "offline-warning", siteName, now, true),
          );
        }
      }
    } else {
      for (const station of watched) {
        if (station.offline && station.flapSince === null && peerReceiving) {
          const kind = due(
            station.offlineFrom,
            site.offline[station.config.id],
            now,
            settings,
          );
          if (kind) {
            events.push(offlineAlert([station], kind, siteName, now, false));
          }
        }
        events.push(...stationEvents(station, site, siteName, now));
      }
    }
  }
  const digest = dailyDigest(
    stations,
    site,
    siteName,
    now,
    options?.digestMinute ?? settings.digestMinute,
    settings.digestWindowEndMinute,
  );
  if (digest) events.push(digest);
  return {
    events,
    text: events.length ? events.map((event) => event.text).join("\n\n") : null,
  };
}

export function acknowledgeAlerts(
  site: SiteState,
  events: AlertEvent[],
  at: number,
): SiteState {
  const next: SiteState = {
    ...site,
    offline: { ...site.offline },
    faults: { ...site.faults },
    frozen: { ...site.frozen },
    flapping: { ...site.flapping },
  };
  for (const event of events) {
    const station = event.stationIds[0];
    const ack = event.acknowledgement;
    switch (ack.type) {
      case "offline":
        for (const [id, from] of Object.entries(ack.from)) {
          const previous = next.offline[id];
          if (
            previous?.from !== from || previous.severity !== "critical" ||
            ack.severity === "critical"
          ) {
            next.offline[id] = { from, severity: ack.severity, sentAt: at };
          }
        }
        break;
      case "recovery":
        delete next.offline[station];
        break;
      case "fault":
        next.faults[station] = {
          ...next.faults[station],
          ...Object.fromEntries(
            Object.entries(ack.faults).map((
              [key, { since, reason }],
            ) => [key, { since, reason }]),
          ),
        };
        break;
      case "frozen":
        next.frozen[station] = ack.since;
        break;
      case "flapping":
        next.flapping[station] = ack.since;
        break;
      case "collector-offline":
        next.collectorIncident = {
          from: ack.from,
          severity: ack.severity,
          sentAt: at,
        };
        break;
      case "collector-recovered":
        delete next.collectorIncident;
        break;
      case "digest":
        next.lastDigestDate = ack.date;
        break;
    }
  }
  return next;
}
