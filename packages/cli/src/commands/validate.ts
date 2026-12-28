import {
  SDK_BYTE_LIMITS,
  parseExperimentJson,
  parseWorkspaceBundleJson,
  type SdkExperimentValidationReport,
  type SdkWorkspaceBundleValidationReport
} from "@paradox/sdk";
import {
  getBooleanFlag,
  getStringFlag,
  parseCommandArgs,
  parseEnumFlag,
  resolveOutputFormat,
  type FlagSpec
} from "../args.js";
import { buildOutputPreflightEntries, writePrimaryOutput } from "../execution.js";
import { CliFailureError, EXIT_CODES, type ExitCode } from "../exit-codes.js";
import { safeParseCliJson } from "../safe-json.js";
import {
  formatCommandHelpText,
  formatJson,
  formatValidationText,
  type CliIoStreams
} from "../format.js";
import { preflightOutputPaths, readInputWithByteLimit } from "../io.js";

const VALIDATE_FLAG_SPECS: readonly FlagSpec[] = [
  { name: "kind", kind: "string" },
  { name: "strict", kind: "boolean" },
  { name: "out", kind: "string" },
  { name: "format", kind: "string" },
  { name: "json", kind: "boolean" },
  { name: "quiet", kind: "boolean", short: "q" },
  { name: "help", kind: "boolean", short: "h" }
] as const;

export async function runValidateCommand(argv: readonly string[], io: CliIoStreams): Promise<ExitCode> {
  const parsed = parseCommandArgs(argv, VALIDATE_FLAG_SPECS);
  if (getBooleanFlag(parsed.flags, "help")) {
    io.writeStdout(formatCommandHelpText("validate")!);
    return EXIT_CODES.SUCCESS;
  }
  if (parsed.positionals.length !== 1) {
    throw new CliFailureError(
      EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY,
      "INVALID_ARGUMENT",
      "Usage: paradox validate <file|->"
    );
  }

  const format = resolveOutputFormat(parsed.flags);
  const quiet = getBooleanFlag(parsed.flags, "quiet");
  const strict = getBooleanFlag(parsed.flags, "strict");
  const outPath = getStringFlag(parsed.flags, "out");
  const kindRaw = getStringFlag(parsed.flags, "kind") ?? "auto";
  const kind = parseEnumFlag(kindRaw, "kind", ["auto", "experiment", "bundle"]);

  const source = parsed.positionals[0]!;
  if (outPath !== undefined) {
    preflightOutputPaths([source], buildOutputPreflightEntries({ outPath }));
  }

  const streamLimit =
    kind === "experiment"
      ? SDK_BYTE_LIMITS.maxExperimentJsonBytes
      : SDK_BYTE_LIMITS.maxWorkspaceBundleBytes;

  const rawText = await readInputWithByteLimit({
    source,
    maxBytes: streamLimit,
    label: kind === "bundle" ? "Workspace bundle" : "Validation input",
    ...(io.stdinStream !== undefined ? { stdinStream: io.stdinStream } : {})
  });

  let resolvedKind: "experiment" | "bundle";
  if (kind === "bundle") {
    resolvedKind = "bundle";
  } else if (kind === "experiment") {
    resolvedKind = "experiment";
  } else {
    let isBundleObject = false;
    try {
      const quickObj = safeParseCliJson(rawText, "validation input", streamLimit);
      if (
        quickObj &&
        typeof quickObj === "object" &&
        !Array.isArray(quickObj) &&
        Object.hasOwn(quickObj, "bundleVersion")
      ) {
        isBundleObject = true;
      }
    } catch {
      isBundleObject = false;
    }
    resolvedKind = isBundleObject ? "bundle" : "experiment";
  }

  let report: SdkExperimentValidationReport | SdkWorkspaceBundleValidationReport;
  let jsonOutputPayload: unknown;
  let passed: boolean;
  if (resolvedKind === "bundle") {
    const bundleReport = parseWorkspaceBundleJson(rawText);
    report = bundleReport;
    const hasWarnings = bundleReport.issues.some((i) => i.severity === "warning");
    passed = bundleReport.valid && (!strict || !hasWarnings);
    jsonOutputPayload = {
      valid: bundleReport.valid,
      kind: "bundle",
      ...(bundleReport.bundle
        ? {
            bundleVersion: bundleReport.bundle.bundleVersion,
            schemaVersion: bundleReport.bundle.baseExperiment.schemaVersion,
            experimentId: bundleReport.bundle.baseExperiment.metadata.id,
            branchCount: bundleReport.bundle.branches.length,
            checkpointCount: bundleReport.bundle.checkpoints.length,
            traceSegmentCount: bundleReport.bundle.traceSegments.length
          }
        : {}),
      issues: bundleReport.issues
    };
  } else {
    const expReport = parseExperimentJson(rawText, SDK_BYTE_LIMITS.maxExperimentJsonBytes);
    report = expReport;
    const hasWarnings =
      expReport.issues.some((i) => i.severity === "warning") || Boolean(expReport.requiresUpgradeWarning);
    passed = expReport.valid && expReport.compatible && (!strict || !hasWarnings);
    jsonOutputPayload = expReport;
  }

  writePrimaryOutput({
    formattedText:
      format === "json" ? formatJson(jsonOutputPayload) : formatValidationText(resolvedKind, report),
    outPath,
    format,
    quiet,
    io
  });

  if (!passed && !quiet) {
    for (const issue of report.issues) {
      if (issue.severity === "error" || strict) {
        io.writeStderr(`[${issue.code}] (${issue.severity}) ${issue.message}\n`);
      }
    }
    if ("compatible" in report && !report.compatible) {
      io.writeStderr(
        `[INCOMPATIBLE_SCHEMA] Declared range "${report.compatibility.declaredRange}" is incompatible with engine ${report.engineVersion}\n`
      );
    }
  }

  return passed ? EXIT_CODES.SUCCESS : EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY;
}
