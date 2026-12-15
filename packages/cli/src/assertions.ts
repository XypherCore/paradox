import {
  BATCH_LIMIT_CEILINGS,
  SDK_BYTE_LIMITS,
  validateAssertions,
  validateCompareAssertions,
  type AssertionReport,
  type DeclarativeAssertion,
  type DeclarativeCompareAssertion,
  type SdkRunResultV1
} from "@paradox/sdk";
import { getStringFlag, type FlagSpec } from "./args.js";
import {
  CliFailureError,
  EXIT_CODES,
  exitCodeForRunStatus,
  resolvePrecedentExitCode,
  type ExitCode
} from "./exit-codes.js";
import type { CliIoStreams } from "./format.js";
import { readInputWithByteLimit } from "./io.js";

export const ASSERTION_FLAG_SPECS: readonly FlagSpec[] = [
  { name: "assert", kind: "string" },
  { name: "fail-on-not-applicable", kind: "string" }
] as const;

export interface ParsedAssertionFlags {
  readonly assertPath?: string | undefined;
  readonly failOnNotApplicableOverride?: boolean | undefined;
}

export interface LoadedSingleAssertions {
  readonly assertPath: string;
  readonly assertions: readonly DeclarativeAssertion[];
  readonly failOnNotApplicable: boolean;
}

export interface LoadedCompareAssertions {
  readonly assertPath: string;
  readonly assertions: readonly DeclarativeCompareAssertion[];
  readonly failOnNotApplicable: boolean;
}

export function parseBooleanStringFlag(raw: string, flagName: string): boolean {
  const normalized = raw.trim().toLowerCase();
  if (normalized === "true") return true;
  if (normalized === "false") return false;
  throw new CliFailureError(
    EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY,
    "INVALID_ARGUMENT",
    `Invalid boolean value for --${flagName}: "${raw}" (expected "true" or "false")`,
    { category: "VALIDATION", path: `--${flagName}` }
  );
}

export function extractAssertionFlags(
  flags: ReadonlyMap<string, string | boolean>,
  options: { readonly allowStandaloneFailOnNa?: boolean } = {}
): ParsedAssertionFlags {
  const assertPath = getStringFlag(flags, "assert");
  const failNaRaw = getStringFlag(flags, "fail-on-not-applicable");
  const failOnNotApplicableOverride =
    failNaRaw !== undefined ? parseBooleanStringFlag(failNaRaw, "fail-on-not-applicable") : undefined;

  if (!options.allowStandaloneFailOnNa && failOnNotApplicableOverride !== undefined && assertPath === undefined) {
    throw new CliFailureError(
      EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY,
      "CONFLICTING_FLAGS",
      "--fail-on-not-applicable requires --assert <file>"
    );
  }

  return {
    assertPath,
    failOnNotApplicableOverride
  };
}

function parseAssertionJsonContainer(
  rawText: string,
  kind: "single" | "compare"
): readonly unknown[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    throw new CliFailureError(
      EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY,
      "INVALID_JSON",
      `Invalid JSON in --assert file: ${err instanceof Error ? err.message : String(err)}`,
      { category: "VALIDATION" }
    );
  }

  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    const ownKeys = Object.getOwnPropertyNames(parsed);
    if (ownKeys.includes("__proto__") || ownKeys.includes("constructor") || ownKeys.includes("prototype")) {
      throw new CliFailureError(
        EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY,
        "INVALID_ARGUMENT",
        "Unsafe prototype key detected in --assert JSON",
        { category: "VALIDATION" }
      );
    }
  }

  let items: unknown;
  if (Array.isArray(parsed)) {
    items = parsed;
  } else if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    const obj = parsed as Record<string, unknown>;
    if (Array.isArray(obj.assertions)) {
      items = obj.assertions;
    } else if (kind === "compare" && Array.isArray(obj.compareAssertions)) {
      items = obj.compareAssertions;
    }
  }

  if (!Array.isArray(items)) {
    throw new CliFailureError(
      EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY,
      "INVALID_ARGUMENT",
      "--assert JSON must be an array or an object with an \"assertions\" array"
    );
  }

  if (items.length > BATCH_LIMIT_CEILINGS.maxAssertionsPerRun) {
    throw new CliFailureError(
      EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY,
      "INVALID_ARGUMENT",
      `Assertions count (${String(items.length)}) exceeds maxAssertionsPerRun (${String(BATCH_LIMIT_CEILINGS.maxAssertionsPerRun)})`
    );
  }

  return items;
}

export async function loadRunAssertionsFromCli(options: {
  readonly parsedFlags: ParsedAssertionFlags;
  readonly existingStdinUsed: boolean;
  readonly stdinStream?: CliIoStreams["stdinStream"] | undefined;
}): Promise<LoadedSingleAssertions | undefined> {
  const { parsedFlags } = options;
  if (parsedFlags.assertPath === undefined) {
    return undefined;
  }
  if (parsedFlags.assertPath === "-" && options.existingStdinUsed) {
    throw new CliFailureError(
      EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY,
      "CONFLICTING_STDIN",
      'Cannot read both primary input and --assert from stdin ("-")'
    );
  }

  const rawText = await readInputWithByteLimit({
    source: parsedFlags.assertPath,
    maxBytes: SDK_BYTE_LIMITS.maxExperimentJsonBytes,
    label: "Assertion JSON",
    ...(options.stdinStream !== undefined ? { stdinStream: options.stdinStream } : {})
  });

  const items = parseAssertionJsonContainer(rawText, "single");
  const validated = validateAssertions(items);
  return {
    assertPath: parsedFlags.assertPath,
    assertions: validated,
    failOnNotApplicable: parsedFlags.failOnNotApplicableOverride ?? true
  };
}

export async function loadCompareAssertionsFromCli(options: {
  readonly parsedFlags: ParsedAssertionFlags;
  readonly existingStdinUsed: boolean;
  readonly stdinStream?: CliIoStreams["stdinStream"] | undefined;
}): Promise<LoadedCompareAssertions | undefined> {
  const { parsedFlags } = options;
  if (parsedFlags.assertPath === undefined) {
    return undefined;
  }
  if (parsedFlags.assertPath === "-" && options.existingStdinUsed) {
    throw new CliFailureError(
      EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY,
      "CONFLICTING_STDIN",
      'Cannot read both comparison input and --assert from stdin ("-")'
    );
  }

  const rawText = await readInputWithByteLimit({
    source: parsedFlags.assertPath,
    maxBytes: SDK_BYTE_LIMITS.maxExperimentJsonBytes,
    label: "Compare assertion JSON",
    ...(options.stdinStream !== undefined ? { stdinStream: options.stdinStream } : {})
  });

  const items = parseAssertionJsonContainer(rawText, "compare");
  const validated = validateCompareAssertions(items);
  return {
    assertPath: parsedFlags.assertPath,
    assertions: validated,
    failOnNotApplicable: parsedFlags.failOnNotApplicableOverride ?? true
  };
}

export function computeSingleRunExitCode(
  result: SdkRunResultV1,
  options: {
    readonly verifyHashFailed?: boolean;
    readonly assertionReport?: AssertionReport | undefined;
  } = {}
): ExitCode {
  const baseCode = exitCodeForRunStatus(result.termination.status);
  const intentionalResourceLimitPass =
    result.termination.status === "ABORTED_LIMIT_EXCEEDED" &&
    options.assertionReport?.onlyRunStatusAssertions === true &&
    options.assertionReport.allPassed === true;

  const codes: ExitCode[] = [
    intentionalResourceLimitPass ? EXIT_CODES.SUCCESS : baseCode
  ];

  if (options.verifyHashFailed) {
    codes.push(EXIT_CODES.ASSERTION_OR_VERIFICATION_FAILED);
  }
  if (options.assertionReport && !options.assertionReport.allPassed) {
    codes.push(EXIT_CODES.ASSERTION_OR_VERIFICATION_FAILED);
  }

  return resolvePrecedentExitCode(codes);
}
