import { CliFailureError, EXIT_CODES } from "./exit-codes-core.js";

export type FlagKind = "boolean" | "string";

export interface FlagSpec {
  readonly name: string;
  readonly kind: FlagKind;
  readonly short?: string | undefined;
}

export interface ParsedArgs {
  readonly flags: ReadonlyMap<string, string | boolean>;
  readonly positionals: readonly string[];
}

export function parseCommandArgs(argv: readonly string[], specs: readonly FlagSpec[]): ParsedArgs {
  const byLong = new Map<string, FlagSpec>();
  const byShort = new Map<string, FlagSpec>();
  for (const spec of specs) {
    byLong.set(spec.name, spec);
    if (spec.short !== undefined) {
      byShort.set(spec.short, spec);
    }
  }

  const flags = new Map<string, string | boolean>();
  const positionals: string[] = [];
  let stopParsingOptions = false;

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (stopParsingOptions || token === "-") {
      positionals.push(token);
      continue;
    }
    if (token === "--") {
      stopParsingOptions = true;
      continue;
    }

    if (token.startsWith("--")) {
      const eqIdx = token.indexOf("=");
      const rawName = eqIdx >= 0 ? token.slice(2, eqIdx) : token.slice(2);
      const spec = byLong.get(rawName);
      if (!spec) {
        throw new CliFailureError(
          EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY,
          "UNKNOWN_FLAG",
          `Unknown option: --${rawName}`
        );
      }

      if (spec.kind === "boolean") {
        if (eqIdx >= 0) {
          throw new CliFailureError(
            EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY,
            "INVALID_ARGUMENT",
            `Boolean flag --${spec.name} does not take a value`
          );
        }
        flags.set(spec.name, true);
        continue;
      }

      let val: string;
      if (eqIdx >= 0) {
        val = token.slice(eqIdx + 1);
      } else {
        if (i + 1 >= argv.length) {
          throw new CliFailureError(
            EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY,
            "MISSING_FLAG_VALUE",
            `Option --${spec.name} requires a value`
          );
        }
        val = argv[i + 1]!;
        i += 1;
      }
      if (flags.has(spec.name)) {
        throw new CliFailureError(
          EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY,
          "DUPLICATE_FLAG",
          `Option --${spec.name} cannot be specified multiple times`
        );
      }
      flags.set(spec.name, val);
      continue;
    }

    if (token.startsWith("-") && token.length > 1) {
      const shortKey = token.slice(1);
      const spec = byShort.get(shortKey);
      if (!spec) {
        throw new CliFailureError(
          EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY,
          "UNKNOWN_FLAG",
          `Unknown short option: -${shortKey}`
        );
      }
      if (spec.kind === "boolean") {
        flags.set(spec.name, true);
        continue;
      }
      if (i + 1 >= argv.length) {
        throw new CliFailureError(
          EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY,
          "MISSING_FLAG_VALUE",
          `Option -${shortKey} requires a value`
        );
      }
      const val = argv[i + 1]!;
      i += 1;
      if (flags.has(spec.name)) {
        throw new CliFailureError(
          EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY,
          "DUPLICATE_FLAG",
          `Option --${spec.name} cannot be specified multiple times`
        );
      }
      flags.set(spec.name, val);
      continue;
    }

    positionals.push(token);
  }

  return { flags, positionals };
}

export function getStringFlag(flags: ReadonlyMap<string, string | boolean>, name: string): string | undefined {
  const v = flags.get(name);
  return typeof v === "string" ? v : undefined;
}

export function getBooleanFlag(flags: ReadonlyMap<string, string | boolean>, name: string): boolean {
  return flags.get(name) === true;
}

export function resolveOutputFormat(flags: ReadonlyMap<string, string | boolean>): "text" | "json" {
  const jsonFlag = getBooleanFlag(flags, "json");
  const formatFlag = getStringFlag(flags, "format");
  if (formatFlag !== undefined && formatFlag !== "text" && formatFlag !== "json") {
    throw new CliFailureError(
      EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY,
      "INVALID_ARGUMENT",
      `Invalid --format value "${formatFlag}". Expected "text" or "json".`
    );
  }
  if (jsonFlag && formatFlag === "text") {
    throw new CliFailureError(
      EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY,
      "CONFLICTING_FLAGS",
      "Cannot combine --json with --format text"
    );
  }
  if (jsonFlag || formatFlag === "json") {
    return "json";
  }
  return "text";
}

export function parsePositiveIntFlag(raw: string, flagName: string): number {
  if (!/^\d+$/.test(raw)) {
    throw new CliFailureError(
      EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY,
      "INVALID_ARGUMENT",
      `Flag --${flagName} must be a positive integer (received "${raw}")`
    );
  }
  const num = Number(raw);
  if (!Number.isSafeInteger(num) || num < 1) {
    throw new CliFailureError(
      EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY,
      "INVALID_ARGUMENT",
      `Flag --${flagName} must be a safe integer >= 1 (received "${raw}")`
    );
  }
  return num;
}

export function parsePositiveFiniteNumberFlag(raw: string, flagName: string): number {
  if (raw.trim().length === 0) {
    throw new CliFailureError(
      EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY,
      "INVALID_ARGUMENT",
      `Flag --${flagName} must be a finite number > 0`
    );
  }
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) {
    throw new CliFailureError(
      EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY,
      "INVALID_ARGUMENT",
      `Flag --${flagName} must be a finite number > 0 (received "${raw}")`
    );
  }
  return num;
}

export function parseSeedValue(raw: string): string | number {
  if (raw.length === 0) {
    throw new CliFailureError(
      EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY,
      "INVALID_ARGUMENT",
      "Flag --seed must not be empty"
    );
  }
  if (/^-?\d+$/.test(raw)) {
    const parsed = Number(raw);
    if (Number.isSafeInteger(parsed)) {
      return parsed;
    }
  }
  return raw;
}

export function parseSha256HexFlag(raw: string, flagName: string): string {
  const trimmed = raw.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(trimmed)) {
    throw new CliFailureError(
      EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY,
      "INVALID_ARGUMENT",
      `Flag --${flagName} must be a 64-character hexadecimal SHA-256 digest`
    );
  }
  return trimmed;
}

export function parseEnumFlag<T extends string>(
  raw: string,
  flagName: string,
  allowed: readonly T[]
): T {
  if ((allowed as readonly string[]).includes(raw)) {
    return raw as T;
  }
  throw new CliFailureError(
    EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY,
    "INVALID_ARGUMENT",
    `Flag --${flagName} must be one of: ${allowed.join(", ")} (received "${raw}")`
  );
}
