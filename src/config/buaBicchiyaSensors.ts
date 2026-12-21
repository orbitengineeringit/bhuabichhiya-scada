/**
 * BHUA BICCHIYA SCADA - COMPLETE SENSOR CONFIGURATION
 * 
 * MQTT topic paths are loaded securely from the database at runtime.
 * Only topic keys (OHT1, OHT2, OHT3, INTAKE, WTP) are defined here.
 * 
 * OHT (×3): PT, Level, Flow In, Flow Out, Totalizer (computed)
 * Intake: PT1, PT2, CombinedPT, Level, Flow, Totalizer (computed), KW (not installed), Pump1, Pump2 (derived from PT)
 * WTP: PT1-PT4, CombinedPT1, CombinedPT2, LT_BW, LT_CW, Flow_IN, Flow_OUT, Totalizer (computed),
 *       PH_IN, TA_IN, PH, CL, TA, KW (not installed), Pump1-Pump4 (derived from PT)
 */

export type SectionType = 'oht' | 'intake' | 'wtp';

export interface BuaBicchiyaSensor {
  id: string;
  mqttKey: string;
  label: string;
  unit: string;
  min: number;
  max: number;
  section: SectionType;
  subsection?: string;
  type: 'analog' | 'digital' | 'totalizer';
  instrumentType: 'pt' | 'lt' | 'flow' | 'totalizer' | 'valve' | 'kw' | 'pump' | 'ph' | 'turbidity' | 'chlorine' | 'fcv' | 'combined_pt';
  notInstalled?: boolean;
  /** If this is a pump, which PT sensor ID drives its ON/OFF status */
  derivedFromPt?: string;
}

// ==================== OHT SENSORS ====================
// Each OHT has: PT, Level, Flow In, Flow Out, Totalizer (computed)
const createOhtSensors = (ohtNum: number): BuaBicchiyaSensor[] => {
  const prefix = `OHT${ohtNum}`;
  const sub = `OHT-${ohtNum}`;
  return [
    { id: `${prefix}-PT`, mqttKey: 'PT_01', label: 'Pressure (PT)', unit: 'Bar', min: 0, max: 10, section: 'oht', subsection: sub, type: 'analog', instrumentType: 'pt' },
    { id: `${prefix}-LT`, mqttKey: 'LEVEL', label: 'Level (LT)', unit: '%', min: 0, max: 100, section: 'oht', subsection: sub, type: 'analog', instrumentType: 'lt' },
    { id: `${prefix}-Flow-IN`, mqttKey: 'FLOW', label: 'Flow Meter (Inlet)', unit: 'm³/hr', min: 0, max: 50, section: 'oht', subsection: sub, type: 'analog', instrumentType: 'flow' },
    { id: `${prefix}-Flow-OUT`, mqttKey: 'FLOW_OUT', label: 'Flow Meter (Outlet)', unit: 'm³/hr', min: 0, max: 50, section: 'oht', subsection: sub, type: 'analog', instrumentType: 'flow', notInstalled: true },
    { id: `${prefix}-FCV`, mqttKey: 'FCV', label: 'Flow Control Valve', unit: '%', min: 0, max: 100, section: 'oht', subsection: sub, type: 'analog', instrumentType: 'fcv', notInstalled: true },
    { id: `${prefix}-Totalizer`, mqttKey: 'TOTALIZER', label: 'Totalizer', unit: 'm³', min: 0, max: 999999, section: 'oht', subsection: sub, type: 'totalizer', instrumentType: 'totalizer' },
  ];
};

export const OHT1_SENSORS = createOhtSensors(1);
export const OHT2_SENSORS = createOhtSensors(2);
export const OHT3_SENSORS = createOhtSensors(3);
export const ALL_OHT_SENSORS = [...OHT1_SENSORS, ...OHT2_SENSORS, ...OHT3_SENSORS];

// ==================== INTAKE SENSORS ====================
// PT1, PT2, CombinedPT, Level, Flow, Totalizer (computed), KW (not installed), 2 VT Pumps (derived from PT)
export const INTAKE_SENSORS: BuaBicchiyaSensor[] = [
  { id: 'INT-PT1', mqttKey: 'PT_01', label: 'Pressure 1 (PT)', unit: 'Bar', min: 0, max: 10, section: 'intake', type: 'analog', instrumentType: 'pt' },
  { id: 'INT-PT2', mqttKey: 'PT_02', label: 'Pressure 2 (PT)', unit: 'Bar', min: 0, max: 10, section: 'intake', type: 'analog', instrumentType: 'pt' },
  { id: 'INT-CombinedPT', mqttKey: 'PT_03', label: 'Combined Pressure (P1+P2)', unit: 'Bar', min: 0, max: 10, section: 'intake', type: 'analog', instrumentType: 'combined_pt' },
  { id: 'INT-LT', mqttKey: 'LEVEL', label: 'Level (LT)', unit: '%', min: 0, max: 100, section: 'intake', type: 'analog', instrumentType: 'lt' },
  { id: 'INT-Flow', mqttKey: 'FLOW', label: 'Flow Meter', unit: 'm³/hr', min: 0, max: 200, section: 'intake', type: 'analog', instrumentType: 'flow' },
  { id: 'INT-Totalizer', mqttKey: 'TOTALIZER', label: 'Totalizer', unit: 'm³', min: 0, max: 999999, section: 'intake', type: 'totalizer', instrumentType: 'totalizer' },
  { id: 'INT-KW', mqttKey: 'KW', label: 'Energy Meter', unit: 'kW', min: 0, max: 100, section: 'intake', type: 'analog', instrumentType: 'kw', notInstalled: true },
  { id: 'INT-Pump1', mqttKey: '', label: 'VT Pump 1', unit: '', min: 0, max: 1, section: 'intake', type: 'digital', instrumentType: 'pump', derivedFromPt: 'INT-PT1' },
  { id: 'INT-Pump2', mqttKey: '', label: 'VT Pump 2', unit: '', min: 0, max: 1, section: 'intake', type: 'digital', instrumentType: 'pump', derivedFromPt: 'INT-PT2' },
];

// ==================== WTP SENSORS ====================
export const WTP_SENSORS: BuaBicchiyaSensor[] = [
  // Levels
  { id: 'WTP-LT-BW', mqttKey: 'BW_LEVEL', label: 'Level - Backwash', unit: '%', min: 0, max: 100, section: 'wtp', type: 'analog', instrumentType: 'lt', notInstalled: true },
  { id: 'WTP-LT-CW', mqttKey: 'CWR_LEVEL', label: 'Level - Clear Water', unit: '%', min: 0, max: 100, section: 'wtp', type: 'analog', instrumentType: 'lt' },
  // Pressures (2 individual PTs + 1 combined)
  { id: 'WTP-PT1', mqttKey: 'PT_01', label: 'HT Pump 1 PT', unit: 'Bar', min: 0, max: 10, section: 'wtp', type: 'analog', instrumentType: 'pt' },
  { id: 'WTP-PT2', mqttKey: 'PT_02', label: 'HT Pump 2 PT', unit: 'Bar', min: 0, max: 10, section: 'wtp', type: 'analog', instrumentType: 'pt' },
  { id: 'WTP-CombinedPT1', mqttKey: 'PT_03', label: 'Combined Pressure (P1+P2)', unit: 'Bar', min: 0, max: 10, section: 'wtp', type: 'analog', instrumentType: 'combined_pt' },
  { id: 'WTP-PT3', mqttKey: 'CWR_PT_04', label: 'HT Pump 3 PT', unit: 'Bar', min: 0, max: 10, section: 'wtp', type: 'analog', instrumentType: 'pt', notInstalled: true },
  { id: 'WTP-PT4', mqttKey: 'CWR_PT_05', label: 'HT Pump 4 PT', unit: 'Bar', min: 0, max: 10, section: 'wtp', type: 'analog', instrumentType: 'pt', notInstalled: true },
  { id: 'WTP-CombinedPT2', mqttKey: 'CWR_PT_06', label: 'Combined Pressure (P3+P4)', unit: 'Bar', min: 0, max: 10, section: 'wtp', type: 'analog', instrumentType: 'combined_pt', notInstalled: true },
  // Flow (Inlet + Outlet)
  { id: 'WTP-Flow-IN', mqttKey: 'FLOW', label: 'Flow Meter (Inlet)', unit: 'm³/hr', min: 0, max: 200, section: 'wtp', type: 'analog', instrumentType: 'flow' },
  { id: 'WTP-Flow-OUT', mqttKey: 'FLOW_OUT', label: 'Flow Meter (Outlet)', unit: 'm³/hr', min: 0, max: 200, section: 'wtp', type: 'analog', instrumentType: 'flow', notInstalled: true },
  { id: 'WTP-Totalizer', mqttKey: 'TOTALIZER', label: 'Totalizer', unit: 'm³', min: 0, max: 999999, section: 'wtp', type: 'totalizer', instrumentType: 'totalizer' },
  // Inlet analyzers (not installed in this WTP)
  { id: 'WTP-PH-IN', mqttKey: 'RAW_PH', label: 'pH Analyzer (Inlet)', unit: 'pH', min: 0, max: 14, section: 'wtp', subsection: 'inlet', type: 'analog', instrumentType: 'ph', notInstalled: true },
  { id: 'WTP-TA-IN', mqttKey: 'RAW_TR', label: 'Turbidity (Inlet)', unit: 'NTU', min: 0, max: 100, section: 'wtp', subsection: 'inlet', type: 'analog', instrumentType: 'turbidity', notInstalled: true },
  // Outlet analyzers
  { id: 'WTP-PH', mqttKey: 'PH', label: 'pH Analyzer (Outlet)', unit: 'pH', min: 0, max: 14, section: 'wtp', subsection: 'outlet', type: 'analog', instrumentType: 'ph' },
  { id: 'WTP-CL', mqttKey: 'CL', label: 'Chlorine (Outlet)', unit: 'mg/L', min: 0, max: 5, section: 'wtp', subsection: 'outlet', type: 'analog', instrumentType: 'chlorine' },
  { id: 'WTP-TA', mqttKey: 'TR', label: 'Turbidity (Outlet)', unit: 'NTU', min: 0, max: 100, section: 'wtp', subsection: 'outlet', type: 'analog', instrumentType: 'turbidity' },
  // Energy Meter (MFM) - Not Installed
  { id: 'WTP-KW', mqttKey: 'KW', label: 'Energy Meter (MFM)', unit: 'kW', min: 0, max: 100, section: 'wtp', type: 'analog', instrumentType: 'kw', notInstalled: true },
  // Pumps (derived from PT status — no MQTT key)
  { id: 'WTP-Pump1', mqttKey: '', label: 'HT Pump 1', unit: '', min: 0, max: 1, section: 'wtp', type: 'digital', instrumentType: 'pump', derivedFromPt: 'WTP-PT1' },
  { id: 'WTP-Pump2', mqttKey: '', label: 'HT Pump 2', unit: '', min: 0, max: 1, section: 'wtp', type: 'digital', instrumentType: 'pump', derivedFromPt: 'WTP-PT2' },
  { id: 'WTP-Pump3', mqttKey: '', label: 'HT Pump 3', unit: '', min: 0, max: 1, section: 'wtp', type: 'digital', instrumentType: 'pump', derivedFromPt: 'WTP-PT3', notInstalled: true },
  { id: 'WTP-Pump4', mqttKey: '', label: 'HT Pump 4', unit: '', min: 0, max: 1, section: 'wtp', type: 'digital', instrumentType: 'pump', derivedFromPt: 'WTP-PT4', notInstalled: true },
];

// ==================== ALL SENSORS ====================
export const ALL_SENSORS = [...ALL_OHT_SENSORS, ...INTAKE_SENSORS, ...WTP_SENSORS];

// ==================== PT → PUMP DERIVATION MAP ====================
// When PT > 0, corresponding pump is ON
export const PT_TO_PUMP_MAP: Record<string, string> = {};
ALL_SENSORS.filter(s => s.derivedFromPt).forEach(pump => {
  PT_TO_PUMP_MAP[pump.derivedFromPt!] = pump.id;
});

// ==================== MQTT TOPICS ====================
export const MQTT_TOPIC_KEYS = ['OHT1','OHT2','OHT3','INTAKE','WTP'] as const;

// Default topics for Bhua Bicchiya plant — overridable from DB config
export const DEFAULT_MQTT_TOPICS: Record<string, string> = {
  INTAKE: 'Orbit/BICHIYA/INTAKE/0000000001',
  WTP:    'Orbit/BICHIYA/WTP/0000000001',
  OHT1:   'Orbit/BICHIYA/OHT01/0000000001',
  OHT2:   'Orbit/BICHIYA/OHT02/0000000001',
  OHT3:   'Orbit/BICHIYA/OHT03/0000000001',
};

// Mutable map — initialized with defaults, may be overridden from DB
export const MQTT_TOPICS: Record<string, string> = { ...DEFAULT_MQTT_TOPICS };

// Built dynamically when topics are loaded from DB
export const TOPIC_TO_SECTION: Record<string, { section: SectionType; subsection?: string }> = {
  'Orbit/BICHIYA/INTAKE/0000000001': { section: 'intake' },
  'Orbit/BICHIYA/WTP/0000000001': { section: 'wtp' },
  'Orbit/BICHIYA/OHT01/0000000001': { section: 'oht', subsection: 'OHT-1' },
  'Orbit/BICHIYA/OHT02/0000000001': { section: 'oht', subsection: 'OHT-2' },
  'Orbit/BICHIYA/OHT03/0000000001': { section: 'oht', subsection: 'OHT-3' },
};

export const ALL_MQTT_TOPICS: string[] = [
  'Orbit/BICHIYA/INTAKE/0000000001',
  'Orbit/BICHIYA/WTP/0000000001',
  'Orbit/BICHIYA/OHT01/0000000001',
  'Orbit/BICHIYA/OHT02/0000000001',
  'Orbit/BICHIYA/OHT03/0000000001',
];

/** Called by MqttContext after loading topics from database */
export const setTopicsFromDb = (topics: Record<string, string>) => {
  for (const [key, val] of Object.entries(topics)) {
    if (val) MQTT_TOPICS[key] = val;
  }
  for (const k in TOPIC_TO_SECTION) delete TOPIC_TO_SECTION[k];
  const sectionMap: Record<string, { section: SectionType; subsection?: string }> = {
    OHT1: { section: 'oht', subsection: 'OHT-1' },
    OHT2: { section: 'oht', subsection: 'OHT-2' },
    OHT3: { section: 'oht', subsection: 'OHT-3' },
    INTAKE: { section: 'intake' },
    WTP: { section: 'wtp' },
  };
  for (const [key, topic] of Object.entries(MQTT_TOPICS)) {
    if (topic && sectionMap[key]) {
      TOPIC_TO_SECTION[topic] = sectionMap[key];
    }
  }
  ALL_MQTT_TOPICS.length = 0;
  ALL_MQTT_TOPICS.push(...Object.values(MQTT_TOPICS).filter(Boolean));
};

// Get sensors for a specific subsection
export const getSensorsForSubsection = (subsection: string): BuaBicchiyaSensor[] => {
  return ALL_SENSORS.filter(s => s.subsection === subsection);
};

// Get sensors for a section
export const getSensorsForSection = (section: SectionType): BuaBicchiyaSensor[] => {
  return ALL_SENSORS.filter(s => s.section === section);
};

// Get analog sensors only (for trends)
export const getAnalogSensors = (section: SectionType, subsection?: string): BuaBicchiyaSensor[] => {
  return ALL_SENSORS.filter(s => 
    s.section === section && 
    s.type === 'analog' && 
    (!subsection || s.subsection === subsection)
  );
};

// Get pump sensors
export const getPumpSensors = (section: SectionType): BuaBicchiyaSensor[] => {
  return ALL_SENSORS.filter(s => s.section === section && s.instrumentType === 'pump');
};

// Valid MQTT keys per section (only keys that actually come from MQTT)
export const VALID_OHT_KEYS = [
  'PT', 'PT_01',
  'LT', 'LEVEL',
  'FLOW', 'FLOW_IN', 'FLOW_OUT',
  'FCV',
  'TOTALIZER', 'FLOW_TOTALIZER',
  // New OHT RTU keys (r_data names)
  'LT_level1', 'LT_level_per1', 'LT_Level', 'Pressure', 'totalizer1', 'Totalizer1', 'Totalizer', 'flow rate1', 'flow_rate1', 'Flow Rate', 'Flow_Rate',
];
export const VALID_INTAKE_KEYS = [
  'PT_01', 'PT_02', 'PT_03', 'PT_COM',
  'LEVEL', 'FLOW', 'FLOW_IN', 'TOTALIZER', 'TOTALIZER1', 'FLOW_TOTALIZER', 'KW',
  // New Intake RTU keys (r_data names)
  'Level', 'Level2', 'Rate_Rate', 'Rate_Rate1', 'Totalizer',
];
export const VALID_WTP_KEYS = [
  'CWR_LEVEL', 'BW_LEVEL',
  'PT_01', 'PT_02', 'PT_03', 'CWR_PT_04', 'CWR_PT_05', 'CWR_PT_06',
  'FLOW', 'FLOW_IN', 'FLOW_OUT',
  'PH', 'CL', 'TR', 'RAW_PH', 'RAW_TR', 'CW_PH', 'CW_CL', 'CW_TR',
  'TOTALIZER', 'FLOW_TOTALIZER', 'KW',
  // New WTP RTU keys (r_data names)
  'LT_level_per1', 'LT_level_per', 'cwr_lvl_mtr', 'flow_rate1', 'totalizer1',
  'pump1_pt1', 'pump2_pt', 'pt_common',
  'ph', 'chlorine', 'turbidity',
];

export const WTP_CWR_FULL_SCALE_M = 4;
export const WTP_CWR_MTR_MIN_VALID = -0.5;
export const WTP_CWR_MTR_MAX_VALID = 6.0;

/**
 * Convert raw `cwr_lvl_mtr` (4 m full scale) to percentage (0-100%), returning `null`
 * if non-numeric or outside physical sanity bounds (`< -0.5` or `> 6.0`).
 */
export const convertWtpCwrMetersToPct = (rawValue: unknown): number | null => {
  if (rawValue === null || rawValue === undefined) return null;
  const numeric = typeof rawValue === 'string' ? parseFloat(rawValue) : rawValue;
  if (typeof numeric !== 'number' || !Number.isFinite(numeric)) return null;
  if (numeric < WTP_CWR_MTR_MIN_VALID || numeric > WTP_CWR_MTR_MAX_VALID) return null;
  return Math.round(Math.min(100, Math.max(0, (numeric / WTP_CWR_FULL_SCALE_M) * 100)) * 10) / 10;
};

/**
 * Resolve canonical `WTP-LT-CW` percentage from a raw WTP payload with priority fallback:
 * primary `LT_level_per1` / `LT_level_per` / `CWR_LEVEL` (0-100%), falling back to
 * `cwr_lvl_mtr` (4 m full scale) only when primary is absent, faulted (`null`), or corrupt.
 */
export const resolveWtpCwrLevelPct = (
  payload: Record<string, string | number | null>,
  isCorruptPrimary?: (value: number) => boolean,
): { hasInput: boolean; value: number | null; source: 'primary' | 'meter_fallback' | 'none' } => {
  let hasPrimary = false;
  let primaryValid: number | null = null;
  let hasMeter = false;
  let meterRaw: string | number | null | undefined;

  for (const [rawKey, rawVal] of Object.entries(payload)) {
    const upper = rawKey.trim().toUpperCase();
    if (upper === 'LT_LEVEL_PER1' || upper === 'LT_LEVEL_PER' || upper === 'CWR_LEVEL') {
      hasPrimary = true;
      if (rawVal !== null && rawVal !== undefined && primaryValid === null) {
        const numeric = typeof rawVal === 'string' ? parseFloat(rawVal) : rawVal;
        if (typeof numeric === 'number' && Number.isFinite(numeric) && !(isCorruptPrimary && isCorruptPrimary(numeric))) {
          primaryValid = numeric;
        }
      }
    } else if (upper === 'CWR_LVL_MTR') {
      hasMeter = true;
      if (meterRaw === undefined) {
        meterRaw = rawVal;
      }
    }
  }

  if (primaryValid !== null) {
    return { hasInput: true, value: primaryValid, source: 'primary' };
  }
  if (hasMeter) {
    return { hasInput: true, value: convertWtpCwrMetersToPct(meterRaw), source: 'meter_fallback' };
  }
  if (hasPrimary) {
    return { hasInput: true, value: null, source: 'primary' };
  }
  return { hasInput: false, value: null, source: 'none' };
};

const WTP_MQTT_KEY_MAP: Record<string, string> = {
  // New RTU keys -> canonical WTP_SENSORS mqttKey
  LT_LEVEL_PER1: 'CWR_LEVEL',
  LT_LEVEL_PER: 'CWR_LEVEL',
  CWR_LVL_MTR: 'CWR_LEVEL',
  FLOW_RATE1: 'FLOW',
  TOTALIZER1: 'TOTALIZER',
  PUMP1_PT1: 'PT_01',
  PUMP2_PT: 'PT_02',
  PT_COMMON: 'PT_03',
  PH: 'PH',
  CHLORINE: 'CL',
  TURBIDITY: 'TR',
  // Legacy aliases -> canonical WTP_SENSORS mqttKey
  FLOW_IN: 'FLOW',
  FLOW_TOTALIZER: 'TOTALIZER',
  CW_PH: 'PH',
  CW_CL: 'CL',
  CW_TR: 'TR',
  // Canonical keys (case-insensitive normalization)
  CWR_LEVEL: 'CWR_LEVEL',
  BW_LEVEL: 'BW_LEVEL',
  PT_01: 'PT_01',
  PT_02: 'PT_02',
  PT_03: 'PT_03',
  CWR_PT_04: 'CWR_PT_04',
  CWR_PT_05: 'CWR_PT_05',
  CWR_PT_06: 'CWR_PT_06',
  FLOW: 'FLOW',
  FLOW_OUT: 'FLOW_OUT',
  TOTALIZER: 'TOTALIZER',
  RAW_PH: 'RAW_PH',
  RAW_TR: 'RAW_TR',
  CL: 'CL',
  TR: 'TR',
  KW: 'KW',
};

/**
 * Normalizes incoming MQTT tag keys for WTP (handling new RTU names, legacy aliases, and canonical keys).
 */
export const normalizeWtpMqttKey = (key: string): string => {
  return WTP_MQTT_KEY_MAP[key.trim().toUpperCase()] ?? key;
};

const OHT_MQTT_KEY_MAP: Record<string, string> = {
  LT: 'LEVEL',
  LEVEL: 'LEVEL',
  LT_LEVEL: 'LEVEL',
  LT_LEVEL1: 'LEVEL',
  LT_LEVEL_PER1: 'LEVEL',
  PT: 'PT_01',
  PT_01: 'PT_01',
  PRESSURE: 'PT_01',
  FLOW: 'FLOW',
  FLOW_IN: 'FLOW',
  'FLOW RATE': 'FLOW',
  FLOW_RATE: 'FLOW',
  'FLOW RATE1': 'FLOW',
  FLOW_RATE1: 'FLOW',
  FLOW_TOTALIZER: 'TOTALIZER',
  TOTALIZER: 'TOTALIZER',
  TOTALIZER1: 'TOTALIZER',
  FLOW_OUT: 'FLOW_OUT',
  FCV: 'FCV',
};

/**
 * Normalizes incoming MQTT tag keys for OHT stations (handling both legacy and new RTU formats).
 */
export const normalizeOhtMqttKey = (key: string): string => {
  return OHT_MQTT_KEY_MAP[key.trim().toUpperCase()] ?? key;
};

export const INTAKE_MQTT_KEY_MAP: Record<string, string> = {
  LEVEL: 'LEVEL',
  LEVEL2: 'LEVEL',
  PT_01: 'PT_01',
  PT_02: 'PT_02',
  PT_03: 'PT_03',
  PT_COM: 'PT_03',
  RATE_RATE: 'FLOW',
  RATE_RATE1: 'FLOW',
  FLOW: 'FLOW',
  FLOW_IN: 'FLOW',
  TOTALIZER: 'TOTALIZER',
  TOTALIZER1: 'TOTALIZER',
  FLOW_TOTALIZER: 'TOTALIZER',
  KW: 'KW',
};

/**
 * Normalizes incoming MQTT tag keys for Intake (handling new RTU names, legacy aliases, and canonical keys).
 */
export const normalizeIntakeMqttKey = (key: string): string => {
  return INTAKE_MQTT_KEY_MAP[key.trim().toUpperCase()] ?? key;
};

