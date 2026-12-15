import { ParadoxSdkError } from "./errors.js";
import { resolveHostNowMs } from "./scheduler.js";
import { createSimulationSession } from "./session.js";
import type {
  CooperativeSignal,
  CooperativeYieldScheduler,
  IndependentExperimentComparisonReport,
  SdkExperimentDefinitionV1,
  SdkRunResultV1,
  SdkTraceOverflowPolicy
} from "./types.js";

export interface CompareIndependentExperimentsInput {
  readonly baseline: SdkExperimentDefinitionV1;
  readonly candidate: SdkExperimentDefinitionV1;
  readonly baselineSeedOverride?: string | number | undefined;
  readonly candidateSeedOverride?: string | number | undefined;
  readonly traceOverflowPolicy?: SdkTraceOverflowPolicy | undefined;
}

export interface CompareIndependentExperimentsAsyncInput extends CompareIndependentExperimentsInput {
  readonly signal?: CooperativeSignal | undefined;
  readonly maxWallClockMs?: number | undefined;
  readonly maxSliceWallMs?: number | undefined;
  readonly maxSliceEvents?: number | undefined;
  readonly scheduler?: CooperativeYieldScheduler | undefined;
  readonly nowMs?: (() => number) | undefined;
}

function diffNullable(a: number | null, b: number | null): number | null {
  return a !== null && b !== null ? b - a : null;
}

function buildIndependentReport(
  baselineResult: SdkRunResultV1,
  candidateResult: SdkRunResultV1
): IndependentExperimentComparisonReport {
  const durationUsA = baselineResult.termination.virtualTimeUs;
  const durationUsB = candidateResult.termination.virtualTimeUs;
  const durationsMatch = durationUsA === durationUsB;

  const genA = baselineResult.metrics.generatedRequests;
  const compA = baselineResult.metrics.completedRequests;
  const genB = candidateResult.metrics.generatedRequests;
  const compB = candidateResult.metrics.completedRequests;

  const availabilityRatioA = genA > 0 ? compA / genA : null;
  const availabilityRatioB = genB > 0 ? compB / genB : null;

  const warningParts: string[] = [];
  if (!durationsMatch) {
    warningParts.push(
      `Virtual observation durations differ (baseline=${String(durationUsA)}us, candidate=${String(durationUsB)}us).`
    );
  }
  if (genA !== genB) {
    warningParts.push(
      `Generated workload counts differ (baseline=${String(genA)}, candidate=${String(genB)}).`
    );
  }
  if (!baselineResult.complete || !candidateResult.complete) {
    warningParts.push(
      `Non-completed execution present (baseline=${baselineResult.termination.status}, candidate=${candidateResult.termination.status}).`
    );
  }

  return {
    comparisonKind: "INDEPENDENT_EXPERIMENTS",
    lcaCheckpointId: null,
    baselineResult,
    candidateResult,
    durationUsA,
    durationUsB,
    durationsMatch,
    generatedRequestsA: genA,
    completedRequestsA: compA,
    generatedRequestsB: genB,
    completedRequestsB: compB,
    durationMismatchWarning: warningParts.length > 0 ? warningParts.join(" ") : null,
    deltas: {
      generatedRequestsDelta: genB - genA,
      completedRequestsDelta: compB - compA,
      failedRequestsDelta: candidateResult.metrics.failedRequests - baselineResult.metrics.failedRequests,
      pendingRequestsDelta: candidateResult.metrics.pendingRequests - baselineResult.metrics.pendingRequests,
      availabilityRatioA,
      availabilityRatioB,
      availabilityRatioDelta: diffNullable(availabilityRatioA, availabilityRatioB),
      throughputRpsDelta:
        candidateResult.metrics.cumulativeThroughputRps - baselineResult.metrics.cumulativeThroughputRps,
      meanLatencyMsDelta: diffNullable(
        baselineResult.metrics.completedLatency.meanMs,
        candidateResult.metrics.completedLatency.meanMs
      ),
      p50LatencyMsDelta: diffNullable(
        baselineResult.metrics.completedLatency.p50Ms,
        candidateResult.metrics.completedLatency.p50Ms
      ),
      p95LatencyMsDelta: diffNullable(
        baselineResult.metrics.completedLatency.p95Ms,
        candidateResult.metrics.completedLatency.p95Ms
      ),
      p99LatencyMsDelta: diffNullable(
        baselineResult.metrics.completedLatency.p99Ms,
        candidateResult.metrics.completedLatency.p99Ms
      )
    }
  };
}

/**
 * Compares two independent experiment definitions without fabricating shared LCA ancestry or fork cursors.
 */
export function compareIndependentExperiments(
  input: CompareIndependentExperimentsInput
): IndependentExperimentComparisonReport {
  if (!input || typeof input !== "object") {
    throw new ParadoxSdkError("INVALID_ARGUMENT", "compareIndependentExperiments input must be an object");
  }
  const baseSession = createSimulationSession(input.baseline, {
    traceOverflowPolicy: input.traceOverflowPolicy,
    seedOverride: input.baselineSeedOverride
  });
  let baselineResult: SdkRunResultV1;
  try {
    baselineResult = baseSession.runToCompletion();
  } finally {
    baseSession.dispose();
  }

  const candSession = createSimulationSession(input.candidate, {
    traceOverflowPolicy: input.traceOverflowPolicy,
    seedOverride: input.candidateSeedOverride
  });
  let candidateResult: SdkRunResultV1;
  try {
    candidateResult = candSession.runToCompletion();
  } finally {
    candSession.dispose();
  }

  return buildIndependentReport(baselineResult, candidateResult);
}

/**
 * Cooperatively compares two independent experiment definitions asynchronously with strict session disposal
 * and a shared cumulative wall-clock budget.
 */
export async function compareIndependentExperimentsAsync(
  input: CompareIndependentExperimentsAsyncInput
): Promise<IndependentExperimentComparisonReport> {
  if (!input || typeof input !== "object") {
    throw new ParadoxSdkError("INVALID_ARGUMENT", "compareIndependentExperimentsAsync input must be an object");
  }
  if (
    input.maxWallClockMs !== undefined &&
    (!Number.isFinite(input.maxWallClockMs) || input.maxWallClockMs <= 0)
  ) {
    throw new ParadoxSdkError("INVALID_ARGUMENT", "maxWallClockMs must be finite and > 0");
  }

  const hostNow = resolveHostNowMs(input.nowMs);
  const compareStartMs = hostNow();

  const baseSession = createSimulationSession(input.baseline, {
    traceOverflowPolicy: input.traceOverflowPolicy,
    seedOverride: input.baselineSeedOverride
  });
  let candSession: ReturnType<typeof createSimulationSession>;
  try {
    candSession = createSimulationSession(input.candidate, {
      traceOverflowPolicy: input.traceOverflowPolicy,
      seedOverride: input.candidateSeedOverride
    });
  } catch (err) {
    baseSession.dispose();
    throw err;
  }

  let baselineResult: SdkRunResultV1;
  try {
    baselineResult = await baseSession.runToCompletionAsync({
      ...(input.signal !== undefined ? { signal: input.signal } : {}),
      ...(input.maxWallClockMs !== undefined ? { maxWallClockMs: input.maxWallClockMs } : {}),
      ...(input.maxSliceWallMs !== undefined ? { maxSliceWallMs: input.maxSliceWallMs } : {}),
      ...(input.maxSliceEvents !== undefined ? { maxSliceEvents: input.maxSliceEvents } : {}),
      ...(input.scheduler !== undefined ? { scheduler: input.scheduler } : {}),
      ...(input.nowMs !== undefined ? { nowMs: input.nowMs } : {})
    });
  } catch (err) {
    candSession.dispose();
    throw err;
  } finally {
    baseSession.dispose();
  }

  let candidateResult: SdkRunResultV1;
  try {
    if (input.signal?.aborted) {
      candidateResult = await candSession.runToCompletionAsync({
        signal: input.signal,
        ...(input.scheduler !== undefined ? { scheduler: input.scheduler } : {}),
        ...(input.nowMs !== undefined ? { nowMs: input.nowMs } : {})
      });
      return buildIndependentReport(baselineResult, candidateResult);
    }

    const remainingWallMs =
      input.maxWallClockMs !== undefined
        ? input.maxWallClockMs - Math.max(0, hostNow() - compareStartMs)
        : undefined;

    if (
      baselineResult.termination.status === "ABORTED_SAFETY_TIMEOUT" ||
      (remainingWallMs !== undefined && remainingWallMs <= 0)
    ) {
      let firstCall = true;
      candidateResult = await candSession.runToCompletionAsync({
        maxWallClockMs: Number.MIN_VALUE,
        nowMs: () => {
          if (firstCall) {
            firstCall = false;
            return 0;
          }
          return 1;
        },
        ...(input.maxSliceWallMs !== undefined ? { maxSliceWallMs: input.maxSliceWallMs } : {}),
        ...(input.maxSliceEvents !== undefined ? { maxSliceEvents: input.maxSliceEvents } : {}),
        ...(input.scheduler !== undefined ? { scheduler: input.scheduler } : {})
      });
      return buildIndependentReport(baselineResult, candidateResult);
    }

    candidateResult = await candSession.runToCompletionAsync({
      ...(input.signal !== undefined ? { signal: input.signal } : {}),
      ...(remainingWallMs !== undefined ? { maxWallClockMs: remainingWallMs } : {}),
      ...(input.maxSliceWallMs !== undefined ? { maxSliceWallMs: input.maxSliceWallMs } : {}),
      ...(input.maxSliceEvents !== undefined ? { maxSliceEvents: input.maxSliceEvents } : {}),
      ...(input.scheduler !== undefined ? { scheduler: input.scheduler } : {}),
      ...(input.nowMs !== undefined ? { nowMs: input.nowMs } : {})
    });
  } finally {
    candSession.dispose();
  }

  return buildIndependentReport(baselineResult, candidateResult);
}
