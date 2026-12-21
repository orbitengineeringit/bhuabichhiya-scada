import { useEffect, useState } from 'react';
import type { TagData } from '@/contexts/ScadaContext';

/**
 * Single source of truth for sensor status indicator state across the dashboard.
 *
 * Returns one of:
 *  - 'connected' : Fresh communication within station stale window, value is non-zero.
 *  - 'inactive'  : Fresh communication within station stale window, value is exactly 0.0.
 *  - 'stale'     : Delayed communication (> staleAfterMs and <= offlineAfterMs since last packet).
 *  - 'no-data'   : Disconnected / Offline (no data received, status disconnected, or > offlineAfterMs).
 */
export type ConnectionState = 'connected' | 'no-data' | 'inactive' | 'stale';

export const DEFAULT_STALE_AFTER_MS = 15 * 60_000;
export const DEFAULT_OFFLINE_AFTER_MS = 45 * 60_000;

export const STALE_AFTER_MS = DEFAULT_STALE_AFTER_MS;
export const OFFLINE_AFTER_MS = DEFAULT_OFFLINE_AFTER_MS;

const MIN_VALID_INTERVAL_MS = 5_000;
const MAX_VALID_INTERVAL_MS = 15 * 60_000;
const MIN_ADAPTIVE_STALE_MS = 5 * 60_000;
const MAX_ADAPTIVE_STALE_MS = 15 * 60_000;
const MIN_ADAPTIVE_OFFLINE_MS = 15 * 60_000;
const MAX_ADAPTIVE_OFFLINE_MS = 45 * 60_000;
const MAX_INTERVAL_SAMPLES = 6;
const CONSERVATIVE_WINDOW_SIZE = 4;

export interface ConnectionThresholds {
  staleAfterMs: number;
  offlineAfterMs: number;
  observedIntervalMs: number | null;
}

export interface SectionConnectionSummary {
  liveCount: number;
  staleCount: number;
  offlineCount: number;
  state: 'live' | 'stale' | 'offline';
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

/** Get adaptive stale/offline thresholds for a station key. */
export const getStationThresholds = (stationKey: string): ConnectionThresholds => {
  const state = stationCadence.get(stationKey);
  if (!state || state.intervals.length < 2) {
    return {
      staleAfterMs: DEFAULT_STALE_AFTER_MS,
      offlineAfterMs: DEFAULT_OFFLINE_AFTER_MS,
      observedIntervalMs: null,
    };
  }

  const recent = state.intervals.slice(-CONSERVATIVE_WINDOW_SIZE);
  const observedIntervalMs = Math.max(...recent);
  const staleAfterMs = clamp(
    Math.max(MIN_ADAPTIVE_STALE_MS, observedIntervalMs * 4 + 60_000),
    MIN_ADAPTIVE_STALE_MS,
    MAX_ADAPTIVE_STALE_MS
  );
  const offlineAfterMs = clamp(
    Math.max(MIN_ADAPTIVE_OFFLINE_MS, observedIntervalMs * 10 + 120_000),
    MIN_ADAPTIVE_OFFLINE_MS,
    MAX_ADAPTIVE_OFFLINE_MS
  );

  return { staleAfterMs, offlineAfterMs, observedIntervalMs };
};

/** Get adaptive stale/offline thresholds for a specific tag. */
export const getTagThresholds = (tag?: TagData | null): ConnectionThresholds => {
  return getStationThresholds(getTagStationKey(tag));
};

export const getTagConnection = (tag?: TagData | null, nowMs: number = Date.now()): ConnectionState => {
  if (!tag || !tag.lastDataTime) {
    return 'no-data';
  }

  const lastMs = new Date(tag.lastDataTime).getTime();
  if (!Number.isFinite(lastMs)) {
    return 'no-data';
  }

  const { staleAfterMs, offlineAfterMs } = getTagThresholds(tag);
  const elapsed = nowMs - lastMs;
  if (tag.status === 'disconnected' || elapsed > offlineAfterMs) {
    return 'no-data';
  }
  if (elapsed > staleAfterMs) {
    return 'stale';
  }

  // Active state logic: if value is exactly 0, show ZERO, else ON
  return tag.value === 0 ? 'inactive' : 'connected';
};

export const useTagConnection = (tag?: TagData | null): ConnectionState => {
  const [, tick] = useState(0);

  // Re-evaluate every second so that stale/offline transitions update live
  useEffect(() => {
    const id = setInterval(() => tick(t => (t + 1) % 1_000_000), 1000);
    return () => clearInterval(id);
  }, []);

  return getTagConnection(tag);
};

/** Convenience boolean: true when sensor has live or recently-seen telemetry (not offline). */
export const isTagLive = (tag?: TagData | null, nowMs?: number): boolean => {
  const conn = getTagConnection(tag, nowMs);
  return conn === 'connected' || conn === 'inactive' || conn === 'stale';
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

/** Summarize freshness across a section/station tag list (ignoring notInstalled sensors). */
export const getSectionConnectionSummary = (
  tags: TagData[],
  nowMs: number = Date.now()
): SectionConnectionSummary => {
  const installed = tags.filter(t => !t.notInstalled);
  let liveCount = 0;
  let staleCount = 0;
  let offlineCount = 0;
  let latestMs = -Infinity;

  for (const tag of installed) {
    const conn = getTagConnection(tag, nowMs);
    if (conn === 'connected' || conn === 'inactive') {
      liveCount++;
    } else if (conn === 'stale') {
      staleCount++;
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

  const state: 'live' | 'stale' | 'offline' =
    liveCount > 0 ? 'live' : staleCount > 0 ? 'stale' : 'offline';

  return {
    liveCount,
    staleCount,
    offlineCount,
    state,
    latestDataTime: Number.isFinite(latestMs) ? new Date(latestMs) : undefined,
  };
};
