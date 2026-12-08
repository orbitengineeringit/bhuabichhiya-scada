import config from "../../../config/alertConfig.json" with { type: "json" };

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;

export type OperatingMode =
  | "always_active"
  | "intermittent_or_standby"
  | "intentionally_off";

type OperatingPolicy = {
  mode: OperatingMode;
  mutedUntil?: string;
};

export type TagConfig = OperatingPolicy & {
  label: string;
  minValid: number;
  maxValid: number;
  analog: boolean;
  maxDeltaPerMin?: number;
  flatlineMinutes?: number;
  wireBreakTag?: string;
  dependsOnTag?: {
    enabled: boolean;
    tagId: string;
    above: number;
    minValid: number;
  };
};

export type PumpConfig =
  & OperatingPolicy
  & { label: string }
  & (
    | { type: "pt_driven"; pressureTag: string; runningAbove: number }
    | { type: "physical_feedback"; runTag: string; tripTag: string }
  );

export type StationConfig = {
  id: string;
  name: string;
  section: "intake" | "wtp" | "oht";
  subsection?: string;
  mutedUntil?: string;
  tags: Record<string, TagConfig>;
  pumps: Record<string, PumpConfig>;
};

export type AlertSettings = {
  offlineGraceMinutes: number;
  warningMinutes: number;
  criticalMinutes: number;
  criticalReminderMinutes: number;
  startupWarmupMinutes: number;
  recoveryStableMinutes: number;
  maxObservationGapMinutes: number;
  analogFrameSkewSeconds: number;
  flapWindowMinutes: number;
  flapTransitions: number;
  faultConsecutive: number;
  faultMinutes: number;
  freezeHours: number;
  digestMinute: number;
  digestWindowEndMinute: number;
};

export type AlertConfig = {
  siteName: string;
  settings: AlertSettings;
  stations: StationConfig[];
};

export const alertConfig = (config as unknown) as AlertConfig;

export function isMuted(mutedUntil: string | undefined, now: number): boolean {
  return mutedUntil !== undefined && Date.parse(mutedUntil) > now;
}
