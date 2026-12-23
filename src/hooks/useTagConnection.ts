import { useEffect, useState } from 'react';
import type { TagData } from '@/contexts/ScadaContext';

/**
 * Single source of truth for sensor status indicator state across the dashboard.
 *
 * Returns one of:
 *  - 'connected' : Telemetry has been received and value is non-zero.
 *  - 'inactive'  : Telemetry has been received and value is exactly 0.0.
 *  - 'no-data'   : No telemetry has ever been received yet.
 */
export type ConnectionState = 'connected' | 'no-data' | 'inactive';

export const HOME_LIVE_WINDOW_MS = 60 * 60_000; // 1 hour (3600s)
export const DEFAULT_OFFLINE_AFTER_MS = 45 * 60_000;

const MIN_VALID_INTERVAL_MS = 5_000;
const MAX_VALID_INTERVAL_MS = 15 * 60_000;
const MIN_ADAPTIVE_OFFLINE_MS = 15 * 60_000;
const MAX_ADAPTIVE_OFFLINE_MS = 45 * 60_000;
const MAX_INTERVAL_SAMPLES = 6;
const CONSERVATIVE_WINDOW_SIZE = 4;

export interface ConnectionThresholds {
  offlineAfterMs: number;
  observedIntervalMs: number | null;
}

export interface SectionConnectionSummary {
  liveCount: number;
  offlineCount: number;
  state: 'live' | 'offline';
  latestDataTime?: Date;
}

export interface HomeUnitLiveStatus {
  isLive: boolean;
  intakeLive: boolean;
  wtpLive: boolean;
  ohtLive: boolean;
  latestDataTime?: Date;
}

interface StationCadenceState {
  lastPacketAt: number;
  intervals: number[];
}

const stationCadence = new Map<string, StationCadenceState>();

const clamp = (value: number, min: number, max: number): number =>
  Math.min(max, Math.max(min, value));

/**
 * Normalize a station key from section + optional subsection.
 * Returns one of 'intake', 'wtp', 'oht:OHT-1', 'oht:OHT-2', 'oht:OHT-3', etc.
 */
export const getStationKey = (section?: string | null, subsection?: string | null): string => {
  const normalizedSection = section?.trim().toLowerCase();
  if (!normalizedSection) return 'unknown';
  if (normalizedSection === 'intake') return 'intake';
  // WTP sensors share a single RTU topic even when tagged with 'inlet'/'outlet' subsection metadata
  if (normalizedSection === 'wtp') return 'wtp';
  if (normalizedSection === 'oht') {
    const sub = subsection?.trim();
    if (!sub) return 'oht';
    const match = sub.match(/^OHT-?(\d+)$/i);
    return match ? `oht:OHT-${match[1]}` : `oht:${sub}`;
  }
  const sub = subsection?.trim();
  return sub ? `${normalizedSection}:${sub}` : normalizedSection;
};

/** Derive canonical station key from a TagData record. */
export const getTagStationKey = (tag?: TagData | null): string => {
  if (!tag) return 'unknown';
  if (tag.section) {
    if (tag.section === 'oht' && !tag.subsection && tag.id) {
      const ohtMatch = tag.id.match(/^OHT(\d+)-/i);
      if (ohtMatch) return `oht:OHT-${ohtMatch[1]}`;
    }
    return getStationKey(tag.section, tag.subsection);
  }
  if (tag.id) {
    if (/^INT-/i.test(tag.id)) return 'intake';
    if (/^WTP-/i.test(tag.id)) return 'wtp';
    const ohtMatch = tag.id.match(/^OHT(\d+)-/i);
    if (ohtMatch) return `oht:OHT-${ohtMatch[1]}`;
  }
  return 'unknown';
};

/**
 * Record arrival of a valid live MQTT telemetry packet for a station so adaptive
 * stale/offline thresholds follow each RTU's actual publish cadence.
 */
export const recordStationPacket = (stationKey: string, atMs: number = Date.now()): void => {
  if (!stationKey || stationKey === 'unknown' || !Number.isFinite(atMs)) return;

  const existing = stationCadence.get(stationKey);
  if (!existing) {
    stationCadence.set(stationKey, { lastPacketAt: atMs, intervals: [] });
    return;
  }

  const delta = atMs - existing.lastPacketAt;
  if (delta < MIN_VALID_INTERVAL_MS) {
    // Ignore out-of-order timestamps and burst duplicates (< 5s)
    return;
  }

  existing.lastPacketAt = atMs;

  if (delta > MAX_VALID_INTERVAL_MS) {
    // Outage-recovery gap (> 15m): re-anchor without distorting steady cadence
    return;
  }

  existing.intervals.push(delta);
  if (existing.intervals.length > MAX_INTERVAL_SAMPLES) {
    existing.intervals.shift();
  }
};

/** Reset recorded cadence state (primarily for unit tests). */
export const resetStationCadence = (stationKey?: string): void => {
  if (stationKey) {
    stationCadence.delete(stationKey);
  } else {
    stationCadence.clear();
  }
};

/** Get adaptive offline threshold for a station key (used internally by MQTT watchdog/alarms). */
export const getStationThresholds = (stationKey: string): ConnectionThresholds => {
  const state = stationCadence.get(stationKey);
  if (!state || state.intervals.length < 2) {
    return {
      offlineAfterMs: DEFAULT_OFFLINE_AFTER_MS,
      observedIntervalMs: null,
    };
  }

  const recent = state.intervals.slice(-CONSERVATIVE_WINDOW_SIZE);
  const observedIntervalMs = Math.max(...recent);
  const offlineAfterMs = clamp(
    Math.max(MIN_ADAPTIVE_OFFLINE_MS, observedIntervalMs * 10 + 120_000),
    MIN_ADAPTIVE_OFFLINE_MS,
    MAX_ADAPTIVE_OFFLINE_MS
  );

  return { offlineAfterMs, observedIntervalMs };
};

/** Get adaptive offline threshold for a specific tag (used internally by MQTT watchdog/alarms). */
export const getTagThresholds = (tag?: TagData | null): ConnectionThresholds => {
  return getStationThresholds(getTagStationKey(tag));
};

/**
 * Determine display connection state for a tag.
 * Once telemetry has been received (`lastDataTime` is valid), the tag remains
 * 'connected' (or 'inactive' when value is 0) indefinitely until new data arrives.
 */
export const getTagConnection = (tag?: TagData | null): ConnectionState => {
  if (!tag || !tag.lastDataTime) {
    return 'no-data';
  }

  const lastMs = new Date(tag.lastDataTime).getTime();
  if (!Number.isFinite(lastMs)) {
    return 'no-data';
  }

  // Active state logic: if value is exactly 0, show ZERO, else ON
  return tag.value === 0 ? 'inactive' : 'connected';
};

export const useTagConnection = (tag?: TagData | null): ConnectionState => {
  return getTagConnection(tag);
};

/** Convenience boolean: true whenever sensor has received telemetry (never expires to stale/offline). */
export const isTagLive = (tag?: TagData | null): boolean => {
  const conn = getTagConnection(tag);
  return conn === 'connected' || conn === 'inactive';
};

/** Format how long ago a tag last received telemetry (e.g. "15s ago", "2m ago", "Never"). */
export const formatLastSeen = (tag?: TagData | null, nowMs: number = Date.now()): string => {
  if (!tag?.lastDataTime) return 'Never';
  const lastMs = new Date(tag.lastDataTime).getTime();
  if (!Number.isFinite(lastMs)) return 'Never';

  const elapsedSec = Math.max(0, Math.floor((nowMs - lastMs) / 1000));
  if (elapsedSec < 60) return `${elapsedSec}s ago`;
  const elapsedMin = Math.floor(elapsedSec / 60);
  if (elapsedMin < 60) return `${elapsedMin}m ago`;
  const elapsedHr = Math.floor(elapsedMin / 60);
  if (elapsedHr < 24) return `${elapsedHr}h ago`;
  return new Date(lastMs).toLocaleTimeString();
};

/** Summarize connection state across a section/station tag list (ignoring notInstalled sensors). */
export const getSectionConnectionSummary = (
  tags: TagData[]
): SectionConnectionSummary => {
  const installed = tags.filter(t => !t.notInstalled);
  let liveCount = 0;
  let offlineCount = 0;
  let latestMs = -Infinity;

  for (const tag of installed) {
    const conn = getTagConnection(tag);
    if (conn === 'connected' || conn === 'inactive') {
      liveCount++;
    } else {
      offlineCount++;
    }

    if (tag.lastDataTime) {
      const ms = new Date(tag.lastDataTime).getTime();
      if (Number.isFinite(ms) && ms > latestMs) {
        latestMs = ms;
      }
    }
  }

  return {
    liveCount,
    offlineCount,
    state: liveCount > 0 ? 'live' : 'offline',
    latestDataTime: Number.isFinite(latestMs) ? new Date(latestMs) : undefined,
  };
};

/** Returns true if at least one installed tag in the unit received data within `windowMs` (default 1 hour). */
export const hasRecentUnitData = (
  tags: TagData[],
  nowMs: number = Date.now(),
  windowMs: number = HOME_LIVE_WINDOW_MS
): boolean => {
  return tags.some(tag => {
    if (tag.notInstalled || !tag.lastDataTime) return false;
    const ms = new Date(tag.lastDataTime).getTime();
    return Number.isFinite(ms) && nowMs - ms <= windowMs;
  });
};

/**
 * Compute Home Live/Offline status:
 * LIVE if at least 1 unit among Intake, WTP, or OHT received data within the last 1 hour (3600s);
 * OFFLINE only if none of them have received data in the last 1 hour.
 */
export const getHomeLiveStatus = (
  intakeTags: TagData[],
  wtpTags: TagData[],
  ohtTags: TagData[],
  nowMs: number = Date.now(),
  windowMs: number = HOME_LIVE_WINDOW_MS
): HomeUnitLiveStatus => {
  const intakeLive = hasRecentUnitData(intakeTags, nowMs, windowMs);
  const wtpLive = hasRecentUnitData(wtpTags, nowMs, windowMs);
  const ohtLive = hasRecentUnitData(ohtTags, nowMs, windowMs);

  let latestMs = -Infinity;
  for (const tag of [...intakeTags, ...wtpTags, ...ohtTags]) {
    if (tag.notInstalled || !tag.lastDataTime) continue;
    const ms = new Date(tag.lastDataTime).getTime();
    if (Number.isFinite(ms) && ms > latestMs) {
      latestMs = ms;
    }
  }

  return {
    isLive: intakeLive || wtpLive || ohtLive,
    intakeLive,
    wtpLive,
    ohtLive,
    latestDataTime: Number.isFinite(latestMs) ? new Date(latestMs) : undefined,
  };
};

/** Reactive hook for the Home 1-hour Live/Offline indicator. */
export const useHomeLiveStatus = (
  intakeTags: TagData[],
  wtpTags: TagData[],
  ohtTags: TagData[],
  windowMs: number = HOME_LIVE_WINDOW_MS
): HomeUnitLiveStatus => {
  const [, tick] = useState(0);

  useEffect(() => {
    const id = setInterval(() => tick(t => (t + 1) % 1_000_000), 5_000);
    return () => clearInterval(id);
  }, []);

  return getHomeLiveStatus(intakeTags, wtpTags, ohtTags, Date.now(), windowMs);
};
