import path from "node:path";
import {
  BATCH_LIMIT_CEILINGS,
  SDK_BYTE_LIMITS,
  parseBatchSpecJson,
  parseExperimentJson,
  runBatchAsync,
  validateBatchSpec,
  type BatchExperimentSpecV1,
  type BatchReportV1,
  type SdkTraceOverflowPolicy
} from "@paradox/sdk";
import { getLab } from "@paradox/sdk/labs";
import {
  getBooleanFlag,
  getStringFlag,
  parseCommandArgs,
  parseEnumFlag,
  parsePositiveFiniteNumberFlag,
  parsePositiveIntFlag,
  resolveOutputFormat,
  type FlagSpec
} from "../args.js";
import { ASSERTION_FLAG_SPECS, extractAssertionFlags, loadRunAssertionsFromCli } from "../assertions.js";
import { buildOutputPreflightEntries, writePrimaryOutput } from "../execution.js";
import {
  CliFailureError,
  EXIT_CODES,
  resolvePrecedentExitCode,
  type ExitCode
} from "../exit-codes.js";
import {
  formatBatchReportText,
  formatCommandHelpText,
  formatDiagnosticLine,
  formatJson,
  type CliIoStreams
} from "../format.js";
import {
  createNodeYieldScheduler,
  installSignalCancellation,
  preflightOutputPaths,
  readInputWithByteLimit
} from "../io.js";

const BATCH_FLAG_SPECS: readonly FlagSpec[] = [
  { name: "max-runs", kind: "string" },
  { name: "fail-fast", kind: "boolean" },
  { name: "wall-timeout-ms", kind: "string" },
  { name: "trace-policy", kind: "string" },
  { name: "trace-overflow", kind: "string" },
  { name: "slice-events", kind: "string" },
  { name: "slice-wall-ms", kind: "string" },
  ...ASSERTION_FLAG_SPECS,
  { name: "out", kind: "string" },
  { name: "format", kind: "string" },
  { name: "json", kind: "boolean" },
  { name: "verbose", kind: "boolean" },
  { name: "quiet", kind: "boolean", short: "q" },
  { name: "help", kind: "boolean", short: "h" }
] as const;

export function computeBatchExitCode(report: BatchReportV1): ExitCode {
  const codes: ExitCode[] = [];
  if (report.status === "FAILED_INTERNAL") {
    codes.push(EXIT_CODES.RUNTIME_IO_ERROR);
  } else if (report.status === "CANCELLED" || report.status === "ABORTED_SAFETY_TIMEOUT") {
    codes.push(EXIT_CODES.CANCELLED_OR_TIMEOUT);
  } else if (report.status === "PARTIAL_BUDGET_EXCEEDED" || report.status === "PARTIAL_REPORT_LIMIT") {
    codes.push(EXIT_CODES.RESOURCE_LIMIT_TERMINATED);
  } else if (report.status === "FAIL_FAST_STOPPED") {
    codes.push(EXIT_CODES.ASSERTION_OR_VERIFICATION_FAILED);
  }

  for (const r of report.runs) {
    if (r.trialOutcome === "FAILED_INTERNAL") {
      codes.push(EXIT_CODES.RUNTIME_IO_ERROR);
    } else if (r.trialOutcome === "CANCELLED") {
      codes.push(EXIT_CODES.CANCELLED_OR_TIMEOUT);
    } else if (r.trialOutcome === "RESOURCE_LIMIT") {
      const intentionalLimitMatch =
        r.assertions?.onlyRunStatusAssertions === true && r.assertions.allPassed === true;
      if (!intentionalLimitMatch) {
        codes.push(EXIT_CODES.RESOURCE_LIMIT_TERMINATED);
      }
    }
  }

  if (!report.overallAssertionsPassed) {
    codes.push(EXIT_CODES.ASSERTION_OR_VERIFICATION_FAILED);
  }

  return resolvePrecedentExitCode(codes);
}

export async function runBatchCommand(argv: readonly string[], io: CliIoStreams): Promise<ExitCode> {
  const parsed = parseCommandArgs(argv, BATCH_FLAG_SPECS);
  if (getBooleanFlag(parsed.flags, "help")) {
    io.writeStdout(formatCommandHelpText("batch")!);
    return EXIT_CODES.SUCCESS;
  }
  if (parsed.positionals.length !== 1) {
    throw new CliFailureError(
      EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY,
      "INVALID_ARGUMENT",
      "Usage: paradox batch <spec.json|->"
    );
  }

  const format = resolveOutputFormat(parsed.flags);
  const quiet = getBooleanFlag(parsed.flags, "quiet");
  const verbose = getBooleanFlag(parsed.flags, "verbose");
  const outPath = getStringFlag(parsed.flags, "out");
  const specSource = parsed.positionals[0]!;

  const maxRunsRaw = getStringFlag(parsed.flags, "max-runs");
  const maxRunsOverride =
    maxRunsRaw !== undefined ? parsePositiveIntFlag(maxRunsRaw, "max-runs") : undefined;
  if (maxRunsOverride !== undefined && maxRunsOverride > BATCH_LIMIT_CEILINGS.hardMaxRunsPerBatch) {
    throw new CliFailureError(
      EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY,
      "INVALID_ARGUMENT",
      `--max-runs (${String(maxRunsOverride)}) exceeds hardMaxRunsPerBatch (${String(BATCH_LIMIT_CEILINGS.hardMaxRunsPerBatch)})`
    );
  }

  const wallTimeoutRaw = getStringFlag(parsed.flags, "wall-timeout-ms");
  const wallTimeoutMs =
    wallTimeoutRaw !== undefined
      ? parsePositiveFiniteNumberFlag(wallTimeoutRaw, "wall-timeout-ms")
      : undefined;
  const sliceEventsRaw = getStringFlag(parsed.flags, "slice-events");
  const sliceEvents =
    sliceEventsRaw !== undefined ? parsePositiveIntFlag(sliceEventsRaw, "slice-events") : undefined;
  const sliceWallRaw = getStringFlag(parsed.flags, "slice-wall-ms");
  const sliceWallMs =
    sliceWallRaw !== undefined ? parsePositiveFiniteNumberFlag(sliceWallRaw, "slice-wall-ms") : undefined;

  const policyA = getStringFlag(parsed.flags, "trace-policy");
  const policyB = getStringFlag(parsed.flags, "trace-overflow");
  if (policyA !== undefined && policyB !== undefined && policyA !== policyB) {
    throw new CliFailureError(
      EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY,
      "CONFLICTING_FLAGS",
      `Conflicting --trace-policy ("${policyA}") and --trace-overflow ("${policyB}")`
    );
  }
  const traceRaw = policyA ?? policyB;
  const tracePolicy =
    traceRaw !== undefined
      ? parseEnumFlag<SdkTraceOverflowPolicy>(
          traceRaw,
          policyA !== undefined ? "trace-policy" : "trace-overflow",
          ["RING_BUFFER", "HALT_ON_LIMIT"]
        )
      : undefined;

  const failFast = getBooleanFlag(parsed.flags, "fail-fast") ? true : undefined;
  const assertionFlags = extractAssertionFlags(parsed.flags, { allowStandaloneFailOnNa: true });
  const loadedExtraAssertions = await loadRunAssertionsFromCli({
    parsedFlags: assertionFlags,
    existingStdinUsed: specSource === "-",
    stdinStream: io.stdinStream
  });

  const inputPaths = loadedExtraAssertions ? [specSource, loadedExtraAssertions.assertPath] : [specSource];
  preflightOutputPaths(inputPaths, buildOutputPreflightEntries({ outPath }));

  const rawSpecText = await readInputWithByteLimit({
    source: specSource,
    maxBytes: BATCH_LIMIT_CEILINGS.maxBatchSweepSpecBytes,
    label: "Batch specification JSON",
    ...(io.stdinStream !== undefined ? { stdinStream: io.stdinStream } : {})
  });

  const resolveLabDef = (labId: string) => getLab(labId)?.definition;
  const validationOptions = {
    ...(maxRunsOverride !== undefined ? { maxRunsOverride } : {}),
    ...(loadedExtraAssertions ? { extraAssertions: loadedExtraAssertions.assertions } : {}),
    ...(failFast !== undefined ? { failFast } : {}),
    ...(assertionFlags.failOnNotApplicableOverride !== undefined
      ? { failOnNotApplicable: assertionFlags.failOnNotApplicableOverride }
      : {}),
    resolveLab: resolveLabDef
  };

  let prePlan = parseBatchSpecJson(
    rawSpecText,
    BATCH_LIMIT_CEILINGS.maxBatchSweepSpecBytes,
    validationOptions
  );
  if (tracePolicy !== undefined) {
    const overriddenSpec: BatchExperimentSpecV1 = {
      ...prePlan.spec,
      runLimits: {
        ...(prePlan.spec.runLimits ?? {}),
        traceOverflowPolicy: tracePolicy
      }
    };
    prePlan = validateBatchSpec(overriddenSpec, validationOptions);
  }

  let effectiveSpec = prePlan.spec;
  if (effectiveSpec.source.kind === "EXPERIMENT_FILE") {
    const rawRelPath = effectiveSpec.source.path;
    if (rawRelPath === "-") {
      throw new CliFailureError(
        EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY,
        "INVALID_ARGUMENT",
        'Batch EXPERIMENT_FILE source.path cannot be "-" (stdin)'
      );
    }
    const baseDir = specSource === "-" ? process.cwd() : path.dirname(path.resolve(specSource));
    const resolvedExpPath = path.isAbsolute(rawRelPath)
      ? rawRelPath
      : path.resolve(baseDir, rawRelPath);

    preflightOutputPaths([...inputPaths, resolvedExpPath], buildOutputPreflightEntries({ outPath }));

    const expText = await readInputWithByteLimit({
      source: resolvedExpPath,
      maxBytes: SDK_BYTE_LIMITS.maxExperimentJsonBytes,
      label: "Batch EXPERIMENT_FILE target"
    });
    const expVal = parseExperimentJson(expText, SDK_BYTE_LIMITS.maxExperimentJsonBytes);
    if (!expVal.valid || !expVal.compatible || !expVal.normalizedExperiment) {
      const firstErr = expVal.issues.find((i) => i.severity === "error");
      throw new CliFailureError(
        EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY,
        !expVal.compatible ? "INCOMPATIBLE_SCHEMA" : firstErr?.code ?? "INVALID_EXPERIMENT",
        `Batch EXPERIMENT_FILE "${rawRelPath}": ${
          !expVal.compatible
            ? `incompatible engine range "${expVal.compatibility.declaredRange}"`
            : firstErr?.message ?? "schema validation failed"
        }`,
        { category: "VALIDATION", path: resolvedExpPath }
      );
    }
    effectiveSpec = {
      ...effectiveSpec,
      source: {
        kind: "EXPERIMENT",
        experiment: expVal.normalizedExperiment
      }
    };
  }

  const sig = installSignalCancellation((sigName) => {
    if (!quiet) {
      io.writeStderr(
        formatDiagnosticLine({
          ok: false,
          exitCode: EXIT_CODES.CANCELLED_OR_TIMEOUT,
          code: "SIGNAL_CANCELLED",
          category: "CANCELLATION",
          message: `Received ${sigName}; cancelling batch execution at next slice boundary`
        })
      );
    }
  });

  try {
    if (verbose && !quiet) {
      io.writeStderr(
        `Starting sequential batch "${effectiveSpec.name}" (scheduled=${String(prePlan.expandedTrials.length)}, concurrency=1)\n`
      );
    }

    const report = await runBatchAsync(effectiveSpec, {
      ...(maxRunsOverride !== undefined ? { maxRunsOverride } : {}),
      ...(loadedExtraAssertions ? { extraAssertions: loadedExtraAssertions.assertions } : {}),
      ...(failFast !== undefined ? { failFast } : {}),
      ...(assertionFlags.failOnNotApplicableOverride !== undefined
        ? { failOnNotApplicable: assertionFlags.failOnNotApplicableOverride }
        : {}),
      resolveLab: resolveLabDef,
      signal: sig.signal,
      ...(wallTimeoutMs !== undefined ? { maxWallClockMs: wallTimeoutMs } : {}),
      ...(sliceEvents !== undefined ? { maxSliceEvents: sliceEvents } : {}),
      ...(sliceWallMs !== undefined ? { maxSliceWallMs: sliceWallMs } : {}),
      scheduler: createNodeYieldScheduler(),
      onProgress:
        verbose && !quiet
          ? (ev) => {
              io.writeStderr(
                `  trial ${String(ev.lastRunIndex + 1)}/${String(ev.totalScheduledRuns)} (completed=${String(ev.completedRuns)}, totalEvents=${String(ev.totalEventsExecuted)})\n`
              );
            }
          : undefined
    });

    const formatted = format === "json" ? formatJson(report) : formatBatchReportText(report);
    writePrimaryOutput({
      formattedText: formatted,
      outPath,
      format,
      quiet,
      io
    });

    if (!report.overallAssertionsPassed && !quiet) {
      io.writeStderr(
        formatDiagnosticLine({
          ok: false,
          exitCode: EXIT_CODES.ASSERTION_OR_VERIFICATION_FAILED,
          code: "BATCH_ASSERTIONS_FAILED",
          category: "VERIFICATION",
          message: `Batch verification failed (perRunFailed=${String(report.perRunAssertionsFailedCount)}, aggregatePassed=${String(report.aggregateAssertions?.allPassed ?? true)})`
        })
      );
    }

    return computeBatchExitCode(report);
  } finally {
    sig.dispose();
  }
}
