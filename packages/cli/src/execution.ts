import {
  createSimulationSession,
  validateExperimentSpec,
  type CooperativeYieldScheduler,
  type SdkExperimentDefinitionV1,
  type SdkRunResultV1,
  type SdkTraceEvent,
  type SdkTraceOverflowPolicy,
  type SimulationSession
} from "@paradox/sdk";
import {
  getBooleanFlag,
  getStringFlag,
  parseEnumFlag,
  parsePositiveFiniteNumberFlag,
  parsePositiveIntFlag,
  parseSeedValue,
  parseSha256HexFlag,
  resolveOutputFormat,
  type FlagSpec
} from "./args.js";
import {
  CliFailureError,
  EXIT_CODES,
  exitCodeForRunStatus,
  resolvePrecedentExitCode,
  type ExitCode
} from "./exit-codes.js";
import { formatDiagnosticLine, formatJson, formatRunResultText, type CliIoStreams } from "./format.js";
import {
  createNodeYieldScheduler,
  installSignalCancellation,
  preflightOutputPaths,
  writeFileAtomicSync,
  type OutputPathEntry
} from "./io.js";

export const RUN_FLAG_SPECS: readonly FlagSpec[] = [
  { name: "seed", kind: "string" },
  { name: "max-time-ms", kind: "string" },
  { name: "max-events", kind: "string" },
  { name: "wall-timeout-ms", kind: "string" },
  { name: "trace-policy", kind: "string" },
  { name: "trace-overflow", kind: "string" },
  { name: "slice-events", kind: "string" },
  { name: "slice-wall-ms", kind: "string" },
  { name: "verify-hash", kind: "string" },
  { name: "out", kind: "string" },
  { name: "bundle-out", kind: "string" },
  { name: "artifact-out", kind: "string" },
  { name: "repro-out", kind: "string" },
  { name: "trace-out", kind: "string" },
  { name: "format", kind: "string" },
  { name: "json", kind: "boolean" },
  { name: "verbose", kind: "boolean" },
  { name: "quiet", kind: "boolean", short: "q" },
  { name: "help", kind: "boolean", short: "h" }
] as const;

export interface CommonRunFlagValues {
  readonly seedOverride?: string | number | undefined;
  readonly maxTimeMs?: number | undefined;
  readonly maxEvents?: number | undefined;
  readonly wallTimeoutMs?: number | undefined;
  readonly tracePolicy?: SdkTraceOverflowPolicy | undefined;
  readonly sliceEvents?: number | undefined;
  readonly sliceWallMs?: number | undefined;
  readonly verifyHash?: string | undefined;
  readonly outPath?: string | undefined;
  readonly bundleOutPath?: string | undefined;
  readonly artifactOutPath?: string | undefined;
  readonly traceOutPath?: string | undefined;
  readonly format: "text" | "json";
  readonly quiet: boolean;
  readonly verbose: boolean;
}

export function extractCommonRunFlags(flags: ReadonlyMap<string, string | boolean>): CommonRunFlagValues {
  const format = resolveOutputFormat(flags);
  const quiet = getBooleanFlag(flags, "quiet");
  const verbose = getBooleanFlag(flags, "verbose");

  const seedRaw = getStringFlag(flags, "seed");
  const seedOverride = seedRaw !== undefined ? parseSeedValue(seedRaw) : undefined;

  const maxTimeRaw = getStringFlag(flags, "max-time-ms");
  const maxTimeMs =
    maxTimeRaw !== undefined ? parsePositiveFiniteNumberFlag(maxTimeRaw, "max-time-ms") : undefined;

  const maxEventsRaw = getStringFlag(flags, "max-events");
  const maxEvents =
    maxEventsRaw !== undefined ? parsePositiveIntFlag(maxEventsRaw, "max-events") : undefined;

  const wallTimeoutRaw = getStringFlag(flags, "wall-timeout-ms");
  const wallTimeoutMs =
    wallTimeoutRaw !== undefined
      ? parsePositiveFiniteNumberFlag(wallTimeoutRaw, "wall-timeout-ms")
      : undefined;

  const policyA = getStringFlag(flags, "trace-policy");
  const policyB = getStringFlag(flags, "trace-overflow");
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

  const sliceEventsRaw = getStringFlag(flags, "slice-events");
  const sliceEvents =
    sliceEventsRaw !== undefined ? parsePositiveIntFlag(sliceEventsRaw, "slice-events") : undefined;

  const sliceWallRaw = getStringFlag(flags, "slice-wall-ms");
  const sliceWallMs =
    sliceWallRaw !== undefined ? parsePositiveFiniteNumberFlag(sliceWallRaw, "slice-wall-ms") : undefined;

  const verifyRaw = getStringFlag(flags, "verify-hash");
  const verifyHash = verifyRaw !== undefined ? parseSha256HexFlag(verifyRaw, "verify-hash") : undefined;

  const artifactA = getStringFlag(flags, "artifact-out");
  const artifactB = getStringFlag(flags, "repro-out");
  if (artifactA !== undefined && artifactB !== undefined && artifactA !== artifactB) {
    throw new CliFailureError(
      EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY,
      "CONFLICTING_FLAGS",
      "Cannot combine different --artifact-out and --repro-out paths"
    );
  }

  return {
    seedOverride,
    maxTimeMs,
    maxEvents,
    wallTimeoutMs,
    tracePolicy,
    sliceEvents,
    sliceWallMs,
    verifyHash,
    outPath: getStringFlag(flags, "out"),
    bundleOutPath: getStringFlag(flags, "bundle-out"),
    artifactOutPath: artifactA ?? artifactB,
    traceOutPath: getStringFlag(flags, "trace-out"),
    format,
    quiet,
    verbose
  };
}

export function buildOutputPreflightEntries(opts: {
  readonly outPath?: string | undefined;
  readonly bundleOutPath?: string | undefined;
  readonly artifactOutPath?: string | undefined;
  readonly traceOutPath?: string | undefined;
}): readonly OutputPathEntry[] {
  const entries: OutputPathEntry[] = [];
  if (opts.outPath !== undefined) entries.push({ flagName: "out", path: opts.outPath });
  if (opts.bundleOutPath !== undefined) entries.push({ flagName: "bundle-out", path: opts.bundleOutPath });
  if (opts.artifactOutPath !== undefined) entries.push({ flagName: "artifact-out", path: opts.artifactOutPath });
  if (opts.traceOutPath !== undefined) entries.push({ flagName: "trace-out", path: opts.traceOutPath });
  return entries;
}

export function applyExperimentCliOverrides(
  base: SdkExperimentDefinitionV1,
  overrides: {
    readonly seedOverride?: string | number | undefined;
    readonly maxTimeMs?: number | undefined;
    readonly maxEvents?: number | undefined;
  }
): SdkExperimentDefinitionV1 {
  if (
    overrides.seedOverride === undefined &&
    overrides.maxTimeMs === undefined &&
    overrides.maxEvents === undefined
  ) {
    return base;
  }

  const candidate: SdkExperimentDefinitionV1 = {
    ...JSON.parse(JSON.stringify(base)) as SdkExperimentDefinitionV1,
    ...(overrides.seedOverride !== undefined ? { seed: overrides.seedOverride } : {}),
    termination: {
      ...base.termination,
      ...(overrides.maxTimeMs !== undefined ? { maxVirtualTimeMs: overrides.maxTimeMs } : {})
    },
    ...(overrides.maxEvents !== undefined
      ? {
          limits: {
            ...(base.limits ?? {}),
            maxSimulationEvents: overrides.maxEvents
          }
        }
      : {})
  };

  const report = validateExperimentSpec(candidate);
  if (!report.valid || !report.compatible || !report.normalizedExperiment) {
    const firstErr = report.issues.find((i) => i.severity === "error");
    throw new CliFailureError(
      EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY,
      firstErr?.code ?? "INVALID_EXPERIMENT",
      firstErr?.message ?? "Overridden experiment configuration is invalid",
      { category: "VALIDATION", ...(firstErr?.fieldPath !== undefined ? { path: firstErr.fieldPath } : {}) }
    );
  }
  return report.normalizedExperiment;
}

function collectAllTraceEvents(session: SimulationSession): readonly SdkTraceEvent[] {
  const events: SdkTraceEvent[] = [];
  const pageSize = 5_000;
  let offset = 0;
  while (true) {
    const page = session.queryTrace({}, { offset, limit: pageSize });
    for (const ev of page.events) {
      events.push(ev);
    }
    offset += page.events.length;
    if (offset >= page.totalMatched || page.events.length === 0) {
      break;
    }
  }
  return events;
}

export function writePrimaryOutput(options: {
  readonly formattedText: string;
  readonly outPath?: string | undefined;
  readonly format: "text" | "json";
  readonly quiet: boolean;
  readonly io: CliIoStreams;
}): void {
  if (options.outPath !== undefined) {
    writeFileAtomicSync(options.outPath, options.formattedText);
    if (!options.quiet && options.format === "json") {
      options.io.writeStdout(options.formattedText);
    }
    return;
  }
  if (options.format === "json" || !options.quiet) {
    options.io.writeStdout(options.formattedText);
  }
}

export async function runSessionAndFinalize(options: {
  readonly session: SimulationSession;
  readonly flags: CommonRunFlagValues;
  readonly inputPaths: readonly string[];
  readonly io: CliIoStreams;
  readonly scheduler?: CooperativeYieldScheduler | undefined;
  readonly beforeRun?: (() => void) | undefined;
}): Promise<ExitCode> {
  const { session, flags, io } = options;
  preflightOutputPaths(options.inputPaths, buildOutputPreflightEntries(flags));

  const sig = installSignalCancellation((sigName) => {
    if (!flags.quiet) {
      io.writeStderr(
        formatDiagnosticLine({
          ok: false,
          exitCode: EXIT_CODES.CANCELLED_OR_TIMEOUT,
          code: "SIGNAL_CANCELLED",
          category: "CANCELLATION",
          message: `Received ${sigName}; cancelling simulation at next slice boundary`
        })
      );
    }
  });

  try {
    if (options.beforeRun) {
      options.beforeRun();
    }
    if (flags.verbose && !flags.quiet) {
      io.writeStderr(`Starting cooperative execution (branch=${session.activeBranchId})\n`);
    }

    const result = await session.runToCompletionAsync({
      signal: sig.signal,
      ...(flags.wallTimeoutMs !== undefined ? { maxWallClockMs: flags.wallTimeoutMs } : {}),
      ...(flags.sliceEvents !== undefined ? { maxSliceEvents: flags.sliceEvents } : {}),
      ...(flags.sliceWallMs !== undefined ? { maxSliceWallMs: flags.sliceWallMs } : {}),
      scheduler: options.scheduler ?? createNodeYieldScheduler()
    });

    return emitCompletedSessionArtifacts({ session, result, flags, io });
  } finally {
    sig.dispose();
  }
}

export function emitCompletedSessionArtifacts(options: {
  readonly session: SimulationSession;
  readonly result: SdkRunResultV1;
  readonly flags: CommonRunFlagValues;
  readonly io: CliIoStreams;
}): ExitCode {
  const { session, result, flags, io } = options;

  if (flags.traceOutPath !== undefined) {
    const events = collectAllTraceEvents(session);
    writeFileAtomicSync(
      flags.traceOutPath,
      formatJson({
        traceDigest: result.traceDigest,
        events
      })
    );
  }

  if (flags.artifactOutPath !== undefined) {
    const artifact = session.exportReproducibilityArtifact();
    writeFileAtomicSync(flags.artifactOutPath, formatJson(artifact));
  }

  if (flags.bundleOutPath !== undefined) {
    if (result.termination.deterministic) {
      const ckpts = session.listCheckpoints(session.activeBranchId);
      const hasAtCurrentSeq = ckpts.some(
        (c) => c.lastProcessedSeq === result.termination.eventsProcessed && c.virtualTimeUs === result.termination.virtualTimeUs
      );
      if (!hasAtCurrentSeq) {
        session.captureCheckpoint({
          label: `Terminal snapshot (${result.termination.status})`,
          pinned: true,
          createdAtIso: new Date().toISOString()
        });
      }
      const bundle = session.exportWorkspaceBundle(new Date().toISOString());
      writeFileAtomicSync(flags.bundleOutPath, formatJson(bundle));
    } else if (!flags.quiet) {
      io.writeStderr(
        formatDiagnosticLine({
          ok: false,
          exitCode: exitCodeForRunStatus(result.termination.status),
          code: "BUNDLE_EXPORT_SKIPPED",
          category: "CANCELLATION",
          message: `Skipped --bundle-out because termination status ${result.termination.status} is non-deterministic`
        })
      );
    }
  }

  const codes: ExitCode[] = [exitCodeForRunStatus(result.termination.status)];

  if (result.traceDigest.traceTruncated && !flags.quiet) {
    io.writeStderr(
      `Warning: trace truncated under ${result.traceDigest.overflowPolicy} (evicted=${String(result.traceDigest.traceEvictedCount)})\n`
    );
  }

  if (flags.verifyHash !== undefined) {
    if (result.canonicalStateHash !== flags.verifyHash) {
      codes.push(EXIT_CODES.ASSERTION_OR_VERIFICATION_FAILED);
      io.writeStderr(
        formatDiagnosticLine({
          ok: false,
          exitCode: EXIT_CODES.ASSERTION_OR_VERIFICATION_FAILED,
          code: "HASH_VERIFICATION_FAILED",
          category: "VERIFICATION",
          message: `Expected canonicalStateHash ${flags.verifyHash}, observed ${result.canonicalStateHash}`
        })
      );
    }
  }

  const formatted = flags.format === "json" ? formatJson(result) : formatRunResultText(result);
  writePrimaryOutput({
    formattedText: formatted,
    outPath: flags.outPath,
    format: flags.format,
    quiet: flags.quiet,
    io
  });

  if (result.termination.error && !flags.quiet) {
    io.writeStderr(
      formatDiagnosticLine({
        ok: false,
        exitCode: exitCodeForRunStatus(result.termination.status),
        code: result.termination.error.code,
        category: result.termination.error.category,
        message: result.termination.error.message,
        ...(result.termination.error.causeCode !== undefined
          ? { causeCode: result.termination.error.causeCode }
          : {}),
        ...(result.termination.error.path !== undefined ? { path: result.termination.error.path } : {})
      })
    );
  }

  return resolvePrecedentExitCode(codes);
}

export function createConfiguredSession(
  experiment: SdkExperimentDefinitionV1,
  flags: CommonRunFlagValues
): SimulationSession {
  const overridden = applyExperimentCliOverrides(experiment, {
    seedOverride: flags.seedOverride,
    maxTimeMs: flags.maxTimeMs,
    maxEvents: flags.maxEvents
  });
  return createSimulationSession(overridden, {
    ...(flags.tracePolicy !== undefined ? { traceOverflowPolicy: flags.tracePolicy } : {})
  });
}
