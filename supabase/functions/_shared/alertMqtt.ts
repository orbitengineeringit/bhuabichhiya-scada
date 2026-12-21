export const MAX_MQTT_PACKET_LENGTH = 64 * 1024;
const DECIMAL = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;
const INVALID_READING = /^[+-]?(?:NaN|Infinity)$/i;
type JsonSources = WeakMap<object, Map<string, string>>;

export type FallbackTagRule = {
  targetTag: string;
  transform: (value: number) => number | null;
  tokenPrefix?: string;
};

function parseUniqueJson(input: string, sources?: JsonSources): unknown {
  if (input.length > MAX_MQTT_PACKET_LENGTH) return undefined;
  try {
    const parsed: unknown = sources
      ? JSON.parse(
        input,
        function (
          this: object,
          key: string,
          value: unknown,
          context?: { source?: string },
        ) {
          if (context?.source !== undefined) {
            const fields = sources.get(this) ?? new Map();
            fields.set(key, context.source);
            sources.set(this, fields);
          }
          return value;
        },
      )
      : JSON.parse(input);
    const containers: (Set<string> | null)[] = [];
    // Parse the JSON first for syntax, then inspect its string and structural
    // tokens before trusting values that JSON.parse would silently overwrite.
    for (
      const [token, key] of input.matchAll(
        /("(?:[^"\\]|\\.)*")\s*(?::)?|[{}\[\]]/gs,
      )
    ) {
      if (token === "{") containers.push(new Set());
      else if (token === "[") containers.push(null);
      else if (token === "}" || token === "]") containers.pop();
      else if (key && token.endsWith(":")) {
        const keys = containers.at(-1);
        const name = JSON.parse(key) as string;
        if (keys?.has(name)) return undefined;
        keys?.add(name);
      }
    }
    return parsed;
  } catch {
    return undefined;
  }
}

function parsePacket(input: string, sources?: JsonSources): unknown {
  if (input.length > MAX_MQTT_PACKET_LENGTH) return undefined;
  const json = parseUniqueJson(input, sources);
  if (json !== undefined) return json;

  // Some legacy senders emit successive flat JSON records. Preserve that
  // envelope only when the entire packet consists of complete records.
  const records: unknown[] = [];
  let end = 0;
  for (
    const [token, record] of input.matchAll(
      /\s*(\{(?:[^{}"]|"(?:[^"\\]|\\.)*")*\})/gys,
    )
  ) {
    const parsed = parseUniqueJson(record, sources);
    if (parsed === undefined) return undefined;
    records.push(parsed);
    end += token.length;
  }
  return records.length > 1 && !input.slice(end).trim() ? records : undefined;
}

function object(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function measurement(
  value: unknown,
  digital: boolean,
): number | null | undefined {
  if (value === null) return null;
  if (digital && typeof value === "boolean") return value ? 1 : 0;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (INVALID_READING.test(trimmed)) return null;
  if (!DECIMAL.test(trimmed)) return undefined;
  const number = Number(trimmed);
  return Number.isFinite(number) ? number : null;
}

export function parseMqttReadings(
  payload: string,
  aliases: ReadonlyMap<string, string>,
  normalizeKey: (key: string) => string = (key) => key,
  digitalTags: ReadonlySet<string> = new Set(),
  rawTokens?: Map<string, string>,
  fallbacks?: ReadonlyMap<string, FallbackTagRule>,
): Record<string, number | null> {
  const sources: JsonSources | undefined = rawTokens
    ? new WeakMap()
    : undefined;
  const parsed = parsePacket(payload, sources);
  const readings: Record<string, number | null> = Object.create(null);
  const seen = new Set<string>();
  const dropped = new Set<string>();
  const fallbackCandidates = new Map<
    string,
    { rule: FallbackTagRule; value: number | null; token?: string; duplicate: boolean }
  >();

  function claimUniqueTag(key: unknown): string | undefined {
    if (typeof key !== "string" || !key.trim()) return undefined;
    const tag = aliases.get(normalizeKey(key));
    if (!tag) return undefined;
    if (seen.has(tag)) {
      dropped.add(tag);
      delete readings[tag];
      rawTokens?.delete(tag);
      return undefined;
    }
    seen.add(tag);
    return tag;
  }

  function add(
    key: unknown,
    holder: Record<string, unknown>,
    property: string,
  ) {
    if (typeof key === "string" && key.trim() && fallbacks) {
      const rule = fallbacks.get(normalizeKey(key));
      if (rule) {
        const existing = fallbackCandidates.get(rule.targetTag);
        if (existing) {
          existing.duplicate = true;
          return;
        }
        const rawValue = holder[property];
        const wrapped = object(rawValue);
        const value = measurement(
          wrapped ? wrapped.value : rawValue,
          digitalTags.has(rule.targetTag),
        );
        if (value === undefined) return;
        const transformed = value === null ? null : rule.transform(value);
        const token = sources?.get(wrapped ?? holder)?.get(
          wrapped ? "value" : property,
        );
        fallbackCandidates.set(rule.targetTag, {
          rule,
          value: transformed,
          token: token !== undefined && transformed !== null
            ? `${rule.tokenPrefix ?? ""}${token}`
            : undefined,
          duplicate: false,
        });
        return;
      }
    }
    const tag = claimUniqueTag(key);
    if (!tag) return;
    const rawValue = holder[property];
    const wrapped = object(rawValue);
    const value = measurement(
      wrapped ? wrapped.value : rawValue,
      digitalTags.has(tag),
    );
    if (value === undefined) return;
    readings[tag] = value;
    // Capture only the original value token from recognized process readings.
    // Timestamps, envelope formatting, and unrelated metadata can change.
    const token = sources?.get(wrapped ?? holder)?.get(
      wrapped ? "value" : property,
    );
    if (token !== undefined) rawTokens?.set(tag, token);
  }

  function addRDataEntry(entry: Record<string, unknown>) {
    const err = entry.err;
    if (
      Object.hasOwn(entry, "err") &&
      err !== undefined &&
      err !== null &&
      String(err).trim() !== "" &&
      String(err).trim() !== "0"
    ) {
      if (typeof entry.name === "string" && entry.name.trim() && fallbacks) {
        const rule = fallbacks.get(normalizeKey(entry.name));
        if (rule) {
          const existing = fallbackCandidates.get(rule.targetTag);
          if (existing) existing.duplicate = true;
          else fallbackCandidates.set(rule.targetTag, { rule, value: null, duplicate: false });
          return;
        }
      }
      const tag = claimUniqueTag(entry.name);
      if (!tag) return;
      readings[tag] = null;
      return;
    }
    add(entry.name, entry, "value");
  }

  function addFields(
    fields: Record<string, unknown> | undefined,
    skipKeys?: ReadonlySet<string>,
  ) {
    if (!fields) return;
    for (const key of Object.keys(fields)) {
      if (!skipKeys?.has(key)) add(key, fields, key);
    }
  }

  function addEnvelope(fields: Record<string, unknown>) {
    const keys = Object.keys(fields);
    const tagKeys = keys.filter((key) => key.toUpperCase() === "TAG");
    const valueKeys = keys.filter((key) => key.toUpperCase() === "VALUE");
    if (tagKeys.length && valueKeys.length && keys.length <= 3) {
      if (tagKeys.length === 1 && valueKeys.length === 1) {
        add(fields[tagKeys[0]], fields, valueKeys[0]);
      }
      return;
    }

    const skipKeys = new Set(["equipment_data"]);
    const equipmentData = fields.equipment_data;
    if (typeof equipmentData === "string") {
      addFields(object(parseUniqueJson(equipmentData, sources)));
    } else {
      addFields(object(equipmentData));
    }

    const params = object(fields.params);
    if (params && Array.isArray(params.r_data)) {
      skipKeys.add("params");
      for (const item of params.r_data) {
        const entry = object(item);
        if (entry) addRDataEntry(entry);
      }
    }

    addFields(fields, skipKeys);
  }

  if (Array.isArray(parsed)) {
    for (const item of parsed) {
      const fields = object(item);
      if (!fields) continue;
      if (
        typeof fields.name === "string" &&
        (Object.hasOwn(fields, "value") || Object.hasOwn(fields, "err"))
      ) {
        addRDataEntry(fields);
      } else addEnvelope(fields);
    }
  } else {
    const fields = object(parsed);
    if (fields) addEnvelope(fields);
  }

  for (const [tag, candidate] of fallbackCandidates) {
    if (dropped.has(tag) || candidate.duplicate) continue;
    const primary = readings[tag];
    const primaryHealthy = Object.hasOwn(readings, tag) && primary !== null && Number.isFinite(primary);
    if (primaryHealthy) continue;
    if (candidate.value !== null) {
      readings[tag] = candidate.value;
      if (candidate.token !== undefined) rawTokens?.set(tag, candidate.token);
      else rawTokens?.delete(tag);
    } else if (!Object.hasOwn(readings, tag)) {
      readings[tag] = null;
      rawTokens?.delete(tag);
    }
  }

  return readings;
}

export async function fingerprintProcessValues(
  activeTagIds: string[],
  tokens: ReadonlyMap<string, string>,
) {
  if (activeTagIds.length < 2 || activeTagIds.some((id) => !tokens.has(id))) {
    return undefined;
  }
  const bytes = new TextEncoder().encode(
    JSON.stringify(activeTagIds.map((id) => [id, tokens.get(id)])),
  );
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(
    new Uint8Array(hash),
    (byte) => byte.toString(16).padStart(2, "0"),
  ).join("");
}
