import type { TagData } from '@/contexts/ScadaContext';
import { ConnectionState, getTagConnection, isTagLive } from '@/hooks/useTagConnection';

export type FreshnessSummaryState = 'live' | 'zero' | 'stale' | 'offline';

export interface TagGroupFreshness {
  totalCount: number;
  onlineCount: number;
  connectedCount: number;
  inactiveCount: number;
  staleCount: number;
  offlineCount: number;
  isOnline: boolean;
  isStale: boolean;
  isZeroOnly: boolean;
  state: FreshnessSummaryState;
  latestTag?: TagData;
  latestDataTime?: Date;
}

/** Format a Date/timestamp as HH:MM:SS (24h). */
export const formatLastTimestamp = (date?: Date | string | null): string => {
  if (!date) return '--:--:--';
  const d = new Date(date);
  if (!Number.isFinite(d.getTime())) return '--:--:--';
  return d.toLocaleTimeString([], { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' });
};

/** Format how long ago a timestamp occurred (e.g. "12s ago", "3m ago"). */
export const formatRelativeAge = (date?: Date | string | null): string => {
  if (!date) return '';
  const ms = new Date(date).getTime();
  if (!Number.isFinite(ms)) return '';
  const secs = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (secs < 60) return `${secs}s ago`;
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return `${Math.floor(hrs / 24)}d ago`;
};

/**
 * Summarize connection freshness across a scoped set of installed tags.
 * Treats 'connected' and 'inactive' (active 0) as fresh, 'stale' as held/delayed,
 * and 'no-data' as offline.
 */
export const summarizeTagGroup = (tags: TagData[], ids?: string[]): TagGroupFreshness => {
  const idSet = ids ? new Set(ids) : null;
  const scopedTags = tags.filter((t) => !t.notInstalled && (!idSet || idSet.has(t.id)));

  let connectedCount = 0;
  let inactiveCount = 0;
  let staleCount = 0;
  let offlineCount = 0;
  let latestTag: TagData | undefined;
  let latestMs = 0;

  for (const tag of scopedTags) {
    const conn = getTagConnection(tag);
    if (conn === 'connected') connectedCount++;
    else if (conn === 'inactive') inactiveCount++;
    else if (conn === 'stale') staleCount++;
    else offlineCount++;

    if (tag.lastDataTime) {
      const ms = new Date(tag.lastDataTime).getTime();
      if (Number.isFinite(ms) && ms > latestMs) {
        latestMs = ms;
        latestTag = tag;
      }
    }
  }

  const onlineCount = connectedCount + inactiveCount + staleCount;
  const isOnline = onlineCount > 0;
  const isStale = isOnline && connectedCount === 0 && inactiveCount === 0;
  const isZeroOnly = isOnline && !isStale && connectedCount === 0 && staleCount === 0;

  let state: FreshnessSummaryState = 'offline';
  if (isOnline) {
    if (isStale) state = 'stale';
    else if (isZeroOnly) state = 'zero';
    else state = 'live';
  }

  return {
    totalCount: scopedTags.length,
    onlineCount,
    connectedCount,
    inactiveCount,
    staleCount,
    offlineCount,
    isOnline,
    isStale,
    isZeroOnly,
    state,
    latestTag,
    latestDataTime: latestMs > 0 ? new Date(latestMs) : undefined,
  };
};

export interface CombinedPtResolution {
  combinedPtValue: number;
  pt1Val: number;
  pt2Val: number;
  pump1Running: boolean;
  pump2Running: boolean;
  connection: ConnectionState;
  isLive: boolean;
  isStale: boolean;
  isOffline: boolean;
  usingFallback: boolean;
  displayTime?: Date;
}

/**
 * Resolve combined header pressure and 4-state connection from canonical PT_03
 * with fallback to live PT_01 / PT_02 readings when PT_03 is offline.
 */
export const resolveCombinedPtState = (
  canonicalTag?: TagData | null,
  pt1Tag?: TagData | null,
  pt2Tag?: TagData | null,
  canonicalConnOverride?: ConnectionState,
  pt1ConnOverride?: ConnectionState,
  pt2ConnOverride?: ConnectionState,
): CombinedPtResolution => {
  const canonicalConn = canonicalConnOverride ?? getTagConnection(canonicalTag);
  const pt1Conn = pt1ConnOverride ?? getTagConnection(pt1Tag);
  const pt2Conn = pt2ConnOverride ?? getTagConnection(pt2Tag);

  const canonicalLive = canonicalConn !== 'no-data' && isTagLive(canonicalTag);
  const pt1Live = pt1Conn !== 'no-data' && isTagLive(pt1Tag);
  const pt2Live = pt2Conn !== 'no-data' && isTagLive(pt2Tag);

  const pt1Val = pt1Live ? (pt1Tag?.value ?? 0) : 0;
  const pt2Val = pt2Live ? (pt2Tag?.value ?? 0) : 0;
  const pump1Running = pt1Live && pt1Val > 1.5;
  const pump2Running = pt2Live && pt2Val > 1.5;

  let fallbackPtValue = 0;
  if (pump1Running && pump2Running) fallbackPtValue = (pt1Val + pt2Val) / 2;
  else if (pump1Running) fallbackPtValue = pt1Val;
  else if (pump2Running) fallbackPtValue = pt2Val;
  else if (pt1Live && pt2Live) fallbackPtValue = (pt1Val + pt2Val) / 2;
  else if (pt1Live) fallbackPtValue = pt1Val;
  else if (pt2Live) fallbackPtValue = pt2Val;

  const usingFallback = !canonicalLive && (pt1Live || pt2Live);
  const combinedPtValue = canonicalLive
    ? (canonicalTag?.value ?? 0)
    : usingFallback
      ? fallbackPtValue
      : (canonicalTag?.value ?? 0);

  let connection: ConnectionState = canonicalConn;
  if (usingFallback) {
    const livePtConns = [pt1Live ? pt1Conn : null, pt2Live ? pt2Conn : null].filter(Boolean) as ConnectionState[];
    if (livePtConns.length > 0 && livePtConns.every((c) => c === 'stale')) {
      connection = 'stale';
    } else {
      connection = combinedPtValue === 0 ? 'inactive' : 'connected';
    }
  }

  let displayTime: Date | undefined;
  if (canonicalLive) {
    displayTime = canonicalTag?.lastDataTime ?? canonicalTag?.timestamp;
  } else if (usingFallback) {
    const candidates = [
      pt1Live ? pt1Tag?.lastDataTime : undefined,
      pt2Live ? pt2Tag?.lastDataTime : undefined,
    ].filter((d): d is Date => Boolean(d));
    if (candidates.length > 0) {
      displayTime = candidates.reduce((best, cur) =>
        new Date(cur).getTime() > new Date(best).getTime() ? cur : best
      );
    } else {
      displayTime = canonicalTag?.lastDataTime ?? canonicalTag?.timestamp;
    }
  } else {
    displayTime = canonicalTag?.lastDataTime;
  }

  return {
    combinedPtValue,
    pt1Val,
    pt2Val,
    pump1Running,
    pump2Running,
    connection,
    isLive: connection !== 'no-data',
    isStale: connection === 'stale',
    isOffline: connection === 'no-data',
    usingFallback,
    displayTime,
  };
};
