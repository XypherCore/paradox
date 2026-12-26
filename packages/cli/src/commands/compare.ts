import {
  SDK_BYTE_LIMITS,
  compareIndependentExperimentsAsync,
  createSimulationSession,
  evaluateCompareAssertions,
  parseExperimentJson,
  parseWorkspaceBundleJson,
  type IndependentExperimentComparisonReport,
  type SdkBranchComparisonReport,
  type SdkBranchMutation,
  type SdkComparisonWindowMode,
  type SdkRunStatus
} from "@paradox/sdk";
import {
  ASSERTION_FLAG_SPECS,
  extractAssertionFlags,
  loadCompareAssertionsFromCli,
  type LoadedCompareAssertions
} from "../assertions.js";
import {
  getBooleanFlag,
  getStringFlag,
  parseCommandArgs,
  parseEnumFlag,
  parsePositiveFiniteNumberFlag,
  parsePositiveIntFlag,
  parseSeedValue,
  resolveOutputFormat,
  type FlagSpec
} from "../args.js";
import {
  applyExperimentCliOverrides,
  buildOutputPreflightEntries,
  writePrimaryOutput
} from "../execution.js";
import {
  CliFailureError,
  EXIT_CODES,
  exitCodeForRunStatus,
  resolvePrecedentExitCode,
  type ExitCode
} from "../exit-codes.js";
import {
  formatAssertionSummaryText,
  formatBranchCompareText,
  formatCommandHelpText,
  formatDiagnosticLine,
  formatIndependentCompareText,
  formatJson,
  type CliIoStreams
} from "../format.js";
import {
  createNodeYieldScheduler,
  installSignalCancellation,
  preflightOutputPaths,
  readInputWithByteLimit,
  writeFileAtomicSync
} from "../io.js";

const COMPARE_FLAG_SPECS: readonly FlagSpec[] = [
  { name: "branch-a", kind: "string" },
  { name: "branch-b", kind: "string" },
  { name: "fork-from", kind: "string" },
  { name: "mutations", kind: "string" },
  { name: "name", kind: "string" },
  { name: "window", kind: "string" },
  { name: "seed", kind: "string" },
  { name: "seed-a", kind: "string" },
  { name: "seed-b", kind: "string" },
  { name: "max-time-ms", kind: "string" },
  { name: "max-events", kind: "string" },
  { name: "wall-timeout-ms", kind: "string" },
  { name: "trace-policy", kind: "string" },
  { name: "trace-overflow", kind: "string" },
  { name: "slice-events", kind: "string" },
  { name: "slice-wall-ms", kind: "string" },
  ...ASSERTION_FLAG_SPECS,
  { name: "bundle-out", kind: "string" },
  { name: "out", kind: "string" },
  { name: "format", kind: "string" },
  { name: "json", kind: "boolean" },
  { name: "verbose", kind: "boolean" },
  { name: "quiet", kind: "boolean", short: "q" },
  { name: "help", kind: "boolean", short: "h" }
] as const;

function extractMutationsArray(rawText: string): readonly SdkBranchMutation[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    throw new CliFailureError(
      EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY,
      "INVALID_JSON",
      `Invalid JSON in --mutations file: ${err instanceof Error ? err.message : String(err)}`
    );
  }
  if (Array.isArray(parsed)) {
    return parsed as readonly SdkBranchMutation[];
  }
  if (parsed && typeof parsed === "object" && Array.isArray((parsed as { mutations?: unknown }).mutations)) {
    return (parsed as { mutations: readonly SdkBranchMutation[] }).mutations;
  }
  throw new CliFailureError(
    EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY,
    "INVALID_ARGUMENT",
    "--mutations JSON must be an array of BranchMutation objects or { mutations: [...] }"
  );
}

function exitCodeForComparedBranchStatus(status: SdkRunStatus): ExitCode {
  if (status === "PAUSED" || status === "IDLE") {
    return EXIT_CODES.SUCCESS;
  }
  return exitCodeForRunStatus(status);
}

function emitCompareResultAndComputeExitCode(options: {
  readonly report: IndependentExperimentComparisonReport | SdkBranchComparisonReport;
  readonly baseText: string;
  readonly statusExitCodes: readonly ExitCode[];
  readonly loadedAssertions?: LoadedCompareAssertions | undefined;
  readonly outPath?: string | undefined;
  readonly format: "text" | "json";
  readonly quiet: boolean;
  readonly io: CliIoStreams;
}): ExitCode {
  const { report, loadedAssertions, format, outPath, quiet, io } = options;
  const assertionReport = loadedAssertions
    ? evaluateCompareAssertions(report, loadedAssertions.assertions, {
        failOnNotApplicable: loadedAssertions.failOnNotApplicable
      })
    : undefined;

  if (assertionReport && !assertionReport.allPassed && !quiet) {
    io.writeStderr(
      formatDiagnosticLine({
        ok: false,
        exitCode: EXIT_CODES.ASSERTION_OR_VERIFICATION_FAILED,
        code: `ASSERTION_${assertionReport.rollupOutcome}`,
        category: "VERIFICATION",
        message: `${String(assertionReport.failCount + assertionReport.inconclusiveCount + assertionReport.errorCount + (assertionReport.failOnNotApplicable ? assertionReport.notApplicableCount : 0))} compare assertion(s) failed under rollup=${assertionReport.rollupOutcome}`
      })
    );
  }

  const payload = assertionReport ? { ...report, assertions: assertionReport } : report;
  writePrimaryOutput({
    formattedText:
      format === "json"
        ? formatJson(payload)
        : `${options.baseText}${assertionReport ? formatAssertionSummaryText(assertionReport) : ""}`,
    outPath,
    format,
    quiet,
    io
  });

  const codes = [...options.statusExitCodes];
  if (assertionReport && !assertionReport.allPassed) {
    codes.push(EXIT_CODES.ASSERTION_OR_VERIFICATION_FAILED);
  }
  return resolvePrecedentExitCode(codes);
}

export async function runCompareCommand(argv: readonly string[], io: CliIoStreams): Promise<ExitCode> {
  const parsed = parseCommandArgs(argv, COMPARE_FLAG_SPECS);
  if (getBooleanFlag(parsed.flags, "help")) {
    io.writeStdout(formatCommandHelpText("compare")!);
    return EXIT_CODES.SUCCESS;
  }

  const format = resolveOutputFormat(parsed.flags);
  const quiet = getBooleanFlag(parsed.flags, "quiet");
  const verbose = getBooleanFlag(parsed.flags, "verbose");
  const outPath = getStringFlag(parsed.flags, "out");
  const bundleOutPath = getStringFlag(parsed.flags, "bundle-out");
  const assertionFlags = extractAssertionFlags(parsed.flags);

  const branchA = getStringFlag(parsed.flags, "branch-a");
  const branchB = getStringFlag(parsed.flags, "branch-b");
  const forkFrom = getStringFlag(parsed.flags, "fork-from");
  const mutationsPath = getStringFlag(parsed.flags, "mutations");
  const branchName = getStringFlag(parsed.flags, "name") ?? "cli-fork";

  const windowRaw = getStringFlag(parsed.flags, "window") ?? "FULL_RUN";
  const windowMode = parseEnumFlag<SdkComparisonWindowMode>(windowRaw, "window", [
    "FULL_RUN",
    "SHARED_HORIZON"
  ]);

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
      ? parseEnumFlag(traceRaw, policyA !== undefined ? "trace-policy" : "trace-overflow", [
          "RING_BUFFER",
          "HALT_ON_LIMIT"
        ])
      : undefined;

  if (parsed.positionals.length === 2) {
    if (
      branchA !== undefined ||
      branchB !== undefined ||
      forkFrom !== undefined ||
      mutationsPath !== undefined ||
      getBooleanFlag(parsed.flags, "window") ||
      getStringFlag(parsed.flags, "window") !== undefined ||
      getStringFlag(parsed.flags, "name") !== undefined ||
      bundleOutPath !== undefined
    ) {
      throw new CliFailureError(
        EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY,
        "CONFLICTING_FLAGS",
        "Independent two-file comparison cannot combine workspace flags (--branch-a, --branch-b, --fork-from, --mutations, --window, --bundle-out)"
      );
    }

    const srcA = parsed.positionals[0]!;
    const srcB = parsed.positionals[1]!;
    if (srcA === "-" && srcB === "-") {
      throw new CliFailureError(
        EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY,
        "CONFLICTING_STDIN",
        "Cannot read both comparison experiments from stdin (\"-\")"
      );
    }

    const seedAll = getStringFlag(parsed.flags, "seed");
    const seedA = getStringFlag(parsed.flags, "seed-a");
    const seedB = getStringFlag(parsed.flags, "seed-b");
    if (seedAll !== undefined && (seedA !== undefined || seedB !== undefined)) {
      throw new CliFailureError(
        EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY,
        "CONFLICTING_FLAGS",
        "Cannot combine --seed with --seed-a or --seed-b"
      );
    }
    const maxTimeRaw = getStringFlag(parsed.flags, "max-time-ms");
    const maxTimeMs =
      maxTimeRaw !== undefined ? parsePositiveFiniteNumberFlag(maxTimeRaw, "max-time-ms") : undefined;
    const maxEventsRaw = getStringFlag(parsed.flags, "max-events");
    const maxEvents =
      maxEventsRaw !== undefined ? parsePositiveIntFlag(maxEventsRaw, "max-events") : undefined;

    const loadedCompareAssertions = await loadCompareAssertionsFromCli({
      parsedFlags: assertionFlags,
      existingStdinUsed: srcA === "-" || srcB === "-",
      stdinStream: io.stdinStream
    });
    const compareInputs = loadedCompareAssertions ? [srcA, srcB, loadedCompareAssertions.assertPath] : [srcA, srcB];
    preflightOutputPaths(compareInputs, buildOutputPreflightEntries({ outPath }));

    const [textA, textB] = await Promise.all([
      readInputWithByteLimit({
        source: srcA,
        maxBytes: SDK_BYTE_LIMITS.maxExperimentJsonBytes,
        label: "Baseline experiment JSON",
        ...(io.stdinStream !== undefined ? { stdinStream: io.stdinStream } : {})
      }),
      readInputWithByteLimit({
        source: srcB,
        maxBytes: SDK_BYTE_LIMITS.maxExperimentJsonBytes,
        label: "Candidate experiment JSON",
        ...(io.stdinStream !== undefined ? { stdinStream: io.stdinStream } : {})
      })
    ]);

    const valA = parseExperimentJson(textA, SDK_BYTE_LIMITS.maxExperimentJsonBytes);
    const valB = parseExperimentJson(textB, SDK_BYTE_LIMITS.maxExperimentJsonBytes);
    for (const [label, v] of [
      ["Baseline experiment", valA],
      ["Candidate experiment", valB]
    ] as const) {
      if (!v.valid || !v.compatible || !v.normalizedExperiment) {
        const firstErr = v.issues.find((i) => i.severity === "error");
        throw new CliFailureError(
          EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY,
          !v.compatible ? "INCOMPATIBLE_SCHEMA" : firstErr?.code ?? "INVALID_EXPERIMENT",
          `${label}: ${
            !v.compatible
              ? `incompatible engine range "${v.compatibility.declaredRange}"`
              : firstErr?.message ?? "schema validation failed"
          }`
        );
      }
    }

    const expA = applyExperimentCliOverrides(valA.normalizedExperiment!, {
      seedOverride: seedAll !== undefined ? parseSeedValue(seedAll) : seedA !== undefined ? parseSeedValue(seedA) : undefined,
      maxTimeMs,
      maxEvents
    });
    const expB = applyExperimentCliOverrides(valB.normalizedExperiment!, {
      seedOverride: seedAll !== undefined ? parseSeedValue(seedAll) : seedB !== undefined ? parseSeedValue(seedB) : undefined,
      maxTimeMs,
      maxEvents
    });

    const sig = installSignalCancellation((sigName) => {
      if (!quiet) {
        io.writeStderr(
          formatDiagnosticLine({
            ok: false,
            exitCode: EXIT_CODES.CANCELLED_OR_TIMEOUT,
            code: "SIGNAL_CANCELLED",
            category: "CANCELLATION",
            message: `Received ${sigName}; cancelling experiment comparison`
          })
        );
      }
    });

    try {
      if (verbose && !quiet) {
        io.writeStderr("Starting cooperative execution (mode=independent-compare)\n");
      }
      const report = await compareIndependentExperimentsAsync({
        baseline: expA,
        candidate: expB,
        ...(tracePolicy !== undefined ? { traceOverflowPolicy: tracePolicy } : {}),
        signal: sig.signal,
        ...(wallTimeoutMs !== undefined ? { maxWallClockMs: wallTimeoutMs } : {}),
        ...(sliceEvents !== undefined ? { maxSliceEvents: sliceEvents } : {}),
        ...(sliceWallMs !== undefined ? { maxSliceWallMs: sliceWallMs } : {}),
        scheduler: createNodeYieldScheduler()
      });

      if (report.durationMismatchWarning && !quiet) {
        io.writeStderr(`Warning: ${report.durationMismatchWarning}\n`);
      }

      return emitCompareResultAndComputeExitCode({
        report,
        baseText: formatIndependentCompareText(report),
        statusExitCodes: [
          exitCodeForRunStatus(report.baselineResult.termination.status),
          exitCodeForRunStatus(report.candidateResult.termination.status)
        ],
        loadedAssertions: loadedCompareAssertions,
        outPath,
        format,
        quiet,
        io
      });
    } finally {
      sig.dispose();
    }
  }

  if (parsed.positionals.length !== 1) {
    throw new CliFailureError(
      EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY,
      "INVALID_ARGUMENT",
      "Usage: paradox compare <expA> <expB> | paradox compare <bundle> --branch-a <id> --branch-b <id> | paradox compare <bundle> --fork-from <ckptId> [--mutations <file>]"
    );
  }

  if (
    getStringFlag(parsed.flags, "seed") !== undefined ||
    getStringFlag(parsed.flags, "seed-a") !== undefined ||
    getStringFlag(parsed.flags, "seed-b") !== undefined ||
    getStringFlag(parsed.flags, "max-time-ms") !== undefined ||
    getStringFlag(parsed.flags, "max-events") !== undefined
  ) {
    throw new CliFailureError(
      EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY,
      "CONFLICTING_FLAGS",
      "--seed, --seed-a, --seed-b, --max-time-ms and --max-events apply only to two-file experiment comparison"
    );
  }

  const bundleSource = parsed.positionals[0]!;
  if (forkFrom !== undefined && branchB !== undefined) {
    throw new CliFailureError(
      EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY,
      "CONFLICTING_FLAGS",
      "Cannot combine --fork-from with --branch-b"
    );
  }
  if (forkFrom === undefined && (branchA === undefined || branchB === undefined)) {
    throw new CliFailureError(
      EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY,
      "INVALID_ARGUMENT",
      "Workspace comparison requires either (--branch-a <id> --branch-b <id>) or (--fork-from <checkpointId>)"
    );
  }
  if (forkFrom === undefined && (mutationsPath !== undefined || bundleOutPath !== undefined)) {
    throw new CliFailureError(
      EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY,
      "CONFLICTING_FLAGS",
      "--mutations and --bundle-out require --fork-from"
    );
  }
  if (bundleSource === "-" && mutationsPath === "-") {
    throw new CliFailureError(
      EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY,
      "CONFLICTING_STDIN",
      "Cannot read both bundle and --mutations from stdin (\"-\")"
    );
  }

  const loadedCompareAssertions = await loadCompareAssertionsFromCli({
    parsedFlags: assertionFlags,
    existingStdinUsed: bundleSource === "-" || mutationsPath === "-",
    stdinStream: io.stdinStream
  });
  const baseInputs = mutationsPath !== undefined ? [bundleSource, mutationsPath] : [bundleSource];
  const inputPaths = loadedCompareAssertions ? [...baseInputs, loadedCompareAssertions.assertPath] : baseInputs;
  preflightOutputPaths(inputPaths, buildOutputPreflightEntries({ outPath, bundleOutPath }));

  const bundleText = await readInputWithByteLimit({
    source: bundleSource,
    maxBytes: SDK_BYTE_LIMITS.maxWorkspaceBundleBytes,
    label: "Workspace bundle",
    ...(io.stdinStream !== undefined ? { stdinStream: io.stdinStream } : {})
  });
  const bundleCheck = parseWorkspaceBundleJson(bundleText);
  if (!bundleCheck.valid || !bundleCheck.bundle) {
    const firstErr = bundleCheck.issues.find((i) => i.severity === "error");
    throw new CliFailureError(
      EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY,
      firstErr?.code ?? "INVALID_EXPERIMENT",
      firstErr?.message ?? "Workspace bundle validation failed"
    );
  }

  let mutations: readonly SdkBranchMutation[] = [];
  if (mutationsPath !== undefined) {
    const mutText = await readInputWithByteLimit({
      source: mutationsPath,
      maxBytes: SDK_BYTE_LIMITS.maxExperimentJsonBytes,
      label: "Mutations file",
      ...(io.stdinStream !== undefined ? { stdinStream: io.stdinStream } : {})
    });
    mutations = extractMutationsArray(mutText);
  }

  const sig = installSignalCancellation((sigName) => {
    if (!quiet) {
      io.writeStderr(
        formatDiagnosticLine({
          ok: false,
          exitCode: EXIT_CODES.CANCELLED_OR_TIMEOUT,
          code: "SIGNAL_CANCELLED",
          category: "CANCELLATION",
          message: `Received ${sigName}; cancelling branch comparison`
        })
      );
    }
  });

  const session = createSimulationSession(bundleCheck.bundle.baseExperiment, {
    ...(tracePolicy !== undefined ? { traceOverflowPolicy: tracePolicy } : {})
  });

  try {
    session.loadWorkspaceBundle(bundleCheck.bundle);

    const compareStartMs = performance.now();
    const remainingWallTimeoutMs = (): number | undefined =>
      wallTimeoutMs !== undefined
        ? Math.max(0.001, wallTimeoutMs - (performance.now() - compareStartMs))
        : undefined;

    let resolvedBranchA: string;
    let resolvedBranchB: string;
    let forkDeterministicOk = true;
    let forkExitCode: ExitCode = EXIT_CODES.SUCCESS;

    if (forkFrom !== undefined) {
      const parentCkpt = session.listCheckpoints().find((c) => c.checkpointId === forkFrom);
      if (!parentCkpt) {
        throw new CliFailureError(
          EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY,
          "INVALID_ARGUMENT",
          `Checkpoint "${forkFrom}" not found in workspace bundle`
        );
      }

      const forked = session.forkBranch({
        fromCheckpointId: forkFrom,
        name: branchName,
        mutations,
        nowIso: new Date().toISOString()
      });

      const forkBudgetMs = remainingWallTimeoutMs();
      const forkRun = await session.runToCompletionAsync({
        signal: sig.signal,
        ...(forkBudgetMs !== undefined ? { maxWallClockMs: forkBudgetMs } : {}),
        ...(sliceEvents !== undefined ? { maxSliceEvents: sliceEvents } : {}),
        ...(sliceWallMs !== undefined ? { maxSliceWallMs: sliceWallMs } : {}),
        scheduler: createNodeYieldScheduler()
      });

      forkExitCode = exitCodeForRunStatus(forkRun.termination.status);
      forkDeterministicOk = forkRun.termination.deterministic;
      if (!forkDeterministicOk) {
        if (format === "json") {
          io.writeStdout(
            formatJson({
              ok: false,
              exitCode: forkExitCode,
              stage: "FORK_EXECUTION",
              branchId: forked.branch.branchId,
              termination: forkRun.termination
            })
          );
        }
        if (!quiet) {
          io.writeStderr(
            formatDiagnosticLine({
              ok: false,
              exitCode: forkExitCode,
              code: forkRun.termination.status,
              category: forkExitCode === EXIT_CODES.CANCELLED_OR_TIMEOUT ? "CANCELLATION" : "INTERNAL",
              message: `Forked branch "${forked.branch.branchId}" stopped with non-deterministic status ${forkRun.termination.status}`
            })
          );
        }
        return forkExitCode;
      }

      if (bundleOutPath !== undefined) {
        const updatedBundle = session.exportWorkspaceBundle(new Date().toISOString());
        writeFileAtomicSync(bundleOutPath, formatJson(updatedBundle));
      }

      resolvedBranchA = branchA ?? parentCkpt.branchId;
      resolvedBranchB = forked.branch.branchId;
    } else {
      resolvedBranchA = branchA!;
      resolvedBranchB = branchB!;
    }

    if (verbose && !quiet) {
      io.writeStderr("Starting cooperative execution (mode=branch-compare)\n");
    }
    const compareBudgetMs = remainingWallTimeoutMs();
    const report = await session.compareBranchesAsync({
      branchIdA: resolvedBranchA,
      branchIdB: resolvedBranchB,
      windowMode,
      signal: sig.signal,
      ...(compareBudgetMs !== undefined ? { maxWallClockMs: compareBudgetMs } : {}),
      ...(sliceWallMs !== undefined ? { maxSliceWallMs: sliceWallMs } : {}),
      scheduler: createNodeYieldScheduler()
    });

    if (!quiet) {
      for (const w of report.warnings) {
        io.writeStderr(`Warning [${w.code}]: ${w.message}\n`);
      }
    }

    return emitCompareResultAndComputeExitCode({
      report,
      baseText: formatBranchCompareText(report),
      statusExitCodes: [
        forkExitCode,
        exitCodeForComparedBranchStatus(report.branchA.status),
        exitCodeForComparedBranchStatus(report.branchB.status)
      ],
      loadedAssertions: loadedCompareAssertions,
      outPath,
      format,
      quiet,
      io
    });
  } finally {
    sig.dispose();
    session.dispose();
  }
}
