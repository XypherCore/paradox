import {
  SDK_BYTE_LIMITS,
  createSimulationSession,
  evaluateAssertions,
  parseExperimentJson,
  parseWorkspaceBundleJson,
  reproduceFromArtifactAsync,
  type SdkReproducibilityArtifactV1,
  type SdkRunResultV1,
  type SdkWorkspaceBundleV2
} from "@paradox/sdk";
import { getBooleanFlag, getStringFlag, parseCommandArgs, parseEnumFlag, type FlagSpec } from "../args.js";
import { computeSingleRunExitCode, loadRunAssertionsFromCli } from "../assertions.js";
import {
  RUN_FLAG_SPECS,
  buildOutputPreflightEntries,
  createConfiguredSession,
  extractCommonRunFlags,
  runSessionAndFinalize,
  writePrimaryOutput
} from "../execution.js";
import {
  CliFailureError,
  EXIT_CODES,
  type ExitCode
} from "../exit-codes.js";
import {
  formatAssertionSummaryText,
  formatCommandHelpText,
  formatDiagnosticLine,
  formatJson,
  formatRunResultText,
  type CliIoStreams
} from "../format.js";
import {
  createNodeYieldScheduler,
  installSignalCancellation,
  preflightOutputPaths,
  readInputWithByteLimit
} from "../io.js";

const REPLAY_FLAG_SPECS: readonly FlagSpec[] = [
  ...RUN_FLAG_SPECS,
  { name: "kind", kind: "string" },
  { name: "bundle", kind: "string" },
  { name: "branch", kind: "string" },
  { name: "checkpoint", kind: "string" }
] as const;

export async function runReplayCommand(argv: readonly string[], io: CliIoStreams): Promise<ExitCode> {
  const parsed = parseCommandArgs(argv, REPLAY_FLAG_SPECS);
  if (getBooleanFlag(parsed.flags, "help")) {
    io.writeStdout(formatCommandHelpText("replay")!);
    return EXIT_CODES.SUCCESS;
  }
  if (parsed.positionals.length !== 1) {
    throw new CliFailureError(
      EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY,
      "INVALID_ARGUMENT",
      "Usage: paradox replay <file|-> [--bundle <bundle.json>] [--branch <id>] [--checkpoint <id>]"
    );
  }

  const flags = extractCommonRunFlags(parsed.flags);
  const source = parsed.positionals[0]!;
  const kindRaw = getStringFlag(parsed.flags, "kind") ?? "auto";
  const kind = parseEnumFlag(kindRaw, "kind", ["auto", "artifact", "bundle", "experiment"]);
  const companionBundlePath = getStringFlag(parsed.flags, "bundle");
  const branchFlag = getStringFlag(parsed.flags, "branch");
  const checkpointFlag = getStringFlag(parsed.flags, "checkpoint");

  if (source === "-" && companionBundlePath === "-") {
    throw new CliFailureError(
      EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY,
      "CONFLICTING_STDIN",
      "Cannot read both primary input and --bundle from stdin (\"-\")"
    );
  }

  const loadedAssertions = await loadRunAssertionsFromCli({
    parsedFlags: flags.assertionFlags,
    existingStdinUsed: source === "-" || companionBundlePath === "-",
    stdinStream: io.stdinStream
  });
  const baseInputs = companionBundlePath !== undefined ? [source, companionBundlePath] : [source];
  const inputPaths = loadedAssertions ? [...baseInputs, loadedAssertions.assertPath] : baseInputs;
  preflightOutputPaths(inputPaths, buildOutputPreflightEntries(flags));

  const maxPrimaryBytes =
    kind === "artifact" || kind === "experiment"
      ? SDK_BYTE_LIMITS.maxArtifactBytes
      : SDK_BYTE_LIMITS.maxWorkspaceBundleBytes;

  const rawText = await readInputWithByteLimit({
    source,
    maxBytes: maxPrimaryBytes,
    label: "Replay input",
    ...(io.stdinStream !== undefined ? { stdinStream: io.stdinStream } : {})
  });

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText);
  } catch (err) {
    throw new CliFailureError(
      EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY,
      "INVALID_JSON",
      `Invalid JSON in replay input: ${err instanceof Error ? err.message : String(err)}`
    );
  }

  const isObj = Boolean(parsedJson && typeof parsedJson === "object" && !Array.isArray(parsedJson));
  const record = isObj ? (parsedJson as Record<string, unknown>) : {};
  const detectedKind: "artifact" | "bundle" | "experiment" =
    kind !== "auto"
      ? kind
      : "reproducibilityFormatVersion" in record
        ? "artifact"
        : "bundleVersion" in record
          ? "bundle"
          : "experiment";

  if (detectedKind !== "bundle" && Buffer.byteLength(rawText, "utf8") > SDK_BYTE_LIMITS.maxExperimentJsonBytes) {
    throw new CliFailureError(
      EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY,
      "INPUT_TOO_LARGE",
      `Replay ${detectedKind} exceeded ${String(SDK_BYTE_LIMITS.maxExperimentJsonBytes)} byte limit`,
      { category: "VALIDATION", causeCode: "IMPORT_TOO_LARGE", path: source }
    );
  }

  if (detectedKind === "artifact") {
    if (
      flags.seedOverride !== undefined ||
      flags.maxTimeMs !== undefined ||
      flags.maxEvents !== undefined ||
      branchFlag !== undefined ||
      checkpointFlag !== undefined ||
      flags.traceOutPath !== undefined ||
      flags.bundleOutPath !== undefined ||
      flags.artifactOutPath !== undefined
    ) {
      throw new CliFailureError(
        EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY,
        "INVALID_ARGUMENT",
        "Artifact replay enforces recorded reproducibility parameters; --seed, --max-time-ms, --max-events, --branch, --checkpoint, --trace-out, --bundle-out and --artifact-out are not applicable"
      );
    }

    const art = parsedJson as Partial<SdkReproducibilityArtifactV1>;
    if (flags.tracePolicy !== undefined && art.traceOverflowPolicy !== undefined && flags.tracePolicy !== art.traceOverflowPolicy) {
      throw new CliFailureError(
        EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY,
        "CONFLICTING_FLAGS",
        `--trace-policy ${flags.tracePolicy} conflicts with artifact traceOverflowPolicy ${art.traceOverflowPolicy}`
      );
    }

    let companionBundle: SdkWorkspaceBundleV2 | undefined;
    if (companionBundlePath !== undefined) {
      const bundleText = await readInputWithByteLimit({
        source: companionBundlePath,
        maxBytes: SDK_BYTE_LIMITS.maxWorkspaceBundleBytes,
        label: "Companion workspace bundle",
        ...(io.stdinStream !== undefined ? { stdinStream: io.stdinStream } : {})
      });
      const bundleCheck = parseWorkspaceBundleJson(bundleText);
      if (!bundleCheck.valid || !bundleCheck.bundle) {
        const firstErr = bundleCheck.issues.find((i) => i.severity === "error");
        throw new CliFailureError(
          EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY,
          firstErr?.code ?? "INVALID_EXPERIMENT",
          firstErr?.message ?? "Companion workspace bundle is invalid"
        );
      }
      companionBundle = bundleCheck.bundle;
    }

    const sig = installSignalCancellation((sigName) => {
      if (!flags.quiet) {
        io.writeStderr(
          formatDiagnosticLine({
            ok: false,
            exitCode: EXIT_CODES.CANCELLED_OR_TIMEOUT,
            code: "SIGNAL_CANCELLED",
            category: "CANCELLATION",
            message: `Received ${sigName}; cancelling artifact replay`
          })
        );
      }
    });

    let result: SdkRunResultV1;
    try {
      result = await reproduceFromArtifactAsync(parsedJson, {
        ...(companionBundle !== undefined ? { workspaceBundle: companionBundle } : {}),
        signal: sig.signal,
        ...(flags.wallTimeoutMs !== undefined ? { maxWallClockMs: flags.wallTimeoutMs } : {}),
        ...(flags.sliceEvents !== undefined ? { maxSliceEvents: flags.sliceEvents } : {}),
        ...(flags.sliceWallMs !== undefined ? { maxSliceWallMs: flags.sliceWallMs } : {}),
        scheduler: createNodeYieldScheduler()
      });
    } finally {
      sig.dispose();
    }

    if (!flags.quiet) {
      if (result.traceDigest.traceTruncated) {
        io.writeStderr(
          `Warning [TRACE_TRUNCATED]: trace buffer evicted ${String(result.traceDigest.traceEvictedCount)} event(s).\n`
        );
      }
      if (result.termination.error) {
        io.writeStderr(
          formatDiagnosticLine({
            ok: false,
            exitCode: computeSingleRunExitCode(result, {}),
            code: result.termination.error.code,
            category: result.termination.error.category,
            message: result.termination.error.message
          })
        );
      }
    }

    const assertionReport = loadedAssertions
      ? evaluateAssertions(result, loadedAssertions.assertions, {
          failOnNotApplicable: loadedAssertions.failOnNotApplicable
        })
      : undefined;

    let verifyHashFailed = false;
    if (flags.verifyHash !== undefined && result.canonicalStateHash !== flags.verifyHash) {
      verifyHashFailed = true;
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

    if (assertionReport && !assertionReport.allPassed && !flags.quiet) {
      io.writeStderr(
        formatDiagnosticLine({
          ok: false,
          exitCode: EXIT_CODES.ASSERTION_OR_VERIFICATION_FAILED,
          code: `ASSERTION_${assertionReport.rollupOutcome}`,
          category: "VERIFICATION",
          message: `${String(assertionReport.failCount + assertionReport.inconclusiveCount + assertionReport.errorCount + (assertionReport.failOnNotApplicable ? assertionReport.notApplicableCount : 0))} assertion(s) failed under rollup=${assertionReport.rollupOutcome}`
        })
      );
    }

    const outputPayload = assertionReport ? { ...result, assertions: assertionReport } : result;
    const formatted =
      flags.format === "json"
        ? formatJson(outputPayload)
        : `${formatRunResultText(result)}${assertionReport ? formatAssertionSummaryText(assertionReport) : ""}`;
    writePrimaryOutput({
      formattedText: formatted,
      outPath: flags.outPath,
      format: flags.format,
      quiet: flags.quiet,
      io
    });

    return computeSingleRunExitCode(result, {
      verifyHashFailed,
      assertionReport
    });
  }

  if (detectedKind === "bundle") {
    if (companionBundlePath !== undefined) {
      throw new CliFailureError(
        EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY,
        "CONFLICTING_FLAGS",
        "--bundle cannot be combined with a WorkspaceBundleV2 primary input"
      );
    }
    if (
      flags.seedOverride !== undefined ||
      flags.maxTimeMs !== undefined ||
      flags.maxEvents !== undefined
    ) {
      throw new CliFailureError(
        EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY,
        "INVALID_ARGUMENT",
        "Workspace bundle replay preserves recorded configuration; --seed, --max-time-ms and --max-events cannot modify restored checkpoints"
      );
    }

    const bundleCheck = parseWorkspaceBundleJson(rawText);
    if (!bundleCheck.valid || !bundleCheck.bundle) {
      const firstErr = bundleCheck.issues.find((i) => i.severity === "error");
      throw new CliFailureError(
        EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY,
        firstErr?.code ?? "INVALID_EXPERIMENT",
        firstErr?.message ?? "Workspace bundle validation failed"
      );
    }

    const session = createSimulationSession(bundleCheck.bundle.baseExperiment, {
      ...(flags.tracePolicy !== undefined ? { traceOverflowPolicy: flags.tracePolicy } : {})
    });
    try {
      session.loadWorkspaceBundle(bundleCheck.bundle, branchFlag);
      if (checkpointFlag !== undefined) {
        const ckpts = session.listCheckpoints(branchFlag);
        const match = ckpts.find((c) => c.checkpointId === checkpointFlag);
        if (!match) {
          throw new CliFailureError(
            EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY,
            "INVALID_ARGUMENT",
            branchFlag !== undefined
              ? `Checkpoint "${checkpointFlag}" not found on branch "${branchFlag}"`
              : `Checkpoint "${checkpointFlag}" not found in workspace bundle`
          );
        }
        session.restoreCheckpoint(checkpointFlag);
      }
      return await runSessionAndFinalize({
        session,
        flags,
        inputPaths,
        io,
        ...(loadedAssertions !== undefined ? { loadedAssertions } : {})
      });
    } finally {
      session.dispose();
    }
  }

  // Experiment replay with optional --seed / --verify-hash
  if (companionBundlePath !== undefined || branchFlag !== undefined || checkpointFlag !== undefined) {
    throw new CliFailureError(
      EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY,
      "INVALID_ARGUMENT",
      "--bundle, --branch and --checkpoint apply only to artifact or workspace bundle inputs"
    );
  }
  const validation = parseExperimentJson(rawText, SDK_BYTE_LIMITS.maxExperimentJsonBytes);
  if (!validation.valid || !validation.compatible || !validation.normalizedExperiment) {
    const firstErr = validation.issues.find((i) => i.severity === "error");
    throw new CliFailureError(
      EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY,
      !validation.compatible ? "INCOMPATIBLE_SCHEMA" : firstErr?.code ?? "INVALID_EXPERIMENT",
      !validation.compatible
        ? `Incompatible engine range "${validation.compatibility.declaredRange}" for engine ${validation.engineVersion}`
        : firstErr?.message ?? "Experiment failed validation"
    );
  }

  const session = createConfiguredSession(validation.normalizedExperiment, flags);
  try {
    return await runSessionAndFinalize({
      session,
      flags,
      inputPaths,
      io,
      ...(loadedAssertions !== undefined ? { loadedAssertions } : {})
    });
  } finally {
    session.dispose();
  }
}
