import {
  type AlertSettings,
  isMuted,
  MINUTE,
  type StationConfig,
  type TagConfig,
} from "./alertConfig.ts";

export type StationObservation = {
  stationId: string;
  receivedAt: number;
  retained: boolean;
  readings: Record<string, number | null>;
  payloadFingerprint?: string;
};

type Sequence = {
  count: number;
  since: number;
  at: number;
};

export type FaultEvidence = Sequence & { reason: string };

type Sample = {
  value: number | null;
  at: number;
  changedAt: number;
  accepted?: { value: number; at: number };
};

export type StationEvidence = {
  lastActiveAt: number | null;
  lastLiveAt: number | null;
  firstLiveAt: number | null;
  onlineSince: number | null;
  lastOutage: { from: number; resumedAt: number } | null;
  transitions: number[];
  flapSince: number | null;
  readings: Record<string, number>;
  samples: Record<string, Sample>;
  faults: Record<string, FaultEvidence>;
  zero: Sequence | null;
  frozen: (Sequence & { fingerprint: string; rawFingerprint?: string }) | null;
};

type HistoricalSeed = {
  lastActiveAt: number | null;
  readings: Record<string, number>;
};

export function emptyStationEvidence(seed?: HistoricalSeed): StationEvidence {
  return {
    lastActiveAt: seed?.lastActiveAt ?? null,
    lastLiveAt: null,
    firstLiveAt: null,
    onlineSince: null,
    lastOutage: null,
    transitions: [],
    flapSince: null,
    readings: { ...seed?.readings },
    samples: {},
    faults: {},
    zero: null,
    frozen: null,
  };
}

function sequence(
  previous: Sequence | null | undefined,
  at: number,
  settings: AlertSettings,
): Sequence {
  if (
    !previous || at - previous.at > settings.maxObservationGapMinutes * MINUTE
  ) {
    return { since: at, at, count: 1 };
  }
  if (previous.at >= at) return previous;
  return {
    since: previous.since,
    at,
    count: Math.min(previous.count + 1, Math.max(2, settings.faultConsecutive)),
  };
}

export function isConfirmed(
  sequence: Sequence | undefined | null,
  settings: AlertSettings,
): boolean {
  if (!sequence) return false;
  return sequence.count >= settings.faultConsecutive ||
    (sequence.count >= 2 &&
      sequence.at - sequence.since >= settings.faultMinutes * MINUTE);
}

function isEnabled(
  config: { mode: string; mutedUntil?: string },
  at: number,
): boolean {
  return config.mode !== "intentionally_off" && !isMuted(config.mutedUntil, at);
}

function freshSample(
  samples: Record<string, Sample>,
  key: string,
  at: number,
  maxGap: number,
): Sample | undefined {
  const sample = samples[key];
  return sample && at - sample.at <= maxGap ? sample : undefined;
}

function valueFault(
  key: string,
  tag: TagConfig,
  at: number,
  maxGap: number,
  samples: Record<string, Sample>,
): string | undefined {
  const sample = freshSample(samples, key, at, maxGap);
  const value = sample?.value;
  if (
    tag.wireBreakTag &&
    freshSample(samples, tag.wireBreakTag, at, maxGap)?.value === 1
  ) {
    return "wire-break flag active";
  }
  if (value === undefined) return;
  if (value === null) return "invalid reading";
  if (value < tag.minValid) {
    return tag.minValid === -0.05
      ? "negative pressure / possible wire-break"
      : `below valid minimum (${tag.minValid})`;
  }
  if (value > tag.maxValid) return `above valid maximum (${tag.maxValid})`;
  if (tag.dependsOnTag?.enabled) {
    const dependency = freshSample(samples, tag.dependsOnTag.tagId, at, maxGap)
      ?.value;
    if (
      dependency !== undefined && dependency !== null &&
      dependency > tag.dependsOnTag.above && value < tag.dependsOnTag.minValid
    ) {
      return "below active equipment minimum";
    }
  }
  const accepted = sample?.accepted;
  if (
    accepted && tag.maxDeltaPerMin !== undefined && at > accepted.at &&
    at - accepted.at <= maxGap &&
    Math.abs(value - accepted.value) >
      tag.maxDeltaPerMin * (at - accepted.at) / MINUTE
  ) {
    return "physically implausible rate of change";
  }
  if (
    sample && tag.flatlineMinutes !== undefined &&
    at - sample.changedAt >= tag.flatlineMinutes * MINUTE &&
    (tag.mode === "always_active" || value !== 0)
  ) {
    return "flatline";
  }
}

function updateFault(
  faults: Record<string, FaultEvidence>,
  key: string,
  reason: string | undefined,
  at: number,
  settings: AlertSettings,
) {
  if (!reason) {
    delete faults[key];
    return;
  }
  const previous = faults[key];
  faults[key] = {
    ...sequence(previous?.reason === reason ? previous : null, at, settings),
    reason,
  };
}

export function recordObservation(
  config: StationConfig,
  settings: AlertSettings,
  previous: StationEvidence,
  observation: StationObservation,
): StationEvidence {
  const at = observation.receivedAt;
  if (
    observation.retained || observation.stationId !== config.id ||
    !Number.isFinite(at) ||
    (previous.lastLiveAt !== null && at < previous.lastLiveAt)
  ) return previous;

  const auxiliaryKeys = new Set<string>();
  for (const tag of Object.values(config.tags)) {
    if (tag.wireBreakTag) auxiliaryKeys.add(tag.wireBreakTag);
  }
  for (const pump of Object.values(config.pumps)) {
    if (pump.type === "physical_feedback") {
      auxiliaryKeys.add(pump.runTag);
      auxiliaryKeys.add(pump.tripTag);
    }
  }
  const recognized = Object.entries(observation.readings).filter((
    [key, value],
  ) =>
    (Object.hasOwn(config.tags, key) || auxiliaryKeys.has(key)) &&
    (value === null || typeof value === "number") &&
    !(previous.samples[key]?.at === at &&
      previous.samples[key]?.value === (Number.isFinite(value) ? value : null))
  );
  if (!recognized.length) return previous;

  const gap = previous.lastLiveAt === null
    ? Infinity
    : at - previous.lastLiveAt;
  const maxGap = settings.maxObservationGapMinutes * MINUTE;
  const window = settings.flapWindowMinutes * MINUTE;
  const priorTransitions = previous.transitions.filter((transition) =>
    at - transition <= window
  );
  const next: StationEvidence = {
    ...previous,
    lastActiveAt: at,
    lastLiveAt: at,
    firstLiveAt: previous.firstLiveAt ?? at,
    onlineSince: gap > maxGap ? at : previous.onlineSince ?? at,
    readings: { ...previous.readings },
    samples: { ...previous.samples },
    faults: { ...previous.faults },
    transitions: priorTransitions,
    flapSince: priorTransitions.length >= settings.flapTransitions
      ? previous.flapSince
      : null,
  };
  if (
    previous.lastLiveAt !== null && gap >= settings.offlineGraceMinutes * MINUTE
  ) {
    next.lastOutage = { from: previous.lastLiveAt, resumedAt: at };
    const offlineAt = previous.lastLiveAt +
      settings.offlineGraceMinutes * MINUTE;
    if (at - offlineAt <= window) next.transitions.push(offlineAt);
    next.transitions.push(at);
    if (next.transitions.length >= settings.flapTransitions) {
      next.flapSince ??= next.transitions[0];
    }
    // Keep endpoints and recent evidence in one row even under frequent transitions.
    next.transitions = next.transitions.slice(-16);
  }

  const seen = new Set<string>();
  for (const [key, rawValue] of recognized) {
    const value = rawValue !== null && Number.isFinite(rawValue)
      ? rawValue
      : null;
    const sample = freshSample(next.samples, key, at, maxGap);
    next.samples[key] = {
      value,
      at,
      changedAt: sample?.value === value ? sample.changedAt : at,
      accepted: sample?.accepted,
    };
    if (value !== null) next.readings[key] = value;
    seen.add(key);
  }

  const stationEnabled = !isMuted(config.mutedUntil, at);
  for (const [key, tag] of Object.entries(config.tags)) {
    const measurementSeen = seen.has(key);
    const wireBreakSeen = tag.wireBreakTag !== undefined &&
      seen.has(tag.wireBreakTag);
    if (!measurementSeen && !wireBreakSeen) continue;
    const enabled = stationEnabled && isEnabled(tag, at);
    const reason = enabled
      ? valueFault(key, tag, at, maxGap, next.samples)
      : undefined;
    updateFault(next.faults, key, reason, at, settings);
    const sample = next.samples[key];
    if (
      measurementSeen && sample && !reason && sample.value !== null &&
      tag.maxDeltaPerMin !== undefined
    ) {
      sample.accepted = { value: sample.value, at };
    }
  }
  for (const [key, pump] of Object.entries(config.pumps)) {
    if (pump.type !== "physical_feedback" || !seen.has(pump.tripTag)) continue;
    const tripped = stationEnabled && isEnabled(pump, at) &&
      next.samples[pump.tripTag]?.value === 1;
    const running =
      freshSample(next.samples, pump.runTag, at, maxGap)?.value === 1;
    updateFault(
      next.faults,
      key,
      tripped
        ? (running ? "RUN_FB and TRIP_FB both active" : "TRIP_FB active")
        : undefined,
      at,
      settings,
    );
  }

  if (gap > maxGap) {
    next.zero = null;
    next.frozen = null;
  }
  const monitored = Object.entries(config.tags).filter(([, tag]) =>
    isEnabled(tag, at)
  );
  const analog = monitored.filter(([, tag]) => tag.analog);
  if (stationEnabled && monitored.some(([key]) => seen.has(key))) {
    const complete = analog.length >= 2 && analog.every(([key]) => {
      const sample = freshSample(next.samples, key, at, maxGap);
      return sample?.value !== undefined && sample.value !== null;
    });
    const analogTimes = analog.map(([key]) => next.samples[key]?.at ?? 0);
    const oldestAnalog = Math.min(...analogTimes);
    const newestAnalog = Math.max(...analogTimes);
    // Separate MQTT tag messages can form one frame only within a collector capture.
    const sawInvalidOrNonzero = analog.some(([key]) =>
      seen.has(key) && next.samples[key].value !== 0
    );
    if (sawInvalidOrNonzero || (next.zero && at - next.zero.at > maxGap)) {
      next.zero = null;
    }
    if (
      complete &&
      newestAnalog - oldestAnalog <= settings.analogFrameSkewSeconds * 1000 &&
      analog.every(([key]) => next.samples[key].value === 0)
    ) {
      next.zero = sequence(next.zero, oldestAnalog, settings);
    }
    if (!complete) {
      next.frozen = null;
      return next;
    }
    const signatureReadings = Object.keys(config.tags)
      .filter((key) =>
        isEnabled(config.tags[key], at) &&
        freshSample(next.samples, key, at, maxGap)
      )
      .map((key) => [key, next.samples[key].value]);
    const rawFingerprint =
      observation.payloadFingerprint && signatureReadings.every(([key]) =>
          seen.has(String(key))
        )
        ? observation.payloadFingerprint.slice(0, 128)
        : undefined;
    const fingerprint = JSON.stringify(signatureReadings);
    const previousFrame = next.frozen?.fingerprint === fingerprint &&
        (!rawFingerprint || !next.frozen.rawFingerprint ||
          next.frozen.rawFingerprint === rawFingerprint)
      ? next.frozen
      : null;
    next.frozen = {
      ...sequence(previousFrame, at, settings),
      fingerprint,
      rawFingerprint: rawFingerprint ?? previousFrame?.rawFingerprint,
    };
  } else if (!stationEnabled) {
    next.zero = null;
    next.frozen = null;
  }
  return next;
}
