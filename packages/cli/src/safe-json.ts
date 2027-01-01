import { CliFailureError, EXIT_CODES } from "./exit-codes-core.js";

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const DEFAULT_MAX_DEPTH = 32;
const DEFAULT_MAX_CONTAINERS_BASE = 100_000;

function checkRawJsonComplexity(raw: string, maxDepth: number, maxContainers: number): void {
  let inString = false;
  let escaped = false;
  let depth = 0;
  let containers = 0;

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw.charCodeAt(i);
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === 92) {
        escaped = true;
      } else if (ch === 34) {
        inString = false;
      }
      continue;
    }
    if (ch === 34) {
      inString = true;
      continue;
    }
    if (ch === 123 || ch === 91) {
      containers += 1;
      if (containers > maxContainers) {
        throw new CliFailureError(
          EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY,
          "INVALID_JSON",
          `JSON structural complexity exceeds maximum allowed containers (${String(maxContainers)})`
        );
      }
      depth += 1;
      if (depth > maxDepth + 1) {
        throw new CliFailureError(
          EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY,
          "INVALID_JSON",
          `JSON nesting depth exceeds maximum allowed (${String(maxDepth)})`
        );
      }
    } else if ((ch === 125 || ch === 93) && depth > 0) {
      depth -= 1;
    }
  }
}

function assertSafeValue(value: unknown, maxDepth: number, depth: number): void {
  if (depth > maxDepth) {
    throw new CliFailureError(
      EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY,
      "INVALID_JSON",
      `JSON nesting depth exceeds maximum allowed (${String(maxDepth)})`
    );
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new CliFailureError(
        EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY,
        "INVALID_JSON",
        `Non-finite numeric value rejected in JSON input: ${String(value)}`
      );
    }
    return;
  }
  if (value === null || typeof value !== "object") {
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      assertSafeValue(value[i], maxDepth, depth + 1);
    }
    return;
  }
  const rec = value as Record<string, unknown>;
  for (const key of Object.getOwnPropertyNames(rec)) {
    if (FORBIDDEN_KEYS.has(key)) {
      throw new CliFailureError(
        EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY,
        "INVALID_JSON",
        `Forbidden prototype key "${key}" rejected in JSON input`
      );
    }
    assertSafeValue(rec[key], maxDepth, depth + 1);
  }
}

/**
 * CLI-local pre-parse complexity, depth, and prototype-pollution guard preserving exclusive @paradox/sdk imports.
 */
export function safeParseCliJson(
  rawText: string,
  label: string,
  maxBytes: number,
  maxDepth: number = DEFAULT_MAX_DEPTH
): unknown {
  const maxContainers = Math.max(DEFAULT_MAX_CONTAINERS_BASE, Math.floor(Math.max(0, maxBytes) / 32));
  checkRawJsonComplexity(rawText, maxDepth, maxContainers);
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    throw new CliFailureError(
      EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY,
      "INVALID_JSON",
      `Invalid JSON in ${label}: ${err instanceof Error ? err.message : String(err)}`
    );
  }
  assertSafeValue(parsed, maxDepth, 0);
  return parsed;
}
