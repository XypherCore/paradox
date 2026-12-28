import type {
  AssertionReport,
  BatchReportV1,
  IndependentExperimentComparisonReport,
  SdkBranchComparisonReport,
  SdkExperimentValidationReport,
  SdkRunResultV1,
  SdkWorkspaceBundleValidationReport
} from "@paradox/sdk";
import type { SdkReferenceLabDescriptor } from "@paradox/sdk/labs";
import type { CliStructuredErrorPayload } from "./exit-codes-core.js";
import {
  CLI_VERSION_META,
  ENGINE_VERSION_META,
  SDK_VERSION_META,
  SUPPORTED_EXPERIMENT_SCHEMA_VERSIONS_META
} from "./version-meta.js";

export const CLI_VERSION = CLI_VERSION_META;
const SDK_VERSION = SDK_VERSION_META;
const ENGINE_VERSION = ENGINE_VERSION_META;
const SUPPORTED_EXPERIMENT_SCHEMA_VERSIONS = SUPPORTED_EXPERIMENT_SCHEMA_VERSIONS_META;

export interface CliIoStreams {
  writeStdout(text: string): void;
  writeStderr(text: string): void;
  readonly stdinStream?: AsyncIterable<Buffer | string> & { destroy?: () => void };
}

export function createDefaultCliIo(): CliIoStreams {
  return {
    writeStdout(text) {
      process.stdout.write(text);
    },
    writeStderr(text) {
      process.stderr.write(text);
    },
    stdinStream: process.stdin
  };
}

export function formatJson(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

export function formatDiagnosticLine(payload: CliStructuredErrorPayload): string {
  const parts = [`[${payload.code}]`, `(${payload.category}, exit ${String(payload.exitCode)})`, payload.message];
  if (payload.causeCode) {
    parts.push(`cause=${payload.causeCode}`);
  }
  if (payload.path) {
    parts.push(`path=${payload.path}`);
  }
  return `${parts.join(" ")}\n`;
}

export function formatVersionText(): string {
  return `paradox-cli v${CLI_VERSION} (sdk ${SDK_VERSION}, engine ${ENGINE_VERSION}, schemas ${SUPPORTED_EXPERIMENT_SCHEMA_VERSIONS.join(", ")})\n`;
}

export function getVersionJsonPayload() {
  return {
    name: "@paradox/cli",
    version: CLI_VERSION,
    sdkVersion: SDK_VERSION,
    engineVersion: ENGINE_VERSION,
    supportedSchemas: [...SUPPORTED_EXPERIMENT_SCHEMA_VERSIONS]
  };
}

export function formatGlobalHelpText(): string {
  return [
    `PARADOX CLI v${CLI_VERSION} (SDK ${SDK_VERSION} / Engine ${ENGINE_VERSION})`,
    "Deterministic distributed-systems experimentation CLI — XypherCore (Apache-2.0)",
    "",
    "Usage:",
    "  paradox --version | -V [--json]",
    "  paradox --help | -h [command]",
    "  paradox labs list [--difficulty <level>] [--schema <ver>] [--json] [--out <file>] [--quiet]",
    "  paradox labs run <id-or-slug> [run options]",
    "  paradox validate <file|-> [--kind auto|experiment|bundle] [--strict] [--json] [--out <file>] [--quiet]",
    "  paradox run <file|-> [run options]",
    "  paradox replay <file|-> [--bundle <bundle.json>] [--branch <id>] [--checkpoint <id>] [--verify-hash <sha256>] [run options]",
    "  paradox compare <expA.json|-> <expB.json|-> [options]",
    "  paradox compare <bundle.json|-> --branch-a <id> --branch-b <id> [options]",
    "  paradox compare <bundle.json|-> --fork-from <ckptId> [--mutations <file.json>] [--name <branch>] [options]",
    "  paradox batch <spec.json|-> [batch options]",
    "",
    "Exit Codes (precedence: 5 > 1 > 4 > 3 > 2 > 0):",
    "  0  Successful deterministic execution (simulated infra faults still exit 0)",
    "  1  Runtime, internal engine (FAILED_INTERNAL), or filesystem I/O failure",
    "  2  Verification mismatch (--verify-hash) or assertion failure",
    "  3  Deterministic resource-limit termination (ABORTED_LIMIT_EXCEEDED)",
    "  4  Cancellation or nondeterministic timeout (SIGINT/SIGTERM, --wall-timeout-ms)",
    "  5  Invalid CLI syntax/arguments, malformed/oversized input, or schema/snapshot incompatibility",
    "",
    "Run `paradox <command> --help` for detailed flags on any command."
  ].join("\n") + "\n";
}

export function formatCommandHelpText(command: string): string | null {
  switch (command) {
    case "labs":
      return [
        "Usage:",
        "  paradox labs list [--difficulty Baseline|Intermediate|\"Failure Analysis\"] [--schema 1.0.0|1.1.0|1.2.0|1.3.0] [--format text|json] [--json] [--out <file>] [--quiet]",
        "  paradox labs run <id-or-slug> [--seed <seed>] [--max-time-ms <ms>] [--max-events <n>] [--wall-timeout-ms <ms>] [--trace-policy RING_BUFFER|HALT_ON_LIMIT] [--verify-hash <sha256>] [--assert <file>] [--fail-on-not-applicable true|false] [--out <file>] [--bundle-out <file>] [--artifact-out <file>] [--trace-out <file>] [--slice-events <n>] [--slice-wall-ms <ms>] [--format text|json] [--json] [--quiet]"
      ].join("\n") + "\n";
    case "validate":
      return [
        "Usage:",
        "  paradox validate <file|-> [--kind auto|experiment|bundle] [--strict] [--format text|json] [--json] [--out <file>] [--quiet]",
        "",
        "Notes:",
        "  Enforces streaming byte ceilings (2 MiB experiment JSON, 16 MiB WorkspaceBundleV2)."
      ].join("\n") + "\n";
    case "run":
      return [
        "Usage:",
        "  paradox run <file|-> [--seed <seed>] [--max-time-ms <ms>] [--max-events <n>] [--wall-timeout-ms <ms>] [--trace-policy RING_BUFFER|HALT_ON_LIMIT] [--verify-hash <sha256>] [--assert <file>] [--fail-on-not-applicable true|false] [--out <file>] [--bundle-out <file>] [--artifact-out <file>] [--trace-out <file>] [--slice-events <n>] [--slice-wall-ms <ms>] [--format text|json] [--json] [--quiet]"
      ].join("\n") + "\n";
    case "replay":
      return [
        "Usage:",
        "  paradox replay <file|-> [--kind auto|artifact|bundle|experiment] [--bundle <companion-bundle.json>] [--branch <id>] [--checkpoint <id>] [--verify-hash <sha256>] [--assert <file>] [--fail-on-not-applicable true|false] [--wall-timeout-ms <ms>] [--trace-policy RING_BUFFER|HALT_ON_LIMIT] [--out <file>] [--bundle-out <file>] [--artifact-out <file>] [--trace-out <file>] [--slice-events <n>] [--slice-wall-ms <ms>] [--format text|json] [--json] [--quiet]",
        "",
        "Notes:",
        "  - Reproducibility artifacts with forkAfterSeq > 0 require --bundle <companion-bundle.json>.",
        "  - WorkspaceBundleV2 inputs restore --branch (default trunk) or --checkpoint before replaying."
      ].join("\n") + "\n";
    case "compare":
      return [
        "Usage:",
        "  paradox compare <expA.json|-> <expB.json|-> [--seed <seed> | --seed-a <seed> --seed-b <seed>] [--max-time-ms <ms>] [--max-events <n>] [--wall-timeout-ms <ms>] [--trace-policy RING_BUFFER|HALT_ON_LIMIT] [--assert <file>] [--fail-on-not-applicable true|false] [--slice-events <n>] [--slice-wall-ms <ms>] [--out <file>] [--format text|json] [--json] [--quiet]",
        "  paradox compare <bundle.json|-> --branch-a <id> --branch-b <id> [--window FULL_RUN|SHARED_HORIZON] [--wall-timeout-ms <ms>] [--assert <file>] [--fail-on-not-applicable true|false] [--slice-wall-ms <ms>] [--out <file>] [--format text|json] [--json] [--quiet]",
        "  paradox compare <bundle.json|-> --fork-from <checkpointId> [--mutations <mutations.json>] [--name <branchName>] [--branch-a <id>] [--window FULL_RUN|SHARED_HORIZON] [--wall-timeout-ms <ms>] [--assert <file>] [--fail-on-not-applicable true|false] [--slice-events <n>] [--slice-wall-ms <ms>] [--bundle-out <file>] [--out <file>] [--format text|json] [--json] [--quiet]"
      ].join("\n") + "\n";
    case "batch":
      return [
        "Usage:",
        "  paradox batch <spec.json|-> [--max-runs <n>] [--assert <file>] [--fail-on-not-applicable true|false] [--fail-fast] [--wall-timeout-ms <ms>] [--trace-policy RING_BUFFER|HALT_ON_LIMIT] [--slice-events <n>] [--slice-wall-ms <ms>] [--out <file>] [--format text|json] [--json] [--verbose] [--quiet]",
        "",
        "Notes:",
        "  - Executes bounded sequential sweeps (<= 128 runs, <= 4 axes, <= 10M total events).",
        "  - Enforces 1 MiB batch sweep spec limit and progressive 8 MiB / 16 MiB report serialization caps."
      ].join("\n") + "\n";
    default:
      return null;
  }
}

export function formatLabsListText(labs: readonly SdkReferenceLabDescriptor[]): string {
  if (labs.length === 0) {
    return "No matching reference laboratories.\n";
  }
  const lines = labs.map(
    (lab) => `${lab.id.padEnd(36)} [${lab.schemaVersion}] (${lab.difficulty}) — ${lab.title}`
  );
  return `${lines.join("\n")}\n`;
}

export function formatValidationText(
  kind: "experiment" | "bundle",
  report: SdkExperimentValidationReport | SdkWorkspaceBundleValidationReport
): string {
  const lines = [
    `Validation (${kind}): ${report.valid ? "VALID" : "INVALID"}`
  ];
  if ("compatible" in report) {
    lines.push(
      `Engine: ${report.engineVersion} | Schema: ${report.schemaVersion ?? "unknown"} | Compatible: ${String(report.compatible)}`
    );
    if (report.requiresUpgradeWarning) {
      lines.push(`Advisory: ${report.requiresUpgradeWarning}`);
    }
  }
  for (const issue of report.issues) {
    const loc = issue.fieldPath ? ` (${issue.fieldPath})` : "";
    lines.push(`  [${issue.severity.toUpperCase()}] ${issue.code}${loc}: ${issue.message}`);
  }
  return `${lines.join("\n")}\n`;
}

export function formatRunResultText(result: SdkRunResultV1): string {
  const availPct =
    result.metrics.generatedRequests > 0
      ? `${((result.metrics.completedRequests / result.metrics.generatedRequests) * 100).toFixed(2)}%`
      : "N/A";
  const lines = [
    `Experiment: ${result.experimentName} (${result.experimentId}, schema ${result.experimentSchemaVersion})`,
    `Status: ${result.termination.status} | Complete: ${String(result.complete)} | Deterministic: ${String(result.termination.deterministic)}`,
    `Virtual Time: ${(result.termination.virtualTimeUs / 1000).toFixed(3)} ms | Events: ${String(result.termination.eventsProcessed)} | Pending: ${String(result.termination.pendingEventsCount)}`,
    `Requests: generated=${String(result.metrics.generatedRequests)} completed=${String(result.metrics.completedRequests)} failed=${String(result.metrics.failedRequests)} avail=${availPct} throughput=${result.metrics.cumulativeThroughputRps.toFixed(2)} rps`,
    `Canonical Hash: ${result.canonicalStateHash}`,
    `Trace Digest: ${result.traceDigest.digest} (events=${String(result.traceDigest.traceEventCount)}, truncated=${String(result.traceDigest.traceTruncated)})`
  ];
  if (result.consensusReports.length > 0) {
    for (const cr of result.consensusReports) {
      const leaders = cr.observedLeaders
        .filter((l) => !l.staleRelativeToMaxTerm)
        .map((l) => l.nodeId)
        .join(",");
      lines.push(
        `Consensus [${cr.clusterId}]: nodes=${String(cr.memberIds.length)} leaders=${leaders.length > 0 ? leaders : "none"} violations=${String(cr.invariantReport.violationCount)} incompleteEvidence=${String(cr.invariantReport.incompleteEvidence)}`
      );
    }
  }
  return `${lines.join("\n")}\n`;
}

export function formatIndependentCompareText(report: IndependentExperimentComparisonReport): string {
  const lines = [
    `Comparison: ${report.comparisonKind} (lca=null)`,
    `Baseline (${report.baselineResult.experimentId}): status=${report.baselineResult.termination.status} hash=${report.baselineResult.canonicalStateHash}`,
    `Candidate (${report.candidateResult.experimentId}): status=${report.candidateResult.termination.status} hash=${report.candidateResult.canonicalStateHash}`,
    `Deltas: completed=${String(report.deltas.completedRequestsDelta)} failed=${String(report.deltas.failedRequestsDelta)} throughput=${report.deltas.throughputRpsDelta.toFixed(2)} rps`
  ];
  if (report.durationMismatchWarning) {
    lines.push(`Warning: ${report.durationMismatchWarning}`);
  }
  return `${lines.join("\n")}\n`;
}

export function formatBranchCompareText(report: SdkBranchComparisonReport): string {
  const lines = [
    `Comparison: COUNTERFACTUAL_BRANCH (window=${report.windowMode}, lca=${report.lcaCheckpointId ?? "none"})`,
    `Branch A (${report.branchA.branchId}): status=${report.branchA.status} hash=${report.branchA.canonicalStateHash}`,
    `Branch B (${report.branchB.branchId}): status=${report.branchB.status} hash=${report.branchB.canonicalStateHash}`,
    `Deltas: completed=${String(report.deltas.completedRequestsDelta)} failed=${String(report.deltas.failedRequestsDelta)} postForkThroughput=${report.deltas.postForkThroughputRpsDelta.toFixed(2)} rps`
  ];
  for (const warn of report.warnings) {
    lines.push(`Warning [${warn.code}]: ${warn.message}`);
  }
  return `${lines.join("\n")}\n`;
}

export function formatAssertionSummaryText(report: AssertionReport): string {
  const passedCount = report.evaluations.filter((e) => e.passed).length;
  const lines = [
    `Assertions: ${String(passedCount)}/${String(report.total)} passed | rollup=${report.rollupOutcome} | allPassed=${String(report.allPassed)}`
  ];
  for (const ev of report.evaluations) {
    const marker = ev.passed ? "PASS" : ev.outcome;
    lines.push(`  [${marker}] ${ev.id} (${ev.reasonCode}): ${ev.message}`);
  }
  return `${lines.join("\n")}\n`;
}

export function formatBatchReportText(report: BatchReportV1): string {
  const lines = [
    `Batch: ${report.batchName} (schema ${report.batchSchemaVersion}, report ${report.reportFormatVersion})`,
    `Status: ${report.status} | Deterministic: ${String(report.deterministic)} | Concurrency: ${String(report.concurrency)}`,
    `Runs: executed=${String(report.executedRunCount)}/${String(report.scheduledRunCount)} completed=${String(report.completedRunCount)} skipped=${String(report.skippedRunCount)} events=${String(report.totalEventsExecuted)}`,
    `Digest: ${report.batchDigest} (spec=${report.specDigest})`,
    `Assertions: perRunPassed=${String(report.perRunAssertionsPassedCount)} perRunFailed=${String(report.perRunAssertionsFailedCount)} overallPassed=${String(report.overallAssertionsPassed)}`
  ];
  if (report.batchBudgetExhausted || report.reportByteLimitReached) {
    lines.push(
      `Limits: budgetExhausted=${String(report.batchBudgetExhausted)} reportByteLimitReached=${String(report.reportByteLimitReached)} retainedBytes=${String(report.retainedSerializedBytes)}`
    );
  }
  if (report.aggregateAssertions) {
    lines.push(
      `Aggregate Assertions (${report.aggregateAssertions.rollupOutcome}): ${String(report.aggregateAssertions.passedCount)}/${String(report.aggregateAssertions.total)} passed`
    );
    for (const ev of report.aggregateAssertions.evaluations) {
      lines.push(`  [${ev.outcome}] ${ev.id} (${ev.scope}): ${ev.message}`);
    }
  }
  return `${lines.join("\n")}\n`;
}
