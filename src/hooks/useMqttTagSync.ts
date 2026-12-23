import { useCallback, useRef, useEffect } from 'react';
import { supabase } from '@/integrations/supabase/client';
import type { MqttMessage } from '@/contexts/MqttContext';
import { type TagData, getDefaultSetpoints } from '@/contexts/ScadaContext';
import { toast } from 'sonner';
import { useAlarm } from '@/contexts/AlarmContext';
import { logError, logDebug, logWarn, logInfo } from '@/lib/errorLogger';
import {
  ALL_OHT_SENSORS, INTAKE_SENSORS, WTP_SENSORS, ALL_SENSORS,
  VALID_OHT_KEYS, VALID_INTAKE_KEYS, VALID_WTP_KEYS,
  BuaBicchiyaSensor, PT_TO_PUMP_MAP, normalizeOhtMqttKey, normalizeWtpMqttKey, normalizeIntakeMqttKey,
  resolveWtpCwrLevelPct,
} from '@/config/buaBicchiyaSensors';
import {
  getStationKey,
  getStationThresholds,
  getTagThresholds,
  recordStationPacket,
} from '@/hooks/useTagConnection';

interface TagUpdate {
  tagId: string;
  value: number | null;
  section: 'oht' | 'intake' | 'wtp';
  topic: string;
  reason?: 'interval' | 'abnormal' | 'alarm' | 'state_change';
}

const ABNORMAL_DELTA_PCT = 0.12;        // 12% of sensor range
const FLUSH_INTERVAL_MS = 30 * 1000;    // batch-write queue to DB every 30s

export interface LastSavedRecord {
  value: number | null;
  at: number;
  inAlarm: boolean;
}

export interface LogTransitionDecision {
  shouldQueue: boolean;
  reason?: 'alarm' | 'state_change';
  value: number | null;
  nextSaved?: LastSavedRecord;
}

/**
 * Deduplicate corrupt/fault (`null`) DB log writes so `err != "0"` / NaN / overflow
 * telemetry only queues one fault row on transition instead of spamming `historian_logs`
 * on every MQTT packet.
 */
export const evaluateCorruptLogTransition = (
  prev: LastSavedRecord | undefined,
  nowMs: number,
  notInstalled?: boolean
): LogTransitionDecision => {
  if (notInstalled) {
    return { shouldQueue: false, value: null };
  }
  if (!prev || prev.value !== null || !prev.inAlarm) {
    return {
      shouldQueue: true,
      reason: 'alarm',
      value: null,
      nextSaved: { value: null, at: nowMs, inAlarm: true },
    };
  }
  return { shouldQueue: false, value: null };
};

/**
 * Evaluate whether a valid numeric telemetry reading should be queued to `historian_logs`
 * (digital/totalizer state changes or alarm-threshold transitions) and keep `lastSaved`
 * synchronized when recovering from a fault (`value: null`) or alarm state.
 */
export const evaluateValidLogTransition = (
  prev: LastSavedRecord | undefined,
  sensorType: 'analog' | 'digital' | 'totalizer',
  displayValue: number,
  abnormalNow: boolean,
  nowMs: number
): LogTransitionDecision => {
  let reason: 'alarm' | 'state_change' | undefined;
  if (sensorType !== 'analog' && prev && displayValue !== prev.value) {
    reason = 'state_change';
  } else if (abnormalNow && (!prev || !prev.inAlarm || prev.value === null)) {
    reason = 'alarm';
  }

  if (reason) {
    return {
      shouldQueue: true,
      reason,
      value: displayValue,
      nextSaved: { value: displayValue, at: nowMs, inAlarm: abnormalNow },
    };
  }

  if (!prev || prev.value === null || prev.inAlarm !== abnormalNow) {
    return {
      shouldQueue: false,
      value: displayValue,
      nextSaved: { value: displayValue, at: nowMs, inAlarm: abnormalNow },
    };
  }

  return { shouldQueue: false, value: displayValue };
};

export const isCorruptNumericValue = (sensor: BuaBicchiyaSensor, value: number): boolean => {
  const isNegativeOverflow = value < sensor.min - Math.max(1.0, sensor.max * 0.1);
  const isPositiveOverflow =
    value > sensor.max * 2.0 ||
    (sensor.type !== 'totalizer' && (value === 32767 || value === 65535)) ||
    value > 1e10;
  return isNegativeOverflow || isPositiveOverflow;
};

const isAbnormalReading = (sensor: BuaBicchiyaSensor, value: number): boolean => {
  switch (sensor.instrumentType) {
    case 'pt':
    case 'combined_pt':
      return value < 0.3 || value > sensor.max * 0.85;
    case 'lt':
      return value < 8 || value > 95;
    case 'flow':
      return value > sensor.max * 0.95;
    case 'ph':
      return value < 6.5 || value > 8.5;
    case 'chlorine':
      return value < 0.2 || value > 1.5;
    case 'turbidity': {
      const isRawIntake = sensor.section === 'wtp' && sensor.id.includes('TA-IN');
      return isRawIntake ? value > 50 : value > 5;
    }
    case 'kw':
      return value > sensor.max * 0.9;
    default:
      return false;
  }
};

export const SCADA_STATION_KEYS = ['intake', 'wtp', 'oht:OHT-1', 'oht:OHT-2', 'oht:OHT-3'] as const;

export const isTagFreshlyConnected = (
  tag?: TagData | null,
  nowMs: number = Date.now()
): boolean => {
  if (!tag || tag.status !== 'connected' || !tag.lastDataTime) return false;
  const lastMs = new Date(tag.lastDataTime).getTime();
  if (!Number.isFinite(lastMs)) return false;
  return nowMs - lastMs <= getTagThresholds(tag).offlineAfterMs;
};

/** Atomically apply all mapped readings & derived pump updates for a single MQTT packet. */
export const applyTagUpdates = (
  prev: TagData[],
  updates: Map<string, number>,
  packetTime: Date,
  topic: string
): TagData[] => {
  if (updates.size === 0) return prev;
  let changed = false;
  const next = prev.map(t => {
    const nextValue = updates.get(t.id);
    if (nextValue === undefined) return t;
    changed = true;
    return {
      ...t,
      value: nextValue,
      timestamp: packetTime,
      source: 'mqtt' as const,
      mqttTopic: topic,
      isActive: true,
      lastDataTime: packetTime,
      status: 'connected' as const,
    };
  });
  return changed ? next : prev;
};

/** Determine whether all observed SCADA stations are simultaneously past their adaptive offline cutoffs. */
export const isGatewayOfflineFromMap = (
  lastMessageMap: Map<string, number>,
  nowTime: number,
  allTags: TagData[] = []
): boolean => {
  const observedStations = SCADA_STATION_KEYS.filter(key => (lastMessageMap.get(key) || 0) > 0);
  const hasIntake = (lastMessageMap.get('intake') || 0) > 0;
  const hasWtp = (lastMessageMap.get('wtp') || 0) > 0;
  const hasOht =
    (lastMessageMap.get('oht:OHT-1') || 0) > 0 ||
    (lastMessageMap.get('oht:OHT-2') || 0) > 0 ||
    (lastMessageMap.get('oht:OHT-3') || 0) > 0;

  if (!(hasIntake && hasWtp && hasOht) && observedStations.length < 3) {
    return false;
  }

  const allObservedExpired = observedStations.every(key => {
    const last = lastMessageMap.get(key) || 0;
    const { offlineAfterMs } = getStationThresholds(key);
    return nowTime - last > offlineAfterMs;
  });

  if (!allObservedExpired) return false;

  const anyFreshTag = allTags.some(tag => {
    if (tag.notInstalled || !tag.lastDataTime || tag.status !== 'connected') return false;
    const lastMs = new Date(tag.lastDataTime).getTime();
    if (!Number.isFinite(lastMs)) return false;
    return nowTime - lastMs <= getTagThresholds(tag).offlineAfterMs;
  });

  return !anyFreshTag;
};

export interface WatchdogEvaluation {
  nextTags: TagData[];
  changed: boolean;
  disconnectAlarms: TagData[];
}

/**
 * Evaluate tag freshness against per-station adaptive offline thresholds.
 * Transitions both 'mqtt' and 'historian' tags to 'disconnected' once expired,
 * while emitting disconnect alarms only for live 'mqtt' tags.
 */
export const evaluateWatchdogTags = (
  tags: TagData[],
  nowTime: number,
  lastTagPacketMs?: Map<string, number>
): WatchdogEvaluation => {
  let changed = false;
  const disconnectAlarms: TagData[] = [];

  const nextTags = tags.map(tag => {
    if ((tag.source !== 'mqtt' && tag.source !== 'historian') || !tag.lastDataTime) {
      return tag;
    }

    const rawLastMs = new Date(tag.lastDataTime).getTime();
    if (!Number.isFinite(rawLastMs)) return tag;

    const recordedMs = lastTagPacketMs?.get(tag.id);
    const effectiveLastMs = recordedMs !== undefined ? Math.max(rawLastMs, recordedMs) : rawLastMs;
    const elapsed = nowTime - effectiveLastMs;
    const { offlineAfterMs } = getTagThresholds(tag);

    if (elapsed > offlineAfterMs && tag.status !== 'disconnected') {
      changed = true;
      if (tag.source === 'mqtt') {
        disconnectAlarms.push(tag);
      }
      return { ...tag, status: 'disconnected' as const };
    }

    return tag;
  });

  return { nextTags: changed ? nextTags : tags, changed, disconnectAlarms };
};

export const useMqttTagSync = (
  intakeTags: TagData[],
  ohtTags: TagData[],
  wtpTags: TagData[],
  setIntakeTags: React.Dispatch<React.SetStateAction<TagData[]>>,
  setOhtTags: React.Dispatch<React.SetStateAction<TagData[]>>,
  setWtpTags: React.Dispatch<React.SetStateAction<TagData[]>>
) => {
  const pendingLogs = useRef<TagUpdate[]>([]);
  const flushInterval = useRef<NodeJS.Timeout | null>(null);
  const disconnectCheckInterval = useRef<NodeJS.Timeout | null>(null);
  const { addAlarm } = useAlarm();
  const tagConfigCache = useRef<Map<string, string>>(new Map());
  const lastCacheRefresh = useRef<number>(0);
  const CACHE_TTL = 30000;
  
  // Per-tag last-saved tracker for deadband + interval logic
  const lastSaved = useRef<Map<string, { value: number | null; at: number; inAlarm: boolean }>>(new Map());

  // Alarm tracking state
  const alarmActiveSince = useRef<Map<string, number>>(new Map());
  // Sensor frozen tracking: tagId -> { value: number; timestamp: number }
  const lastValueTracker = useRef<Map<string, { value: number; timestamp: number }>>(new Map());
  // Rolling pressure history for cavitation checks: tagId -> { value: number; timestamp: number }[]
  const pressureHistory = useRef<Map<string, { value: number; timestamp: number }[]>>(new Map());
  // Rolling level history for turbulence check: tagId -> { value: number; timestamp: number }[]
  const levelHistory = useRef<Map<string, { value: number; timestamp: number }[]>>(new Map());
  // Level trend tracker for Mass Balance check: tagId -> { startLevel: number; timestamp: number }
  const massBalanceTracker = useRef<Map<string, { startLevel: number; timestamp: number }>>(new Map());
  // Pump start times tracker for short cycling watchdog: pumpId -> startTimestamps[]
  const pumpStartHistory = useRef<Map<string, number[]>>(new Map());
  // Timestamp tracker for the last received message per stationKey (TDM Case E Gateway check)
  const lastMessageTime = useRef<Map<string, number>>(new Map());
  // Per-tag latest live packet timestamp & disconnect alarm deduplication
  const lastTagPacketMsRef = useRef<Map<string, number>>(new Map());
  const disconnectNotifiedRef = useRef<Set<string>>(new Set());

  // Keep refs to latest tag lists so helpers never read stale React closures
  const intakeTagsRef = useRef<TagData[]>(intakeTags);
  const ohtTagsRef = useRef<TagData[]>(ohtTags);
  const wtpTagsRef = useRef<TagData[]>(wtpTags);
  intakeTagsRef.current = intakeTags;
  ohtTagsRef.current = ohtTags;
  wtpTagsRef.current = wtpTags;

  // Helper to determine if pressure alarm should be suppressed due to no flow
  const isPressureSuppressed = (
    sensorId: string,
    currentTags: TagData[],
    latestValues: Map<string, number>,
    incomingSensorIds: Set<string>,
    nowTime: number
  ): boolean => {
    const getSectionFlowValue = (sec: 'intake' | 'wtp', flowTagId: string): number => {
      if (incomingSensorIds.has(flowTagId)) {
        const liveVal = latestValues.get(flowTagId);
        if (liveVal !== undefined) return liveVal;
      }

      const localTags = sec === 'intake' ? intakeTagsRef.current : wtpTagsRef.current;
      const localFlow = localTags.find(t => t.id === flowTagId);

      // If local flow sensor is online and valid (mqtt or fresh historian), use it
      if (localFlow && isTagFreshlyConnected(localFlow, nowTime) && localFlow.value !== null) {
        return localFlow.value;
      }

      // Fallback to cross-section redundancy (Intake outflow matches WTP raw water inflow)
      const crossTags = sec === 'intake' ? wtpTagsRef.current : intakeTagsRef.current;
      const crossFlowId = sec === 'intake' ? 'WTP-Flow-IN' : 'INT-Flow';
      const crossFlow = crossTags.find(t => t.id === crossFlowId);
      if (crossFlow && isTagFreshlyConnected(crossFlow, nowTime) && crossFlow.value !== null) {
        return crossFlow.value;
      }

      return 999.0; // If both are offline, disable suppression (safety fallback)
    };

    if (sensorId.startsWith('INT-PT') || sensorId === 'INT-CombinedPT') {
      const flowVal = getSectionFlowValue('intake', 'INT-Flow');
      return flowVal < 5.0;
    }
    if (sensorId.startsWith('WTP-PT') || sensorId.startsWith('WTP-CombinedPT')) {
      const flowVal = getSectionFlowValue('wtp', 'WTP-Flow-IN');
      return flowVal < 5.0;
    }
    if (sensorId.startsWith('OHT') && sensorId.includes('-PT')) {
      const ohtNum = sensorId.match(/OHT(\d+)/)?.[1];
      if (ohtNum) {
        const flowTagId = `OHT${ohtNum}-Flow-IN`;
        if (incomingSensorIds.has(flowTagId)) {
          const liveVal = latestValues.get(flowTagId);
          if (liveVal !== undefined) return liveVal < 1.0;
        }
        const flowTag = currentTags.find(t => t.id === flowTagId);
        if (!isTagFreshlyConnected(flowTag, nowTime) || flowTag?.value === null) {
          return false; // local flow sensor offline, disable suppression
        }
        return flowTag.value < 1.0;
      }
    }
    return false;
  };

  useEffect(() => {
    disconnectCheckInterval.current = setInterval(() => {
      const nowTime = Date.now();

      // Check for Central Gateway Offline isolation using per-station adaptive thresholds
      const isGatewayOffline = isGatewayOfflineFromMap(
        lastMessageTime.current,
        nowTime,
        [...intakeTagsRef.current, ...ohtTagsRef.current, ...wtpTagsRef.current]
      );

      if (isGatewayOffline) {
        const gwKey = 'SCADA-Gateway-Offline';
        const gwStart = alarmActiveSince.current.get(gwKey);
        if (!gwStart) {
          alarmActiveSince.current.set(gwKey, nowTime);
          addAlarm({
            tagId: 'GATEWAY',
            label: 'SCADA Server Gateway',
            value: 0,
            unit: '',
            type: 'Disconnect',
            message: 'SCADA Server Gateway Offline: Complete cellular telemetry/internet connection loss suspected at WTP Server',
            section: 'wtp',
          });
        }

        // Mark all expired tags as disconnected silently to prevent individual alarm storms
        const silenceDisconnectTags = (setter: React.Dispatch<React.SetStateAction<TagData[]>>) => {
          setter(prev => {
            const evaluated = evaluateWatchdogTags(prev, nowTime, lastTagPacketMsRef.current);
            return evaluated.changed ? evaluated.nextTags : prev;
          });
        };
        silenceDisconnectTags(setIntakeTags);
        silenceDisconnectTags(setOhtTags);
        silenceDisconnectTags(setWtpTags);
        return;
      }

      // Clear gateway offline once network is restored
      alarmActiveSince.current.delete('SCADA-Gateway-Offline');

      // Individual watchdog timeouts using per-station adaptive thresholds
      const checkTags = (
        tagsRef: React.MutableRefObject<TagData[]>,
        setter: React.Dispatch<React.SetStateAction<TagData[]>>
      ) => {
        const refEval = evaluateWatchdogTags(tagsRef.current, nowTime, lastTagPacketMsRef.current);
        if (!refEval.changed) return;

        for (const tag of refEval.disconnectAlarms) {
          if (disconnectNotifiedRef.current.has(tag.id)) continue;
          disconnectNotifiedRef.current.add(tag.id);
          const rawLastMs = tag.lastDataTime ? new Date(tag.lastDataTime).getTime() : nowTime;
          const recordedMs = lastTagPacketMsRef.current.get(tag.id);
          const effectiveLastMs = recordedMs !== undefined ? Math.max(rawLastMs, recordedMs) : rawLastMs;
          const elapsed = Math.max(0, nowTime - effectiveLastMs);
          const msg = `Communication Loss: ${tag.label} (${tag.id}) is offline (No cellular GPRS data for ${Math.round(elapsed / 1000)}s)`;
          addAlarm({
            tagId: tag.id,
            tagConfigId: tag.dbId,
            label: tag.label,
            value: 0,
            unit: '',
            type: 'Disconnect',
            message: msg,
            section: tag.section,
          });
        }

        setter(prev => {
          const evaluated = evaluateWatchdogTags(prev, nowTime, lastTagPacketMsRef.current);
          return evaluated.changed ? evaluated.nextTags : prev;
        });
      };
      checkTags(intakeTagsRef, setIntakeTags);
      checkTags(ohtTagsRef, setOhtTags);
      checkTags(wtpTagsRef, setWtpTags);
    }, 1000);
    return () => { if (disconnectCheckInterval.current) clearInterval(disconnectCheckInterval.current); };
  }, [addAlarm, setIntakeTags, setOhtTags, setWtpTags]);

  const ensureTagConfigExists = useCallback(async (section: 'oht' | 'intake' | 'wtp', tagId: string) => {
    const key = `${section}-${tagId}`;
    if (tagConfigCache.current.has(key)) return;
    try {
      const { data: existing } = await supabase.from('tag_config').select('id')
        .eq('section', section).eq('tag_id', tagId).limit(1).maybeSingle();
      if (existing?.id) { tagConfigCache.current.set(key, existing.id); return; }
      const sensor = ALL_SENSORS.find(s => s.id === tagId && s.section === section);
      if (sensor?.notInstalled) return;
      const { data: created } = await supabase.from('tag_config').insert({
        section, tag_id: tagId, label: sensor?.label || '', unit: sensor?.unit || '',
        is_active: true, activated_at: new Date().toISOString(),
        high_setpoint: null, low_setpoint: null, alarm_enabled: true,
      }).select('id').single();
      if (created?.id) tagConfigCache.current.set(key, created.id);
    } catch (error) { logError('TagSync.ensureTagConfigExists', error); }
  }, []);

  const refreshTagConfigCache = useCallback(async () => {
    try {
      const { data: tagConfigs } = await supabase.from('tag_config').select('id, tag_id, section');
      if (tagConfigs) {
        tagConfigCache.current.clear();
        tagConfigs.forEach(tc => tagConfigCache.current.set(`${tc.section}-${tc.tag_id}`, tc.id));
        lastCacheRefresh.current = Date.now();
      }
    } catch (error) { logError('TagSync.refreshCache', error); }
  }, []);

  const startBatchWriter = useCallback(() => {
    if (flushInterval.current) return () => {};
    refreshTagConfigCache();
    flushInterval.current = setInterval(async () => {
      if (pendingLogs.current.length === 0) return;
      if (Date.now() - lastCacheRefresh.current > CACHE_TTL) await refreshTagConfigCache();
      const logsToWrite = [...pendingLogs.current];
      pendingLogs.current = [];
      try {
        const uncached = logsToWrite.filter(l => !tagConfigCache.current.has(`${l.section}-${l.tagId}`));
        if (uncached.length > 0) {
          await Promise.all(uncached.map(l => ensureTagConfigExists(l.section, l.tagId)));
        }
        const logsToInsert = logsToWrite
          .filter(log => tagConfigCache.current.has(`${log.section}-${log.tagId}`))
          .map(log => ({
            tag_config_id: tagConfigCache.current.get(`${log.section}-${log.tagId}`)!,
            tag_id: log.tagId, section: log.section, value: log.value,
            timestamp: new Date().toISOString(),
            source: log.reason ? `mqtt:${log.reason}` : 'mqtt',
            mqtt_topic: null,
          }));
        if (logsToInsert.length > 0) {
          const { error } = await supabase.from('historian_logs').insert(logsToInsert);
          if (error) { logError('TagSync.batchWrite', error); pendingLogs.current.push(...logsToWrite); }
        }
      } catch (error) { logError('TagSync.batchWrite', error); pendingLogs.current.push(...logsToWrite); }
    }, FLUSH_INTERVAL_MS);
    return () => { if (flushInterval.current) { clearInterval(flushInterval.current); flushInterval.current = null; } };
  }, [ensureTagConfigExists, refreshTagConfigCache]);

  const processMqttMessage = useCallback(async (message: MqttMessage) => {
    const { payload, section, subsection, topic } = message;
    if (section === 'unknown') return;

    let sensors: BuaBicchiyaSensor[];
    let setter: React.Dispatch<React.SetStateAction<TagData[]>>;
    let tags: TagData[];
    let validKeys: string[];

    if (section === 'oht') {
      sensors = ALL_OHT_SENSORS.filter(s => !subsection || s.subsection === subsection);
      setter = setOhtTags;
      tags = ohtTagsRef.current;
      validKeys = VALID_OHT_KEYS;
    } else if (section === 'intake') {
      sensors = INTAKE_SENSORS;
      setter = setIntakeTags;
      tags = intakeTagsRef.current;
      validKeys = VALID_INTAKE_KEYS;
    } else if (section === 'wtp') {
      sensors = WTP_SENSORS;
      setter = setWtpTags;
      tags = wtpTagsRef.current;
      validKeys = VALID_WTP_KEYS;
    } else return;

    const nowTime = Date.now();
    const stationKey = getStationKey(section, subsection);

    // Build map of latest values in this message cycle to support MIV cross-checks
    const latestValues = new Map<string, number>();
    tags.forEach(t => latestValues.set(t.id, t.value));

    const normalizeKeyForSection = (rawKey: string): string => {
      if (section === 'oht') return normalizeOhtMqttKey(rawKey);
      if (section === 'intake') return normalizeIntakeMqttKey(rawKey);
      if (section === 'wtp') return normalizeWtpMqttKey(rawKey);
      return rawKey;
    };

    // Resolve WTP CWR level (WTP-LT-CW) with priority fallback:
    // primary LT_level_per1 / LT_level_per / CWR_LEVEL (%), falling back to cwr_lvl_mtr (4 m full scale)
    // only when primary is absent, faulted (null), or corrupt — avoiding false null faults or collisions.
    const effectiveEntries: Array<[string, string | number | null]> = [];
    if (section === 'wtp') {
      const cwrSensor = sensors.find(s => s.id === 'WTP-LT-CW');
      const cwrResolution = resolveWtpCwrLevelPct(
        payload,
        cwrSensor ? (v) => isCorruptNumericValue(cwrSensor, v) : undefined
      );
      for (const [rawKey, rawValue] of Object.entries(payload)) {
        if (normalizeWtpMqttKey(rawKey) === 'CWR_LEVEL') continue;
        effectiveEntries.push([rawKey, rawValue]);
      }
      if (cwrResolution.hasInput) {
        effectiveEntries.push(['CWR_LEVEL', cwrResolution.value]);
      }
    } else {
      effectiveEntries.push(...Object.entries(payload));
    }

    // Pre-populate latestValues with all valid normalized numeric values from the incoming payload
    // so cross-sensor checks (e.g. WTP-LT-CW echo jitter vs WTP-Flow-IN, PT vs Flow) are order-independent.
    const incomingSensorIds = new Set<string>();
    for (const [rawKey, rawValue] of effectiveEntries) {
      const mqttKey = normalizeKeyForSection(rawKey);
      if (!validKeys.includes(rawKey) && !validKeys.includes(mqttKey)) continue;
      const sensor = sensors.find(s => s.mqttKey === mqttKey || s.mqttKey === rawKey);
      if (!sensor || incomingSensorIds.has(sensor.id)) continue;
      if (rawValue === null || rawValue === undefined) continue;
      const parsedNum = typeof rawValue === 'string' ? parseFloat(rawValue) : rawValue;
      if (typeof parsedNum !== 'number' || Number.isNaN(parsedNum) || !Number.isFinite(parsedNum)) continue;
      if (isCorruptNumericValue(sensor, parsedNum)) continue;
      latestValues.set(sensor.id, parsedNum);
      incomingSensorIds.add(sensor.id);
    }

    const isFreshOrIncoming = (tag?: TagData | null, id?: string): boolean =>
      (id ? incomingSensorIds.has(id) : false) || isTagFreshlyConnected(tag, nowTime);

    // Track processed sensor IDs in this message cycle to avoid duplicate updates from alias keys
    const processedSensorIds = new Set<string>();
    const pendingUpdates = new Map<string, number>();

    for (const [rawKey, rawValue] of effectiveEntries) {
      const mqttKey = normalizeKeyForSection(rawKey);
      if (!validKeys.includes(rawKey) && !validKeys.includes(mqttKey)) continue;

      const parsedValue = typeof rawValue === 'string' ? parseFloat(rawValue) : rawValue;
      
      const sensor = sensors.find(s => s.mqttKey === mqttKey || s.mqttKey === rawKey);
      if (!sensor) continue;

      const sensorId = sensor.id;
      if (processedSensorIds.has(sensorId)) continue;
      processedSensorIds.add(sensorId);

      const existingTag = tags.find(t => t.id === sensorId);

      // --- MLTCV Layer 1: Raw Signal Validation (NaN/Null/Overflow Checks) ---
      const isNaNOrInfinite =
        parsedValue === null ||
        parsedValue === undefined ||
        typeof parsedValue !== 'number' ||
        Number.isNaN(parsedValue) ||
        !Number.isFinite(parsedValue);
      const isNegativeOverflow = !isNaNOrInfinite && (parsedValue < sensor.min - Math.max(1.0, sensor.max * 0.1));
      const isCorrupt = isNaNOrInfinite || isCorruptNumericValue(sensor, parsedValue);

      if (isCorrupt) {
        const key = `${section}-${sensorId}`;
        const decision = evaluateCorruptLogTransition(
          lastSaved.current.get(key),
          nowTime,
          sensor.notInstalled
        );
        if (decision.shouldQueue && decision.reason) {
          pendingLogs.current.push({
            tagId: sensorId, value: null,
            section: section as 'oht' | 'intake' | 'wtp',
            topic, reason: decision.reason,
          });
        }
        if (decision.nextSaved) {
          lastSaved.current.set(key, decision.nextSaved);
        }

        const faultKey = `${sensorId}-SignalFault`;
        const faultStart = alarmActiveSince.current.get(faultKey);
        if (!faultStart) {
          alarmActiveSince.current.set(faultKey, nowTime);
        } else if (nowTime - faultStart > 30000) {
          const type = isNegativeOverflow ? 'Sensor Wire Break' : 'Signal Overflow';
          const msg = `Telemetry Fault: ${sensor.label} (${sensorId}) is reading corrupt value: ${parsedValue}. (${type})`;
          addAlarm({
            tagId: sensorId, tagConfigId: existingTag?.dbId, label: sensor.label,
            value: 0, unit: sensor.unit, type: 'Low', message: msg,
            section: section as 'intake' | 'oht' | 'wtp',
          });
        }
        continue;
      }

      const value = parsedValue as number;

      alarmActiveSince.current.delete(`${sensorId}-SignalFault`);

      // --- MLTCV Layer 1: Rate-of-Change (ROC) Telemetry Limiter ---
      const prevVal = existingTag ? existingTag.value : null;
      let rawValueAdjusted = value;
      if (prevVal !== null && isTagFreshlyConnected(existingTag, nowTime)) {
        const delta = Math.abs(value - prevVal);
        if (sensor.instrumentType === 'pt' || sensor.instrumentType === 'combined_pt') {
          if (delta > 3.0) { // Clamping instantaneous spikes > 3.0 Bar
            rawValueAdjusted = value > prevVal ? prevVal + 0.5 : prevVal - 0.5;
            const noiseKey = `${sensorId}-ROCNoise`;
            const noiseStart = alarmActiveSince.current.get(noiseKey);
            if (!noiseStart) {
              alarmActiveSince.current.set(noiseKey, nowTime);
              const msg = `Telemetry Warning: Pressure Telemetry Noise detected on ${sensor.label} (Raw change of ${delta.toFixed(2)} Bar clamped to 0.5 Bar)`;
              addAlarm({
                tagId: sensorId, tagConfigId: existingTag?.dbId, label: sensor.label,
                value: value, unit: sensor.unit, type: 'Low', message: msg,
                section: section as 'intake' | 'oht' | 'wtp',
              });
            }
          } else {
            alarmActiveSince.current.delete(`${sensorId}-ROCNoise`);
          }
        } else if (sensor.instrumentType === 'lt') {
          const isMetres = sensor.unit === 'm';
          const threshold = isMetres ? 1.5 : 20.0;
          if (delta > threshold) { // Clamping level spikes > 1.5m or > 20%
            rawValueAdjusted = value > prevVal ? prevVal + (isMetres ? 0.14 : 2.0) : prevVal - (isMetres ? 0.14 : 2.0);
            const noiseKey = `${sensorId}-ROCNoise`;
            const noiseStart = alarmActiveSince.current.get(noiseKey);
            if (!noiseStart) {
              alarmActiveSince.current.set(noiseKey, nowTime);
              const msg = `Telemetry Warning: Level Telemetry Noise detected on ${sensor.label} (Raw change of ${delta.toFixed(2)} ${sensor.unit} clamped)`;
              addAlarm({
                tagId: sensorId, tagConfigId: existingTag?.dbId, label: sensor.label,
                value: value, unit: sensor.unit, type: 'Low', message: msg,
                section: section as 'intake' | 'oht' | 'wtp',
              });
            }
          } else {
            alarmActiveSince.current.delete(`${sensorId}-ROCNoise`);
          }
        }
      }

      // --- MLTCV Layer 1: Numeric Precision (Rounding) ---
      let roundedValue = rawValueAdjusted;
      if (sensor.instrumentType === 'pt' || sensor.instrumentType === 'combined_pt' || sensor.instrumentType === 'lt' || sensor.instrumentType === 'ph' || sensor.instrumentType === 'chlorine') {
        roundedValue = Math.round(rawValueAdjusted * 100) / 100;
      } else if (sensor.instrumentType === 'flow' || sensor.instrumentType === 'kw' || sensor.instrumentType === 'turbidity') {
        roundedValue = Math.round(rawValueAdjusted * 10) / 10;
      }

      const displayValue = roundedValue;
      latestValues.set(sensorId, displayValue);

      // --- MLTCV Layer 3: Level vs Flow Validation (Echo Jitter Protection) ---
      const hasMeteredInflow =
        sensorId === 'WTP-LT-CW' || (sensorId.startsWith('OHT') && sensorId.endsWith('-LT'));
      if (hasMeteredInflow && prevVal !== null && isTagFreshlyConnected(existingTag, nowTime)) {
        const levelDelta = displayValue - prevVal;
        if (levelDelta > 1.0) { // level rose by > 1.0%
          let isFlowActive = false;
          if (sensorId === 'WTP-LT-CW') {
            const flowIn = latestValues.get('WTP-Flow-IN') || 0;
            isFlowActive = flowIn > 2.0;
          } else if (sensorId.startsWith('OHT') && sensorId.endsWith('-LT')) {
            const ohtNum = sensorId.match(/OHT(\d+)/)?.[1];
            if (ohtNum) {
              const flowIn = latestValues.get(`OHT${ohtNum}-Flow-IN`) || 0;
              isFlowActive = flowIn > 2.0;
            }
          }
          
          if (!isFlowActive) {
            // Level rose, but inflow is 0 -> physically impossible! Ultrasonic Echo Jitter.
            const jitterKey = `${sensorId}-EchoJitter`;
            const jitterStart = alarmActiveSince.current.get(jitterKey);
            if (!jitterStart) {
              alarmActiveSince.current.set(jitterKey, nowTime);
              const msg = `Telemetry Fault: Level Sensor Echo Jitter detected on ${sensor.label} (Level increased by ${levelDelta.toFixed(2)}% while inlet flow is zero)`;
              addAlarm({
                tagId: sensorId, tagConfigId: existingTag?.dbId, label: sensor.label,
                value: displayValue, unit: sensor.unit, type: 'Low', message: msg,
                section: section as 'intake' | 'oht' | 'wtp',
              });
            }
            // Suppress standard High Level alarms during echo jitter!
            alarmActiveSince.current.delete(`${sensorId}-High`);
          } else {
            alarmActiveSince.current.delete(`${sensorId}-EchoJitter`);
          }
        }
      }

      // --- TDM Case C: Sensor Frozen Check ---
      const lastValEntry = lastValueTracker.current.get(sensorId);
      let sectionFlowActive = false;
      if (section === 'intake') {
        const flowTag = intakeTagsRef.current.find(t => t.id === 'INT-Flow');
        const flowVal = latestValues.get('INT-Flow') ?? (flowTag ? flowTag.value : 0);
        sectionFlowActive = isFreshOrIncoming(flowTag, 'INT-Flow') && flowVal > 10.0;
      } else if (section === 'wtp') {
        const flowTag = wtpTagsRef.current.find(t => t.id === 'WTP-Flow-IN');
        const flowVal = latestValues.get('WTP-Flow-IN') ?? (flowTag ? flowTag.value : 0);
        sectionFlowActive = isFreshOrIncoming(flowTag, 'WTP-Flow-IN') && flowVal > 10.0;
      }
      
      if (sensor.type === 'analog' && sectionFlowActive) {
        if (!lastValEntry || lastValEntry.value !== value) {
          lastValueTracker.current.set(sensorId, { value, timestamp: nowTime });
          alarmActiveSince.current.delete(`${sensorId}-Frozen`);
        } else if (nowTime - lastValEntry.timestamp > 30 * 60 * 1000) {
          const frozenKey = `${sensorId}-Frozen`;
          const frozenStart = alarmActiveSince.current.get(frozenKey);
          if (!frozenStart) {
            alarmActiveSince.current.set(frozenKey, nowTime);
            const msg = `Telemetry Fault: ${sensor.label} (${sensorId}) is frozen at exactly ${displayValue.toFixed(2)} ${sensor.unit} (No signal jitter for 30 min)`;
            addAlarm({
              tagId: sensorId, tagConfigId: existingTag?.dbId, label: sensor.label,
              value: displayValue, unit: sensor.unit, type: 'Low', message: msg,
              section: section as 'intake' | 'oht' | 'wtp',
            });
          }
        }
      } else {
        lastValueTracker.current.set(sensorId, { value, timestamp: nowTime });
        alarmActiveSince.current.delete(`${sensorId}-Frozen`);
      }

      // --- Standard Alarm validation (with 15s Debounce, Suppression & Watchdog blocks) ---
      const isTagConnected = existingTag ? isFreshOrIncoming(existingTag, sensorId) : true;
      if (existingTag && sensor.type === 'analog' && isTagConnected) {
        const defaults = getDefaultSetpoints(sensor);
        const highThreshold = existingTag.highSetpoint ?? defaults.high ?? existingTag.max;
        const lowThreshold = existingTag.lowSetpoint ?? defaults.low ?? existingTag.min;
        const alarmEnabled = existingTag.alarmEnabled !== false;

        const isLowAlarm = lowThreshold !== null && displayValue < lowThreshold;
        const isHighAlarm = highThreshold !== null && displayValue > highThreshold;

        // Suppress alarms if pressure is low but pump is stopped (Condition 2)
        let suppressed = false;
        if (isLowAlarm && (sensor.instrumentType === 'pt' || sensor.instrumentType === 'combined_pt')) {
          suppressed = isPressureSuppressed(sensorId, tags, latestValues, incomingSensorIds, nowTime);
        }

        // MLTCV Layer 3: Low Pressure Consensus check
        if (isLowAlarm && (sensor.instrumentType === 'pt' || sensor.instrumentType === 'combined_pt')) {
          let hasFlow = false;
          if (section === 'intake') {
            const flowTag = tags.find(t => t.id === 'INT-Flow');
            hasFlow = isFreshOrIncoming(flowTag, 'INT-Flow') && (latestValues.get('INT-Flow') || 0) > 5.0;
          } else if (section === 'wtp') {
            const flowTag = tags.find(t => t.id === 'WTP-Flow-IN');
            hasFlow = isFreshOrIncoming(flowTag, 'WTP-Flow-IN') && (latestValues.get('WTP-Flow-IN') || 0) > 5.0;
          }
          if (!hasFlow) suppressed = true; // Block low pressure alarm if pump is not pumping
        }

        const activeAlarmType = !suppressed && isHighAlarm ? 'High' : (!suppressed && isLowAlarm ? 'Low' : null);

        if (alarmEnabled && activeAlarmType) {
          const alarmKey = `${sensorId}-${activeAlarmType}`;
          const activeTime = alarmActiveSince.current.get(alarmKey);
          
          if (!activeTime) {
            alarmActiveSince.current.set(alarmKey, nowTime); // Start 15s debounce
          } else if (nowTime - activeTime > 15000) {
            const threshold = activeAlarmType === 'High' ? highThreshold : lowThreshold;
            const msg = `Alarm: ${existingTag.label} ${activeAlarmType} (${displayValue.toFixed(2)} ${existingTag.unit}) - Threshold: ${threshold}`;
            addAlarm({
              tagId: sensorId, tagConfigId: existingTag.dbId, label: existingTag.label,
              value: displayValue, unit: existingTag.unit, type: activeAlarmType, message: msg,
              section: section as 'intake' | 'oht' | 'wtp',
              highSetpoint: existingTag.highSetpoint ?? (defaults.high !== null ? defaults.high : undefined),
              lowSetpoint: existingTag.lowSetpoint ?? (defaults.low !== null ? defaults.low : undefined),
            });
          }
        } else {
          alarmActiveSince.current.delete(`${sensorId}-High`);
          alarmActiveSince.current.delete(`${sensorId}-Low`);
        }
      }

      // --- DSMC Rules ---
      let pumpValue = sensor.instrumentType === 'pt' ? (displayValue > 1.5 ? 1 : 0) : null;
      
      if (sensor.instrumentType === 'pt' && pumpValue === 0) {
        // DSMC Rule 1: Flow-based status correction
        let isFlowActive = false;
        if (section === 'intake') {
          const intFlowTag = tags.find(t => t.id === 'INT-Flow');
          const intakeFlow = isFreshOrIncoming(intFlowTag, 'INT-Flow') ? (latestValues.get('INT-Flow') || 0) : 0;
          const crossWtpFlowTag = wtpTagsRef.current.find(t => t.id === 'WTP-Flow-IN');
          const wtpFlowIn = isTagFreshlyConnected(crossWtpFlowTag, nowTime) ? crossWtpFlowTag!.value : 0;
          isFlowActive = intakeFlow > 10.0 || wtpFlowIn > 10.0;
        } else if (section === 'wtp') {
          const wtpFlowTag = tags.find(t => t.id === 'WTP-Flow-IN');
          const wtpFlowIn = isFreshOrIncoming(wtpFlowTag, 'WTP-Flow-IN') ? (latestValues.get('WTP-Flow-IN') || 0) : 0;
          const crossIntFlowTag = intakeTagsRef.current.find(t => t.id === 'INT-Flow');
          const intakeFlow = isTagFreshlyConnected(crossIntFlowTag, nowTime) ? crossIntFlowTag!.value : 0;
          isFlowActive = wtpFlowIn > 10.0 || intakeFlow > 10.0;
        }

        if (isFlowActive) {
          const otherPtId = sensorId === 'INT-PT1' ? 'INT-PT2' : 
                             sensorId === 'INT-PT2' ? 'INT-PT1' : 
                             sensorId === 'WTP-PT1' ? 'WTP-PT2' : 
                             sensorId === 'WTP-PT2' ? 'WTP-PT1' : null;
          const otherPtVal = otherPtId ? (latestValues.get(otherPtId) || 0) : 0;
          
          if (otherPtVal <= 1.5) {
            pumpValue = 1; // Force ON
            const pumpId = PT_TO_PUMP_MAP[sensorId];
            if (pumpId) {
              const corrKey = `${pumpId}-StatusCorrection`;
              const corrStart = alarmActiveSince.current.get(corrKey);
              if (!corrStart) {
                alarmActiveSince.current.set(corrKey, nowTime);
                const msg = `Status Correction: ${pumpId} display status forced to ON (Flow is active, but pump pressure reads ${displayValue.toFixed(2)} Bar)`;
                addAlarm({
                  tagId: pumpId, tagConfigId: existingTag?.dbId, label: pumpId,
                  value: 1, unit: '', type: 'High', message: msg,
                  section: section as 'intake' | 'wtp',
                });
              }
            }
          }
        }
      }

      // DSMC Rule 2: Power-based status correction
      if (sensor.instrumentType === 'pt' && pumpValue === 1 && section === 'wtp') {
        const kwTag = tags.find(t => t.id === 'WTP-KW');
        const kwVal = latestValues.get('WTP-KW') || 0;
        const isKwHealthy = isFreshOrIncoming(kwTag, 'WTP-KW') && !kwTag?.notInstalled;
        if (isKwHealthy && kwVal < 2.0) {
          pumpValue = 0; // Force OFF
          const pumpId = PT_TO_PUMP_MAP[sensorId];
          if (pumpId) {
            alarmActiveSince.current.delete(`${pumpId}-DryRun`);
            alarmActiveSince.current.delete(`${pumpId}-Efficiency`);
          }
        }
      }

      // --- Pump Motor Short Cycling Watchdog (MCC Rule 2) ---
      const pumpId = PT_TO_PUMP_MAP[sensorId];
      if (pumpId && pumpValue !== null) {
        latestValues.set(pumpId, pumpValue);
        const prevPumpTag = tags.find(t => t.id === pumpId);
        const prevPumpValue = prevPumpTag ? prevPumpTag.value : 0;

        if (prevPumpValue === 0 && pumpValue === 1) {
          let starts = pumpStartHistory.current.get(pumpId) || [];
          starts.push(nowTime);
          starts = starts.filter(t => nowTime - t <= 10 * 60 * 1000);
          pumpStartHistory.current.set(pumpId, starts);
          
          if (starts.length > 5) {
            const cycleKey = `${pumpId}-ShortCycling`;
            const cycleStart = alarmActiveSince.current.get(cycleKey);
            if (!cycleStart) {
              alarmActiveSince.current.set(cycleKey, nowTime);
              const msg = `Mechanical Fault: Pump Short Cycling detected on ${pumpId} (Pump started ${starts.length} times in 10 minutes. Check valve leakage or level setpoint overlap suspected)`;
              addAlarm({
                tagId: pumpId, tagConfigId: prevPumpTag?.dbId, label: pumpId,
                value: starts.length, unit: 'starts', type: 'High', message: msg,
                section: section as 'intake' | 'wtp',
              });
            }
          }
        } else if (pumpValue === 0) {
          alarmActiveSince.current.delete(`${pumpId}-ShortCycling`);
        }
      }

      // Queue tag & derived pump updates for one atomic state commit after the loop
      pendingUpdates.set(sensorId, displayValue);
      if (pumpId && pumpValue !== null) {
        pendingUpdates.set(pumpId, pumpValue);
      }

      // Smart save decision: backend scada-ingest logs 5-minute snapshots steadily;
      // browser only writes immediate digital state_change or alarm threshold events
      // to prevent redundant analog bursts from filling the 500 MB database budget.
      const key = `${section}-${sensorId}`;
      const nowSave = Date.now();
      const abnormalNow = isAbnormalReading(sensor, displayValue);
      const decision = evaluateValidLogTransition(
        lastSaved.current.get(key),
        sensor.type,
        displayValue,
        abnormalNow,
        nowSave
      );

      if (decision.shouldQueue && decision.reason) {
        pendingLogs.current.push({
          tagId: sensorId, value: displayValue,
          section: section as 'oht' | 'intake' | 'wtp',
          topic, reason: decision.reason,
        });
      }
      if (decision.nextSaved) {
        lastSaved.current.set(key, decision.nextSaved);
      }
    }

    if (pendingUpdates.size > 0) {
      const packetTime = new Date(nowTime);
      lastMessageTime.current.set(stationKey, nowTime);
      recordStationPacket(stationKey, nowTime);

      for (const updatedTagId of pendingUpdates.keys()) {
        lastTagPacketMsRef.current.set(updatedTagId, nowTime);
        disconnectNotifiedRef.current.delete(updatedTagId);
      }

      if (section === 'oht') {
        ohtTagsRef.current = applyTagUpdates(ohtTagsRef.current, pendingUpdates, packetTime, topic);
      } else if (section === 'intake') {
        intakeTagsRef.current = applyTagUpdates(intakeTagsRef.current, pendingUpdates, packetTime, topic);
      } else if (section === 'wtp') {
        wtpTagsRef.current = applyTagUpdates(wtpTagsRef.current, pendingUpdates, packetTime, topic);
      }

      setter(prev => applyTagUpdates(prev, pendingUpdates, packetTime, topic));
    }

    // ==========================================
    // --- 9. Multi-Sensor Cross-Validation (MIV & Ultra-MIV) ---
    // ==========================================

    // -- MCC Watchdog Rule 1: Pump Duty-Standby Overload Alert --
    const checkDutyStandbyOverload = (p1Id: string, p2Id: string, secName: 'intake' | 'wtp') => {
      let p1Val = latestValues.get(p1Id);
      let p2Val = latestValues.get(p2Id);
      if (p1Val === undefined) p1Val = tags.find(t => t.id === p1Id)?.value || 0;
      if (p2Val === undefined) p2Val = tags.find(t => t.id === p2Id)?.value || 0;
      
      const isP1On = p1Val === 1;
      const isP2On = p2Val === 1;

      if (isP1On && isP2On) {
        const overloadKey = `${secName}-PumpOverload`;
        const overloadStart = alarmActiveSince.current.get(overloadKey);
        if (!overloadStart) {
          alarmActiveSince.current.set(overloadKey, nowTime);
        } else if (nowTime - overloadStart > 300000) {
          const t1 = tags.find(t => t.id === p1Id);
          const msg = `Process Warning: Pump Duty-Standby Overload (Both ${p1Id} and ${p2Id} are running simultaneously in ${secName}. Stuck MCC contactor or manual override suspected)`;
          addAlarm({
            tagId: p1Id, tagConfigId: t1?.dbId, label: 'Pump Overload',
            value: 2, unit: 'pumps', type: 'High', message: msg,
            section: secName,
          });
        }
      } else {
        alarmActiveSince.current.delete(`${secName}-PumpOverload`);
      }
    };

    if (section === 'intake') {
      checkDutyStandbyOverload('INT-Pump1', 'INT-Pump2', 'intake');
    } else if (section === 'wtp') {
      checkDutyStandbyOverload('WTP-Pump1', 'WTP-Pump2', 'wtp');
    }

    // -- Ultra-MIV Rule 1: Pump Cavitation / Air Lock Check --
    const checkCavitation = (ptId: string) => {
      const ptVal = latestValues.get(ptId);
      if (ptVal === undefined || ptVal <= 1.2) {
        pressureHistory.current.delete(ptId);
        alarmActiveSince.current.delete(`${ptId}-Cavitation`);
        return;
      }
      let history = pressureHistory.current.get(ptId) || [];
      history.push({ value: ptVal, timestamp: nowTime });
      history = history.filter(h => nowTime - h.timestamp <= 15000);
      pressureHistory.current.set(ptId, history);

      if (history.length >= 5) {
        const values = history.map(h => h.value);
        const maxP = Math.max(...values);
        const minP = Math.min(...values);
        if (maxP - minP > 1.0) {
          const cavKey = `${ptId}-Cavitation`;
          const cavStart = alarmActiveSince.current.get(cavKey);
          if (!cavStart) {
            alarmActiveSince.current.set(cavKey, nowTime);
            const tag = tags.find(t => t.id === ptId);
            const msg = `Mechanical Fault: Pump Cavitation / Air Lock suspected on ${tag?.label || ptId} (Pressure fluctuates between ${minP.toFixed(2)} and ${maxP.toFixed(2)} Bar)`;
            addAlarm({
              tagId: ptId, tagConfigId: tag?.dbId, label: tag?.label || ptId,
              value: ptVal, unit: 'Bar', type: 'High', message: msg,
              section: section as 'intake' | 'wtp',
            });
          }
        }
      }
    };

    if (section === 'intake') {
      checkCavitation('INT-PT1');
      checkCavitation('INT-PT2');
    } else if (section === 'wtp') {
      checkCavitation('WTP-PT1');
      checkCavitation('WTP-PT2');
    }

    // -- Ultra-MIV Rule 2: Pipeline Burst Check --
    if (section === 'wtp') {
      const flowIn = latestValues.get('WTP-Flow-IN') || 0;
      const combinedPT = latestValues.get('WTP-CombinedPT1') || 0;
      const flowTag = tags.find(t => t.id === 'WTP-Flow-IN');
      const ptTag = tags.find(t => t.id === 'WTP-CombinedPT1');
      
      const isFlowActive = isFreshOrIncoming(flowTag, 'WTP-Flow-IN') && flowIn > 120.0;
      const isPressureLow = isFreshOrIncoming(ptTag, 'WTP-CombinedPT1') && combinedPT < 0.6;

      if (isFlowActive && isPressureLow && ptTag) {
        const burstKey = 'WTP-PipelineBurst';
        const burstStart = alarmActiveSince.current.get(burstKey);
        if (!burstStart) {
          alarmActiveSince.current.set(burstKey, nowTime);
        } else if (nowTime - burstStart > 45000) {
          const msg = `Critical Process Alert: Major Pipeline Burst / Leakage suspected (Flow: ${flowIn.toFixed(1)} m³/hr, pressure: ${combinedPT.toFixed(2)} Bar)`;
          addAlarm({
            tagId: 'WTP-CombinedPT1', tagConfigId: ptTag.dbId, label: 'Combined Pressure',
            value: combinedPT, unit: 'Bar', type: 'Low', message: msg,
            section: 'wtp',
          });
        }
      } else {
        alarmActiveSince.current.delete('WTP-PipelineBurst');
      }
    }

    // -- Ultra-MIV Rule 3: Level Sensor Turbulence Filter --
    const checkLevelTurbulence = (ltId: string) => {
      const ltVal = latestValues.get(ltId);
      if (ltVal === undefined) return;
      let history = levelHistory.current.get(ltId) || [];
      history.push({ value: ltVal, timestamp: nowTime });
      history = history.filter(h => nowTime - h.timestamp <= 5000);
      levelHistory.current.set(ltId, history);

      if (history.length >= 3) {
        const first = history[0].value;
        const last = history[history.length - 1].value;
        const delta = Math.abs(last - first);
        if (delta > 15.0) {
          const turbKey = `${ltId}-Turbulence`;
          const turbStart = alarmActiveSince.current.get(turbKey);
          if (!turbStart) {
            alarmActiveSince.current.set(turbKey, nowTime);
            const tag = tags.find(t => t.id === ltId);
            const msg = `Telemetry Warning: Level Sensor Turbulence / Jitter filter triggered on ${tag?.label || ltId} (fluctuation of ${delta.toFixed(1)}% ignored)`;
            addAlarm({
              tagId: ltId, tagConfigId: tag?.dbId, label: tag?.label || ltId,
              value: ltVal, unit: tag?.unit || '%', type: 'Low', message: msg,
              section: section as 'intake' | 'wtp',
            });
          }
        }
      }
    };

    if (section === 'oht') {
      const ohtNum = subsection?.match(/OHT-(\d+)/)?.[1];
      if (ohtNum) checkLevelTurbulence(`OHT${ohtNum}-LT`);
    } else if (section === 'wtp') {
      checkLevelTurbulence('WTP-LT-CW');
    }

    // -- Ultra-MIV Rule 4: Impeller Wear / Low Pump Output Detector (FDHE Fallback) --
    if (section === 'wtp') {
      const flowIn = latestValues.get('WTP-Flow-IN') || 0;
      const kwVal = latestValues.get('WTP-KW') || 0;
      
      const checkPumpEfficiency = (ptId: string, pumpId: string) => {
        const ptVal = latestValues.get(ptId) || 0;
        const ptTag = tags.find(t => t.id === ptId);
        
        const isPtActive = isFreshOrIncoming(ptTag, ptId) && ptVal > 1.8;
        const kwTag = tags.find(t => t.id === 'WTP-KW');
        const isKwActive = isFreshOrIncoming(kwTag, 'WTP-KW') && !kwTag?.notInstalled && kwVal > 10.0;
        const kwMissing = !kwTag || kwTag.notInstalled || !isFreshOrIncoming(kwTag, 'WTP-KW');
        
        const isPumpRunning = isPtActive && (isKwActive || kwMissing);
        const flowTag = tags.find(t => t.id === 'WTP-Flow-IN');
        const isFlowLow = isFreshOrIncoming(flowTag, 'WTP-Flow-IN') && flowIn < 40.0;

        if (isPumpRunning && isFlowLow) {
          const effKey = `${pumpId}-Efficiency`;
          const effStart = alarmActiveSince.current.get(effKey);
          if (!effStart) {
            alarmActiveSince.current.set(effKey, nowTime);
          } else if (nowTime - effStart > 120000) {
            const msg = `Mechanical Alert: Low Pump Output suspected on ${pumpId} (Pressure: ${ptVal.toFixed(2)} Bar, flow: ${flowIn.toFixed(1)} m³/hr. ${kwMissing ? 'Note: Energy meter uninstalled/offline' : `Consumption: ${kwVal.toFixed(1)} kW`})`;
            addAlarm({
              tagId: pumpId, tagConfigId: ptTag?.dbId, label: pumpId,
              value: ptVal, unit: 'Bar', type: 'Low', message: msg,
              section: 'wtp',
            });
          }
        } else {
          alarmActiveSince.current.delete(`${pumpId}-Efficiency`);
        }
      };
      checkPumpEfficiency('WTP-PT1', 'WTP-Pump1');
      checkPumpEfficiency('WTP-PT2', 'WTP-Pump2');
    }

    // -- Ultra-MIV Rule 5: Sump / Reservoir Mass Balance Check --
    if (section === 'wtp') {
      const flowIn = latestValues.get('WTP-Flow-IN') || 0;
      const level = latestValues.get('WTP-LT-CW') || 0;
      
      const pump1Val = latestValues.get('WTP-Pump1') || 0;
      const pump2Val = latestValues.get('WTP-Pump2') || 0;
      const arePumpsOff = pump1Val === 0 && pump2Val === 0;
      
      const flowTag = tags.find(t => t.id === 'WTP-Flow-IN');
      const ltTag = tags.find(t => t.id === 'WTP-LT-CW');
      
      const isFlowActive = isFreshOrIncoming(flowTag, 'WTP-Flow-IN') && flowIn > 40.0;
      const isLtHealthy = Boolean(ltTag && isFreshOrIncoming(ltTag, 'WTP-LT-CW'));
      
      if (isFlowActive && isLtHealthy && ltTag && arePumpsOff) {
        const tracker = massBalanceTracker.current.get('WTP-LT-CW');
        if (!tracker) {
          massBalanceTracker.current.set('WTP-LT-CW', { startLevel: level, timestamp: nowTime });
        } else if (nowTime - tracker.timestamp > 15 * 60 * 1000) {
          const levelDiff = level - tracker.startLevel;
          if (levelDiff < 1.0) {
            const mbKey = 'WTP-SumpMassBalance';
            const mbStart = alarmActiveSince.current.get(mbKey);
            if (!mbStart) {
              alarmActiveSince.current.set(mbKey, nowTime);
              const msg = `Process Warning: Sump Mass Balance Discrepancy (Active inflow ${flowIn.toFixed(1)} m³/hr, pumps OFF, but level is not rising. Sump leak or level sensor fault suspected)`;
              addAlarm({
                tagId: 'WTP-LT-CW', tagConfigId: ltTag.dbId, label: 'CWR Level',
                value: level, unit: '%', type: 'Low', message: msg,
                section: 'wtp',
              });
            }
          } else {
            massBalanceTracker.current.set('WTP-LT-CW', { startLevel: level, timestamp: nowTime });
            alarmActiveSince.current.delete('WTP-SumpMassBalance');
          }
        }
      } else {
        massBalanceTracker.current.delete('WTP-LT-CW');
        alarmActiveSince.current.delete('WTP-SumpMassBalance');
      }
    }

    // -- Ultra-MIV Rule 6: OHT Mass Balance Check --
    if (section === 'oht') {
      const ohtNum = subsection?.match(/OHT-(\d+)/)?.[1];
      if (ohtNum) {
        const flowId = `OHT${ohtNum}-Flow-IN`;
        const ltId = `OHT${ohtNum}-LT`;
        
        const flowIn = latestValues.get(flowId) || 0;
        const level = latestValues.get(ltId) || 0;
        
        const flowTag = tags.find(t => t.id === flowId);
        const ltTag = tags.find(t => t.id === ltId);
        
        const isFlowActive = isFreshOrIncoming(flowTag, flowId) && flowIn > 15.0;
        const isLtHealthy = Boolean(ltTag && isFreshOrIncoming(ltTag, ltId));
        
        if (isFlowActive && isLtHealthy && ltTag) {
          const tracker = massBalanceTracker.current.get(ltId);
          if (!tracker) {
            massBalanceTracker.current.set(ltId, { startLevel: level, timestamp: nowTime });
          } else if (nowTime - tracker.timestamp > 10 * 60 * 1000) {
            const levelDiff = level - tracker.startLevel;
            if (levelDiff < -2.0) {
              const mbKey = `${ltId}-MassBalance`;
              const mbStart = alarmActiveSince.current.get(mbKey);
              if (!mbStart) {
                alarmActiveSince.current.set(mbKey, nowTime);
                const msg = `Process Warning: OHT ${ohtNum} Mass Balance Discrepancy (Active inlet flow ${flowIn.toFixed(1)} m³/hr, but tank level is decreasing. Leakage or abnormal distribution suspected)`;
                addAlarm({
                  tagId: ltId, tagConfigId: ltTag.dbId, label: ltTag.label,
                  value: level, unit: '%', type: 'Low', message: msg,
                  section: 'oht',
                });
              }
            } else {
              massBalanceTracker.current.set(ltId, { startLevel: level, timestamp: nowTime });
              alarmActiveSince.current.delete(`${ltId}-MassBalance`);
            }
          }
        } else {
          massBalanceTracker.current.delete(ltId);
          alarmActiveSince.current.delete(`${ltId}-MassBalance`);
        }
      }
    }

    // -- Ultra-MIV Rule 7: Water Quality Potability Safety Alert --
    if (section === 'wtp') {
      const flowIn = latestValues.get('WTP-Flow-IN') ?? 0;
      const ph = latestValues.get('WTP-PH') ?? 7.0;
      const chlorine = latestValues.get('WTP-CL') ?? 0.5;
      const turbidity = latestValues.get('WTP-TA') ?? 1.0;
      
      const flowTag = tags.find(t => t.id === 'WTP-Flow-IN');
      const phTag = tags.find(t => t.id === 'WTP-PH');
      const clTag = tags.find(t => t.id === 'WTP-CL');
      const taTag = tags.find(t => t.id === 'WTP-TA');
      
      const isFlowActive = isFreshOrIncoming(flowTag, 'WTP-Flow-IN') && flowIn > 15.0;
      const isPhHealthy = Boolean(phTag && isFreshOrIncoming(phTag, 'WTP-PH'));
      const isClHealthy = Boolean(clTag && isFreshOrIncoming(clTag, 'WTP-CL'));
      const isTaHealthy = Boolean(taTag && isFreshOrIncoming(taTag, 'WTP-TA'));
      
      if (isFlowActive && isPhHealthy && isClHealthy && isTaHealthy && phTag) {
        const isPhUnsafe = ph < 6.5 || ph > 8.5;
        const isClUnsafe = chlorine < 0.2 || chlorine > 1.5;
        const isTaUnsafe = turbidity > 5.0;
        
        if (isPhUnsafe || isClUnsafe || isTaUnsafe) {
          const wqKey = 'WTP-WaterQualitySafety';
          const wqStart = alarmActiveSince.current.get(wqKey);
          if (!wqStart) {
            alarmActiveSince.current.set(wqKey, nowTime);
          } else if (nowTime - wqStart > 600000) {
            let reasonStr = '';
            if (isPhUnsafe) reasonStr += `pH ${ph.toFixed(2)} out of bounds (6.5-8.5). `;
            if (isClUnsafe) reasonStr += `Chlorine ${chlorine.toFixed(2)} mg/L out of bounds (0.2-1.5). `;
            if (isTaUnsafe) reasonStr += `Turbidity ${turbidity.toFixed(1)} NTU exceeds 5.0 limit. `;
            
            const msg = `Water Quality Alert: Active Water Pumping Violates Potable Standards! Reason: ${reasonStr.trim()} (Flow: ${flowIn.toFixed(1)} m³/hr)`;
            addAlarm({
              tagId: 'WTP-PH', tagConfigId: phTag.dbId, label: 'pH Analyzer',
              value: ph, unit: 'pH', type: 'High', message: msg,
              section: 'wtp',
            });
          }
        } else {
          alarmActiveSince.current.delete('WTP-WaterQualitySafety');
        }
      } else {
        alarmActiveSince.current.delete('WTP-WaterQualitySafety');
      }
    }

    // -- Ultra-MIV Rule 8: OHT Inlet Check-Valve Leakage / Backflow Alert --
    if (section === 'oht') {
      const ohtNum = subsection?.match(/OHT-(\d+)/)?.[1];
      if (ohtNum) {
        const flowId = `OHT${ohtNum}-Flow-IN`;
        const flowIn = latestValues.get(flowId) || 0;
        const flowTag = tags.find(t => t.id === flowId);
        
        // Check if all pumping stations are OFF
        const intFlowTag = intakeTagsRef.current.find(t => t.id === 'INT-Flow');
        const wtpFlowTag = wtpTagsRef.current.find(t => t.id === 'WTP-Flow-IN');
        const intakeFlow = isTagFreshlyConnected(intFlowTag, nowTime) ? intFlowTag!.value : 0;
        const wtpFlow = isTagFreshlyConnected(wtpFlowTag, nowTime) ? wtpFlowTag!.value : 0;
        const arePumpsOff = intakeFlow < 2.0 && wtpFlow < 2.0;
        
        if (arePumpsOff && flowTag && isFreshOrIncoming(flowTag, flowId) && flowIn > 5.0) {
          const leakKey = `${flowId}-BackflowLeak`;
          const leakStart = alarmActiveSince.current.get(leakKey);
          if (!leakStart) {
            alarmActiveSince.current.set(leakKey, nowTime);
          } else if (nowTime - leakStart > 120000) { // 2 minutes continuous
            const msg = `Process Fault: OHT ${ohtNum} Inlet Line Backflow suspected (Pumps are OFF, but inlet flow shows ${flowIn.toFixed(1)} m³/hr. Check valve passing or gravity main siphoning suspected)`;
            addAlarm({
              tagId: flowId, tagConfigId: flowTag.dbId, label: flowTag.label,
              value: flowIn, unit: 'm³/hr', type: 'High', message: msg,
              section: 'oht',
            });
          }
        } else {
          alarmActiveSince.current.delete(`${flowId}-BackflowLeak`);
        }
      }
    }

    // -- Ultra-MIV Rule 9: Raw Water Transmission Pipeline Friction / Clogging Detector --
    if (section === 'intake') {
      const intFlow = latestValues.get('INT-Flow') || 0;
      const combinedPT = latestValues.get('INT-CombinedPT') || 0;
      
      const flowTag = tags.find(t => t.id === 'INT-Flow');
      const ptTag = tags.find(t => t.id === 'INT-CombinedPT');
      
      const isFlowNormal = isFreshOrIncoming(flowTag, 'INT-Flow') && intFlow >= 60.0 && intFlow <= 100.0;
      const isPTConnected = Boolean(ptTag && isFreshOrIncoming(ptTag, 'INT-CombinedPT'));
      
      if (isFlowNormal && isPTConnected && ptTag) {
        const headLoss = combinedPT - 0.8; // 0.8 Bar is static elevation head
        if (headLoss > 3.5) { // Normal pipeline head loss is ~2.0 Bar. >3.5 indicates friction build-up/clogging.
          const frictionKey = 'INT-PipelineFriction';
          const frictionStart = alarmActiveSince.current.get(frictionKey);
          if (!frictionStart) {
            alarmActiveSince.current.set(frictionKey, nowTime);
          } else if (nowTime - frictionStart > 600000) { // 10 minutes continuous
            const msg = `Mechanical Warning: High Pipe Friction / Pipeline Clogging suspected (Head loss is abnormally high: ${headLoss.toFixed(2)} Bar at flow ${intFlow.toFixed(1)} m³/hr. Check for pipeline siltation or partially closed inline valves)`;
            addAlarm({
              tagId: 'INT-CombinedPT', tagConfigId: ptTag.dbId, label: 'Combined Pressure',
              value: combinedPT, unit: 'Bar', type: 'High', message: msg,
              section: 'intake',
            });
          }
        } else {
          alarmActiveSince.current.delete('INT-PipelineFriction');
        }
      } else {
        alarmActiveSince.current.delete('INT-PipelineFriction');
      }
    }

    // -- Ultra-MIV Rule 10: Chemical Dosing Pump Discrepancy Detector --
    if (section === 'wtp') {
      const flowIn = latestValues.get('WTP-Flow-IN') || 0;
      const chlorine = latestValues.get('WTP-CL') || 0;
      
      const flowTag = tags.find(t => t.id === 'WTP-Flow-IN');
      const clTag = tags.find(t => t.id === 'WTP-CL');
      
      const isFlowActive = isFreshOrIncoming(flowTag, 'WTP-Flow-IN') && flowIn > 30.0;
      const isClConnected = Boolean(clTag && isFreshOrIncoming(clTag, 'WTP-CL'));
      
      if (isFlowActive && isClConnected && clTag) {
        // We track WTP-CL rate of change over 2 minutes
        let history = levelHistory.current.get('WTP-CL-Dosing') || [];
        history.push({ value: chlorine, timestamp: nowTime });
        history = history.filter(h => nowTime - h.timestamp <= 120000); // 2 minutes
        levelHistory.current.set('WTP-CL-Dosing', history);
        
        if (history.length >= 3) {
          const first = history[0].value;
          const last = history[history.length - 1].value;
          
          if (first > 0) {
            const pctChange = (Math.abs(last - first) / first) * 100;
            if (pctChange > 50.0) { // Residual chlorine changed by > 50% under stable flow
              const dosingKey = 'WTP-DosingPumpDiscrepancy';
              const dosingStart = alarmActiveSince.current.get(dosingKey);
              if (!dosingStart) {
                alarmActiveSince.current.set(dosingKey, nowTime);
                const msg = `Chemical Alert: Dosing Pump Fault suspected (Treated chlorine changed rapidly from ${first.toFixed(2)} to ${last.toFixed(2)} mg/L in 2 minutes while flow remained stable at ${flowIn.toFixed(1)} m³/hr)`;
                addAlarm({
                  tagId: 'WTP-CL', tagConfigId: clTag.dbId, label: 'Chlorine Analyzer',
                  value: chlorine, unit: 'mg/L', type: 'High', message: msg,
                  section: 'wtp',
                });
              }
            } else {
              alarmActiveSince.current.delete('WTP-DosingPumpDiscrepancy');
            }
          }
        }
      } else {
        levelHistory.current.delete('WTP-CL-Dosing');
        alarmActiveSince.current.delete('WTP-DosingPumpDiscrepancy');
      }
    }

    // -- Ultra-MIV Rule 11: Dry-Run vs Sump Empty Consensus (FDHE Fallback) --
    const checkDryRun = (ptId: string, pumpId: string, flowTagId: string, minFlow: number) => {
      const ptVal = latestValues.get(ptId) || 0;
      const flowVal = latestValues.get(flowTagId) || 0;
      const ptTag = tags.find(t => t.id === ptId);
      const flowTag = tags.find(t => t.id === flowTagId);

      const isPtHigh = isFreshOrIncoming(ptTag, ptId) && ptVal > 1.8;
      const isFlowNearZero = isFreshOrIncoming(flowTag, flowTagId) && flowVal < minFlow;

      if (isPtHigh && isFlowNearZero) {
        // MLTCV Layer 3: Check Sump level to isolate empty sump shutdown (normal) vs closed valve fault
        let isSumpLow = false;
        if (section === 'intake') {
          const ltTag = tags.find(t => t.id === 'INT-LT');
          const isLtAvailable = isFreshOrIncoming(ltTag, 'INT-LT');
          const sumpLevel = latestValues.get('INT-LT') ?? 0;
          isSumpLow = Boolean(isLtAvailable) && sumpLevel < 15.0; // 15% of 100%
        } else if (section === 'wtp') {
          const ltTag = tags.find(t => t.id === 'WTP-LT-CW');
          const isLtAvailable = isFreshOrIncoming(ltTag, 'WTP-LT-CW');
          const sumpLevel = latestValues.get('WTP-LT-CW') ?? 0;
          isSumpLow = Boolean(isLtAvailable) && sumpLevel < 15.0; // 15% of 100%
        }
        
        if (isSumpLow) {
          // Sump level is too low. Pumping stopped normally because suction is empty. Suppress dry-run alarm.
          alarmActiveSince.current.delete(`${pumpId}-DryRun`);
          return;
        }

        const dryKey = `${pumpId}-DryRun`;
        const dryStart = alarmActiveSince.current.get(dryKey);
        if (!dryStart) {
          alarmActiveSince.current.set(dryKey, nowTime);
        } else if (nowTime - dryStart > 60000) {
          const msg = `Mechanical Fault: Dry Run or Closed Discharge Valve suspected on ${pumpId} (High pressure ${ptVal.toFixed(2)} Bar, zero flow ${flowVal.toFixed(1)} m³/hr)`;
          addAlarm({
            tagId: pumpId, tagConfigId: ptTag?.dbId, label: pumpId,
            value: ptVal, unit: 'Bar', type: 'High', message: msg,
            section: section as 'intake' | 'wtp',
          });
        }
      } else {
        alarmActiveSince.current.delete(`${pumpId}-DryRun`);
      }
    };

    if (section === 'intake') {
      checkDryRun('INT-PT1', 'INT-Pump1', 'INT-Flow', 2.0);
      checkDryRun('INT-PT2', 'INT-Pump2', 'INT-Flow', 2.0);
    } else if (section === 'wtp') {
      checkDryRun('WTP-PT1', 'WTP-Pump1', 'WTP-Flow-IN', 2.0);
      checkDryRun('WTP-PT2', 'WTP-Pump2', 'WTP-Flow-IN', 2.0);
    }

    // -- MIV Rule 2 & 3: Flow active but pressure/level at 0 (Sensor Discrepancy) --
    if (section === 'intake') {
      const flowVal = latestValues.get('INT-Flow') || 0;
      const pt1 = latestValues.get('INT-PT1') || 0;
      const pt2 = latestValues.get('INT-PT2') || 0;
      const level = latestValues.get('INT-LT') || 0;

      const flowTag = tags.find(t => t.id === 'INT-Flow');
      const pt1Tag = tags.find(t => t.id === 'INT-PT1');
      const pt2Tag = tags.find(t => t.id === 'INT-PT2');
      const ltTag = tags.find(t => t.id === 'INT-LT');

      const isFlowActive = isFreshOrIncoming(flowTag, 'INT-Flow') && flowVal > 15.0;

      if (isFlowActive && pt1Tag && isFreshOrIncoming(pt1Tag, 'INT-PT1') && pt2Tag && isFreshOrIncoming(pt2Tag, 'INT-PT2') && pt1 < 0.2 && pt2 < 0.2) {
        const ptDiscKey = 'INT-PTDiscrepancy';
        const ptDiscStart = alarmActiveSince.current.get(ptDiscKey);
        if (!ptDiscStart) {
          alarmActiveSince.current.set(ptDiscKey, nowTime);
        } else if (nowTime - ptDiscStart > 30000) {
          const msg = `Telemetry Fault: Intake Pressure Transmitters Discrepancy (Flow active ${flowVal.toFixed(1)} m³/hr, but both pressures read < 0.2 Bar)`;
          addAlarm({
            tagId: 'INT-CombinedPT', tagConfigId: pt1Tag.dbId, label: 'Combined Pressure',
            value: 0, unit: 'Bar', type: 'Low', message: msg,
            section: 'intake',
          });
        }
      } else {
        alarmActiveSince.current.delete('INT-PTDiscrepancy');
      }

      if (isFlowActive && ltTag && isFreshOrIncoming(ltTag, 'INT-LT') && level < 5.0) { // 5% of 100%
        const ltDiscKey = 'INT-LTDiscrepancy';
        const ltDiscStart = alarmActiveSince.current.get(ltDiscKey);
        if (!ltDiscStart) {
          alarmActiveSince.current.set(ltDiscKey, nowTime);
        } else if (nowTime - ltDiscStart > 30000) {
          const msg = `Telemetry Fault: Intake Suction Level Discrepancy (Flow active ${flowVal.toFixed(1)} m³/hr, but level sensor reads near-empty ${level.toFixed(1)}%)`;
          addAlarm({
            tagId: 'INT-LT', tagConfigId: ltTag.dbId, label: 'Intake Level',
            value: level, unit: '%', type: 'Low', message: msg,
            section: 'intake',
          });
        }
      } else {
        alarmActiveSince.current.delete('INT-LTDiscrepancy');
      }
    } else if (section === 'wtp') {
      const flowVal = latestValues.get('WTP-Flow-IN') || 0;
      const pt1 = latestValues.get('WTP-PT1') || 0;
      const pt2 = latestValues.get('WTP-PT2') || 0;
      const level = latestValues.get('WTP-LT-CW') || 0;

      const flowTag = tags.find(t => t.id === 'WTP-Flow-IN');
      const pt1Tag = tags.find(t => t.id === 'WTP-PT1');
      const pt2Tag = tags.find(t => t.id === 'WTP-PT2');
      const ltTag = tags.find(t => t.id === 'WTP-LT-CW');

      const isFlowActive = isFreshOrIncoming(flowTag, 'WTP-Flow-IN') && flowVal > 15.0;

      if (isFlowActive && pt1Tag && isFreshOrIncoming(pt1Tag, 'WTP-PT1') && pt2Tag && isFreshOrIncoming(pt2Tag, 'WTP-PT2') && pt1 < 0.2 && pt2 < 0.2) {
        const ptDiscKey = 'WTP-PTDiscrepancy';
        const ptDiscStart = alarmActiveSince.current.get(ptDiscKey);
        if (!ptDiscStart) {
          alarmActiveSince.current.set(ptDiscKey, nowTime);
        } else if (nowTime - ptDiscStart > 30000) {
          const msg = `Telemetry Fault: WTP Discharge Pressures Discrepancy (Flow active ${flowVal.toFixed(1)} m³/hr, but both pressures read < 0.2 Bar)`;
          addAlarm({
            tagId: 'WTP-CombinedPT1', tagConfigId: pt1Tag.dbId, label: 'Combined Pressure',
            value: 0, unit: 'Bar', type: 'Low', message: msg,
            section: 'wtp',
          });
        }
      } else {
        alarmActiveSince.current.delete('WTP-PTDiscrepancy');
      }

      if (isFlowActive && ltTag && isFreshOrIncoming(ltTag, 'WTP-LT-CW') && level < 5.0) { // 5% of 100% CWR
        const ltDiscKey = 'WTP-LTDiscrepancy';
        const ltDiscStart = alarmActiveSince.current.get(ltDiscKey);
        if (!ltDiscStart) {
          alarmActiveSince.current.set(ltDiscKey, nowTime);
        } else if (nowTime - ltDiscStart > 30000) {
          const msg = `Telemetry Fault: WTP CWR Level Discrepancy (Flow active ${flowVal.toFixed(1)} m³/hr, but level sensor reads near-empty ${level.toFixed(1)}%)`;
          addAlarm({
            tagId: 'WTP-LT-CW', tagConfigId: ltTag.dbId, label: 'CWR Level',
            value: level, unit: '%', type: 'Low', message: msg,
            section: 'wtp',
          });
        }
      } else {
        alarmActiveSince.current.delete('WTP-LTDiscrepancy');
      }
    }

  }, [setIntakeTags, setOhtTags, setWtpTags, addAlarm]);

  return { processMqttMessage, startBatchWriter };
};
