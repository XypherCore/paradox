import { ParadoxError } from "@paradox/core";

export const MAX_IMPORT_BYTES = 2_097_152 as const; // 2 MiB
export const MAX_JSON_DEPTH = 32 as const;

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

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
