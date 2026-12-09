import { useEffect, useState } from 'react';
import type { TagData } from '@/contexts/ScadaContext';

/**
 * Single source of truth for sensor status indicator state across the dashboard.
 *
 * Returns one of:
 *  - 'connected' : Fresh communication (<= 60s, value is non-zero).
 *  - 'inactive'  : Fresh communication (<= 60s, value is exactly 0.0).
 *  - 'stale'     : Delayed communication (> 60s and <= 120s since last packet).
 *  - 'no-data'   : Disconnected / Offline (no data received, status disconnected, or > 120s).
 */
export type ConnectionState = 'connected' | 'no-data' | 'inactive' | 'stale';

export const STALE_AFTER_MS = 60_000;
export const OFFLINE_AFTER_MS = 120_000;

export const getTagConnection = (tag?: TagData | null): ConnectionState => {
  if (!tag || tag.status === 'disconnected' || !tag.lastDataTime) {
    return 'no-data';
  }

  const lastMs = new Date(tag.lastDataTime).getTime();
  if (!Number.isFinite(lastMs)) {
    return 'no-data';
  }

  const elapsed = Date.now() - lastMs;
  if (elapsed > OFFLINE_AFTER_MS) {
    return 'no-data';
  }
  if (elapsed > STALE_AFTER_MS) {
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
export const isTagLive = (tag?: TagData | null): boolean => {
  const conn = getTagConnection(tag);
  return conn === 'connected' || conn === 'inactive' || conn === 'stale';
};

/** Format how long ago a tag last received telemetry (e.g. "15s ago", "2m ago", "Never"). */
export const formatLastSeen = (tag?: TagData | null): string => {
  if (!tag?.lastDataTime) return 'Never';
  const lastMs = new Date(tag.lastDataTime).getTime();
  if (!Number.isFinite(lastMs)) return 'Never';

  const elapsedSec = Math.max(0, Math.floor((Date.now() - lastMs) / 1000));
  if (elapsedSec < 60) return `${elapsedSec}s ago`;
  const elapsedMin = Math.floor(elapsedSec / 60);
  if (elapsedMin < 60) return `${elapsedMin}m ago`;
  const elapsedHr = Math.floor(elapsedMin / 60);
  if (elapsedHr < 24) return `${elapsedHr}h ago`;
  return new Date(lastMs).toLocaleTimeString();
};