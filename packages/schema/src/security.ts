import { ParadoxError } from "@paradox/core";

export const MAX_IMPORT_BYTES = 2_097_152 as const; // 2 MiB
export const MAX_JSON_DEPTH = 32 as const;
export const MAX_JSON_CONTAINERS_BASE = 100_000 as const;

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/**
 * Computes an empirically grounded pre-parse container ceiling scaling safely with byte budget.
 * Real workspace bundles average ~155 B/container (so 16 MiB ≈ 107k containers; cap = 524,288).
 * Empty-object bombs average ~3 B/container (5.59M containers in 16 MiB) and fail before JSON.parse().
 */
export function resolveMaxJsonContainers(maxBytes: number): number {
  return Math.max(MAX_JSON_CONTAINERS_BASE, Math.floor(Math.max(0, maxBytes) / 32));
}

/**
 * Zero-allocation O(n) pre-parse scan rejecting excessive nesting depth and shallow container bombs
 * before invoking JSON.parse().
 */
export function assertRawJsonComplexity(
  raw: string,
  maxDepth: number = MAX_JSON_DEPTH,
  maxContainers: number = MAX_JSON_CONTAINERS_BASE
): void {
  let inString = false;
  let escaped = false;
  let depth = 0;
  let containers = 0;

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw.charCodeAt(i);
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === 92 /* \\ */) {
        escaped = true;
      } else if (ch === 34 /* " */) {
        inString = false;
      }
      continue;
    }
    if (ch === 34 /* " */) {
      inString = true;
      continue;
    }
    if (ch === 123 /* { */ || ch === 91 /* [ */) {
      containers += 1;
      if (containers > maxContainers) {
        throw new ParadoxError(
          "INVALID_EXPERIMENT_SCHEMA",
          `JSON structural complexity exceeds maximum allowed containers (${String(maxContainers)})`,
          { maxContainers }
        );
      }
      depth += 1;
      // Note: root container is depth 0 in assertSafeParsedJson, so > maxDepth + 1 rejects depth 33+.
      if (depth > maxDepth + 1) {
        throw new ParadoxError(
          "INVALID_EXPERIMENT_SCHEMA",
          `JSON nesting depth exceeds maximum allowed (${String(maxDepth)})`,
          { maxDepth }
        );
      }
    } else if (ch === 125 /* } */ || ch === 93 /* ] */) {
      if (depth > 0) {
        depth -= 1;
      }
    }
  }
}

/**
 * Pure ES2022 UTF-8 byte-length computation avoiding Node/DOM globals.
 */
export function utf8ByteLength(str: string): number {
  let bytes = 0;
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
      const low = str.charCodeAt(i + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

/**
 * Recursively verifies parsed JSON depth and rejects prototype-pollution property keys.
 */
export function assertSafeParsedJson(value: unknown, depth = 0): void {
  if (depth > MAX_JSON_DEPTH) {
    throw new ParadoxError(
      "INVALID_EXPERIMENT_SCHEMA",
      `JSON nesting depth exceeds maximum allowed (${String(MAX_JSON_DEPTH)})`,
      { maxDepth: MAX_JSON_DEPTH }
    );
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new ParadoxError(
        "INVALID_EXPERIMENT_SCHEMA",
        `Non-finite numeric value rejected during JSON sanitization: ${String(value)}`
      );
    }
    return;
  }
  if (value === null || typeof value !== "object") {
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      assertSafeParsedJson(item, depth + 1);
    }
    return;
  }

  const record = value as Record<string, unknown>;
  for (const key of Object.getOwnPropertyNames(record)) {
    if (FORBIDDEN_KEYS.has(key)) {
      throw new ParadoxError(
        "INVALID_EXPERIMENT_SCHEMA",
        `Forbidden property key "${key}" rejected during JSON sanitization`,
        { key }
      );
    }
    assertSafeParsedJson(record[key], depth + 1);
  }
}

/**
 * Safely parses raw JSON experiment input enforcing byte ceiling, nesting depth, and prototype safety.
 */
export function safeParseExperimentJson(raw: string, maxBytes: number = MAX_IMPORT_BYTES): unknown {
  if (typeof raw !== "string") {
    throw new ParadoxError("INVALID_EXPERIMENT_SCHEMA", "Experiment JSON input must be a string");
  }
  const byteSize = utf8ByteLength(raw);
  if (byteSize > maxBytes) {
    throw new ParadoxError(
      "INVALID_EXPERIMENT_SCHEMA",
      `Experiment JSON size (${String(byteSize)} bytes) exceeds ${String(maxBytes)} byte limit`,
      { byteSize, maxImportBytes: maxBytes }
    );
  }
  assertRawJsonComplexity(raw, MAX_JSON_DEPTH, resolveMaxJsonContainers(maxBytes));
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new ParadoxError("INVALID_EXPERIMENT_SCHEMA", `Malformed JSON syntax: ${reason}`);
  }
  assertSafeParsedJson(parsed, 0);
  return parsed;
}
