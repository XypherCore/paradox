import {
  MIN_VIRTUAL_TIME_US,
  ParadoxError,
  deepCloneJson,
  usToMs,
  type RunStatus,
  type SimTimeUs
} from "@paradox/core";
import type { ComponentMetricSummary, MetricsSnapshot, TimeSeriesPoint } from "@paradox/metrics";
import {
  hydrateExperiment,
  type ExperimentDefinitionV1,
  type HydrateOptions,
  type HydratedSimulation
} from "@paradox/schema";
import { computeTraceEventsDigest, type TraceEvent } from "@paradox/trace";
import type { BranchManager } from "./branch-manager.js";
import type { CheckpointManager } from "./checkpoint-manager.js";
import type { TraceLineageStore } from "./trace-lineage.js";
import type {
  BranchMutationRecord,
  CheckpointRecord,
  ExperimentBranch,
  ForkBoundaryMarker
} from "./types.js";

export type ComparisonObservationWindow = "FULL_RUN" | "SHARED_HORIZON";

export interface ComparisonMetricSummary extends MetricsSnapshot {
  readonly windowStartUs: SimTimeUs;
  readonly windowEndUs: SimTimeUs;
  readonly windowDurationMs: number;
  readonly postForkCompleted: number;
  readonly postForkThroughputRps: number;
  readonly resolvedFailureRate: number;
  readonly generatedFailureRate: number;
}

export interface BranchComparisonEntry {
  readonly branchId: string;
  readonly name: string;
  readonly status: RunStatus;
  readonly endTimeUs: SimTimeUs;
  readonly eventsProcessed: number;
  readonly postForkEvents: number;
  readonly canonicalStateHash: string;
  readonly traceDigest: string;
  readonly traceTruncated: boolean;
  readonly truncatedCount: number;
  readonly metrics: ComparisonMetricSummary;
  readonly appliedMutations: readonly BranchMutationRecord[];
}

export interface ComponentComparisonDelta {
  readonly componentId: string;
  readonly presentInA: boolean;
  readonly presentInB: boolean;
  readonly availabilityA: ComponentMetricSummary["availability"] | null;
  readonly availabilityB: ComponentMetricSummary["availability"] | null;
  readonly availabilityPctA: number | null;
  readonly availabilityPctB: number | null;
  readonly availabilityPctDelta: number | null;
  readonly downtimeMsA: number;
  readonly downtimeMsB: number;
  readonly downtimeMsDelta: number;
  readonly utilizationA: number | null;
  readonly utilizationB: number | null;
  readonly utilizationDelta: number | null;
  readonly queueDepthA: number | null;
  readonly queueDepthB: number | null;
  readonly queueDepthDelta: number | null;
}

export interface FailureReasonDelta {
  readonly reason: string;
  readonly countA: number;
  readonly countB: number;
  readonly delta: number;
}

export interface ComparisonTimeSeriesPoint {
  readonly timeMs: number;
  readonly completedRpsA: number | null;
  readonly completedRpsB: number | null;
  readonly failedRpsA: number | null;
  readonly failedRpsB: number | null;
  readonly p95MsA: number | null;
  readonly p95MsB: number | null;
  readonly totalQueueDepthA: number | null;
  readonly totalQueueDepthB: number | null;
  readonly avgUtilizationA: number | null;
  readonly avgUtilizationB: number | null;
  readonly completedA: number | null;
  readonly completedB: number | null;
  readonly failedA: number | null;
  readonly failedB: number | null;
}

export interface DivergenceEventTuple {
  readonly traceSeq: number;
  readonly relativeSeq: number;
  readonly virtualTimeUs: SimTimeUs;
  readonly relativeTimeMs: number;
  readonly type: string;
  readonly componentId: string;
  readonly requestId: string | null;
  readonly failureReason: string | null;
}

export interface TraceDivergenceSummary {
  readonly relativeSeq: number;
  readonly virtualTimeUs: SimTimeUs;
  readonly relativeTimeMs: number;
  readonly reason: string;
  readonly eventA: DivergenceEventTuple | null;
  readonly eventB: DivergenceEventTuple | null;
}

export interface BranchComparisonWarning {
  readonly code:
    | "WINDOW_MISMATCH_WARNING"
    | "ABORTED_RUN_WARNING"
    | "LATENCY_SAMPLE_TRUNCATED"
    | "TRACE_TRUNCATED"
    | "NON_PRODUCTION_ESTIMATE"
    | "PRNG_PATH_DIVERGENCE";
  readonly severity: "info" | "warning";
  readonly message: string;
}

export interface BranchComparisonReport {
  readonly experimentId: string;
  readonly windowMode: ComparisonObservationWindow;
  readonly lcaCheckpointId: string | null;
  readonly windowBounds: {
    readonly forkTimeUs: SimTimeUs;
    readonly forkTraceSeq: number;
    readonly endTimeAUs: SimTimeUs;
    readonly endTimeBUs: SimTimeUs;
    readonly commonHorizonUs: SimTimeUs;
    readonly durationsMatch: boolean;
  };
  readonly branchA: BranchComparisonEntry;
  readonly branchB: BranchComparisonEntry;
  readonly deltas: {
    readonly generatedRequestsDelta: number;
    readonly completedRequestsDelta: number;
    readonly failedRequestsDelta: number;
    readonly pendingRequestsDelta: number;
    readonly resolvedFailureRateDelta: number;
    readonly generatedFailureRateDelta: number;
    readonly postForkThroughputRpsDelta: number;
    readonly meanLatencyMsDelta: number | null;
    readonly p50LatencyMsDelta: number | null;
    readonly p95LatencyMsDelta: number | null;
    readonly p99LatencyMsDelta: number | null;
    readonly componentDeltas: readonly ComponentComparisonDelta[];
    readonly failureReasons: readonly FailureReasonDelta[];
  };
  readonly timeSeriesOverlay: readonly ComparisonTimeSeriesPoint[];
  readonly firstDivergence: TraceDivergenceSummary | null;
  readonly firstOperationalDivergence: TraceDivergenceSummary | null;
  readonly tracesIdenticalPostFork: boolean;
  readonly warnings: readonly BranchComparisonWarning[];
}

export interface CompareBranchesInput {
  readonly baseExperiment: ExperimentDefinitionV1;
  readonly branchIdA: string;
  readonly branchIdB: string;
  readonly branchManager: BranchManager;
  readonly checkpointManager: CheckpointManager;
  readonly traceLineage: TraceLineageStore;
  readonly windowMode?: ComparisonObservationWindow;
  readonly hydratedBranches?: ReadonlyMap<string, HydratedSimulation>;
  readonly hydrateOptions?: HydrateOptions;
}

export interface ComparisonSliceResult {
  readonly done: boolean;
  readonly progressFraction: number;
  readonly report?: BranchComparisonReport;
}

export interface BranchComparisonSession {
  stepSlice(maxWallClockMs?: number, nowMs?: () => number): ComparisonSliceResult;
}

interface ResolvedBranchTerminal {
  readonly branch: ExperimentBranch;
  readonly status: RunStatus;
  readonly endTimeUs: SimTimeUs;
  readonly eventsProcessed: number;
  readonly canonicalStateHash: string;
  readonly metrics: MetricsSnapshot;
  readonly liveSim?: HydratedSimulation;
}

function isBranchAborted(status: RunStatus): boolean {
  return (
    status === "ABORTED_LIMIT_EXCEEDED" ||
    status === "ABORTED_SAFETY_TIMEOUT" ||
    status === "ABORTED_USER_CANCEL"
  );
}

function collectBranchAncestryIds(
  branch: ExperimentBranch,
  branchManager: BranchManager
): readonly ExperimentBranch[] {
  const chain: ExperimentBranch[] = [];
  let cursor: ExperimentBranch | undefined = branch;
  const visited = new Set<string>();
  while (cursor && !visited.has(cursor.branchId)) {
    visited.add(cursor.branchId);
    chain.unshift(cursor);
    cursor = cursor.parentBranchId ? branchManager.getBranch(cursor.parentBranchId) : undefined;
  }
  return chain;
}

function findLcaCheckpoint(
  branchA: ExperimentBranch,
  branchB: ExperimentBranch,
  branchManager: BranchManager,
  checkpointManager: CheckpointManager
): CheckpointRecord | null {
  const chainA = collectBranchAncestryIds(branchA, branchManager);
  const chainB = collectBranchAncestryIds(branchB, branchManager);

  // Build ordered ancestor checkpoint IDs for branchA (branchA checkpoints + ancestors up to each fork).
  const candidateCkptsA = new Map<string, CheckpointRecord>();
  for (let i = 0; i < chainA.length; i++) {
    const b = chainA[i]!;
    const child = chainA[i + 1];
    const maxSeq = child ? child.forkAfterSeq : Number.MAX_SAFE_INTEGER;
    const maxTime = child ? child.forkVirtualTimeUs : Number.MAX_SAFE_INTEGER;
    for (const c of checkpointManager.listCheckpoints(b.experimentId, b.branchId)) {
      if (c.virtualTimeUs <= maxTime && c.lastProcessedSeq <= maxSeq) {
        candidateCkptsA.set(c.checkpointId, c);
      }
    }
    if (b.forkCheckpointId) {
      const fk = checkpointManager.getCheckpoint(b.forkCheckpointId);
      if (fk) candidateCkptsA.set(fk.checkpointId, fk);
    }
  }

  let best: CheckpointRecord | null = null;
  for (let i = 0; i < chainB.length; i++) {
    const b = chainB[i]!;
    const child = chainB[i + 1];
    const maxSeq = child ? child.forkAfterSeq : Number.MAX_SAFE_INTEGER;
    const maxTime = child ? child.forkVirtualTimeUs : Number.MAX_SAFE_INTEGER;
    const candidates = [
      ...checkpointManager.listCheckpoints(b.experimentId, b.branchId).filter(
        (c) => c.virtualTimeUs <= maxTime && c.lastProcessedSeq <= maxSeq
      )
    ];
    if (b.forkCheckpointId) {
      const fk = checkpointManager.getCheckpoint(b.forkCheckpointId);
      if (fk) candidates.push(fk);
    }
    for (const c of candidates) {
      if (candidateCkptsA.has(c.checkpointId)) {
        if (
          !best ||
          c.virtualTimeUs > best.virtualTimeUs ||
          (c.virtualTimeUs === best.virtualTimeUs && c.lastProcessedSeq > best.lastProcessedSeq)
        ) {
          best = c;
        }
      }
    }
  }

  return best;
}

function findBestCheckpointForHorizon(
  branch: ExperimentBranch,
  horizonUs: SimTimeUs,
  branchManager: BranchManager,
  checkpointManager: CheckpointManager
): CheckpointRecord | null {
  const chain = collectBranchAncestryIds(branch, branchManager);
  let best: CheckpointRecord | null = null;

  for (let i = 0; i < chain.length; i++) {
    const b = chain[i]!;
    const child = chain[i + 1];
    const maxSeq = child ? child.forkAfterSeq : Number.MAX_SAFE_INTEGER;
    const maxTime = Math.min(horizonUs, child ? child.forkVirtualTimeUs : horizonUs);

    for (const ckpt of checkpointManager.listCheckpoints(b.experimentId, b.branchId)) {
      if (
        ckpt.snapshot.kernelSnapshot.runStatus !== "ABORTED_SAFETY_TIMEOUT" &&
        ckpt.snapshot.kernelSnapshot.runStatus !== "ABORTED_USER_CANCEL" &&
        ckpt.virtualTimeUs <= maxTime &&
        ckpt.lastProcessedSeq <= maxSeq
      ) {
        if (
          !best ||
          ckpt.virtualTimeUs > best.virtualTimeUs ||
          (ckpt.virtualTimeUs === best.virtualTimeUs && ckpt.lastProcessedSeq > best.lastProcessedSeq)
        ) {
          best = ckpt;
        }
      }
    }
    if (b.forkCheckpointId) {
      const fk = checkpointManager.getCheckpoint(b.forkCheckpointId);
      if (
        fk &&
        fk.virtualTimeUs <= horizonUs &&
        fk.snapshot.kernelSnapshot.runStatus !== "ABORTED_SAFETY_TIMEOUT" &&
        fk.snapshot.kernelSnapshot.runStatus !== "ABORTED_USER_CANCEL"
      ) {
        if (
          !best ||
          fk.virtualTimeUs > best.virtualTimeUs ||
          (fk.virtualTimeUs === best.virtualTimeUs && fk.lastProcessedSeq > best.lastProcessedSeq)
        ) {
          best = fk;
        }
      }
    }
  }

  return best;
}

function resolveBranchTerminal(
  branch: ExperimentBranch,
  hydratedBranches: ReadonlyMap<string, HydratedSimulation> | undefined,
  checkpointManager: CheckpointManager
): ResolvedBranchTerminal {
  const live = hydratedBranches?.get(branch.branchId);
  if (live) {
    const endTimeUs = live.engine.getVirtualTimeUs();
    return {
      branch,
      status: live.engine.getRunStatus(),
      endTimeUs,
      eventsProcessed: live.engine.getEventsProcessed(),
      canonicalStateHash: live.engine.getCanonicalStateHash(),
      metrics: deepCloneJson(live.metrics.getSummary(endTimeUs)),
      liveSim: live
    };
  }

  if (branch.outcomeSummary) {
    return {
      branch,
      status: branch.outcomeSummary.status,
      endTimeUs: branch.outcomeSummary.endTimeUs,
      eventsProcessed: branch.outcomeSummary.eventsProcessed,
      canonicalStateHash: branch.outcomeSummary.canonicalStateHash,
      metrics: deepCloneJson(branch.outcomeSummary.metrics)
    };
  }

  if (branch.headCheckpointId) {
    const head = checkpointManager.getCheckpoint(branch.headCheckpointId);
    if (head && head.metricsSummary) {
      return {
        branch,
        status: head.snapshot.kernelSnapshot.runStatus,
        endTimeUs: head.virtualTimeUs,
        eventsProcessed: head.eventsProcessed,
        canonicalStateHash: head.canonicalStateHash,
        metrics: deepCloneJson(head.metricsSummary)
      };
    }
  }

  throw new ParadoxError(
    "INVALID_STATE",
    `Branch "${branch.branchId}" has no completed outcome, live simulation, or restorable checkpoint state`
  );
}

function collectStitchedEventsForBranch(input: {
  readonly branch: ExperimentBranch;
  readonly branchManager: BranchManager;
  readonly traceLineage: TraceLineageStore;
  readonly liveSim?: HydratedSimulation;
}): {
  readonly events: readonly TraceEvent[];
  readonly forkBoundaries: readonly ForkBoundaryMarker[];
  readonly traceTruncated: boolean;
  readonly truncatedCount: number;
  readonly traceDigest: string;
} {
  const markers = input.branchManager.getForkBoundariesForBranch(input.branch.branchId);
  const materialized = input.traceLineage.materializeBranchTrace({
    branch: input.branch,
    ancestryForkMarkers: markers
  });

  if (!input.liveSim) {
    return materialized;
  }

  const liveEvents = input.liveSim.trace.exportEvents();
  const seenSeq = new Set<number>(materialized.events.map((e) => e.traceSeq));
  const combined: TraceEvent[] = [...materialized.events];

  for (const ev of liveEvents) {
    if (seenSeq.has(ev.traceSeq)) {
      continue;
    }
    seenSeq.add(ev.traceSeq);
    combined.push(ev);
  }

  combined.sort((a, b) => a.traceSeq - b.traceSeq);
  const anchor = input.liveSim.trace.getAnchor();
  const traceTruncated = materialized.traceTruncated || anchor.traceTruncated;
  const truncatedCount = Math.max(materialized.truncatedCount, anchor.evictedCount);
  return {
    events: combined,
    forkBoundaries: markers,
    traceTruncated,
    truncatedCount,
    traceDigest: computeTraceEventsDigest(
      combined,
      input.liveSim.trace.overflowPolicy,
      traceTruncated,
      truncatedCount
    )
  };
}

function buildComparisonMetricSummary(input: {
  readonly snapshot: MetricsSnapshot;
  readonly windowStartUs: SimTimeUs;
  readonly windowEndUs: SimTimeUs;
  readonly baselineCompletedAtFork: number;
}): ComparisonMetricSummary {
  const { snapshot, windowStartUs, windowEndUs, baselineCompletedAtFork } = input;
  const durationUs = Math.max(0, windowEndUs - windowStartUs);
  const durationSec = durationUs / 1_000_000;
  const postForkCompleted = Math.max(0, snapshot.completedRequests - baselineCompletedAtFork);
  const postForkThroughputRps = durationSec > 0 ? postForkCompleted / durationSec : 0;
  const resolvedTotal = snapshot.completedRequests + snapshot.failedRequests;
  const resolvedFailureRate = resolvedTotal > 0 ? snapshot.failedRequests / resolvedTotal : 0;
  const generatedFailureRate =
    snapshot.generatedRequests > 0 ? snapshot.failedRequests / snapshot.generatedRequests : 0;

  return {
    ...deepCloneJson(snapshot),
    windowStartUs,
    windowEndUs,
    windowDurationMs: usToMs(durationUs as SimTimeUs),
    postForkCompleted,
    postForkThroughputRps,
    resolvedFailureRate,
    generatedFailureRate
  };
}

function toDivergenceTuple(
  event: TraceEvent,
  relativeSeq: number,
  forkTimeUs: SimTimeUs
): DivergenceEventTuple {
  return {
    traceSeq: event.traceSeq,
    relativeSeq,
    virtualTimeUs: event.virtualTimeUs,
    relativeTimeMs: usToMs((event.virtualTimeUs - forkTimeUs) as SimTimeUs),
    type: event.type,
    componentId: event.componentId,
    requestId: event.requestId ?? null,
    failureReason: event.failureReason ?? null
  };
}

/**
 * Finds the exact first post-fork causal trace divergence between two branch event streams.
 */
export function findFirstTraceDivergence(input: {
  readonly eventsA: readonly TraceEvent[];
  readonly eventsB: readonly TraceEvent[];
  readonly forkTraceSeq: number;
  readonly forkTimeUs: SimTimeUs;
  readonly maxTimeUs?: SimTimeUs;
  readonly ignoreBranchMutationMarkers?: boolean;
}): TraceDivergenceSummary | null {
  const filterEvents = (events: readonly TraceEvent[]): TraceEvent[] =>
    events.filter((e) => {
      if (e.traceSeq <= input.forkTraceSeq) return false;
      if (input.maxTimeUs !== undefined && e.virtualTimeUs > input.maxTimeUs) return false;
      if (
        input.ignoreBranchMutationMarkers &&
        e.type === "BRANCH_MUTATION_APPLIED" &&
        e.componentId === "__paradox_branch_manager__"
      ) {
        return false;
      }
      return true;
    });

  const postA = filterEvents(input.eventsA);
  const postB = filterEvents(input.eventsB);
  const len = Math.max(postA.length, postB.length);

  for (let i = 0; i < len; i++) {
    const a = postA[i];
    const b = postB[i];
    const relativeSeq = i + 1;

    if (!a && b) {
      return {
        relativeSeq,
        virtualTimeUs: b.virtualTimeUs,
        relativeTimeMs: usToMs((b.virtualTimeUs - input.forkTimeUs) as SimTimeUs),
        reason: `Branch B emitted extra event ${b.type} on ${b.componentId} where Branch A stream ended`,
        eventA: null,
        eventB: toDivergenceTuple(b, relativeSeq, input.forkTimeUs)
      };
    }
    if (a && !b) {
      return {
        relativeSeq,
        virtualTimeUs: a.virtualTimeUs,
        relativeTimeMs: usToMs((a.virtualTimeUs - input.forkTimeUs) as SimTimeUs),
        reason: `Branch A emitted extra event ${a.type} on ${a.componentId} where Branch B stream ended`,
        eventA: toDivergenceTuple(a, relativeSeq, input.forkTimeUs),
        eventB: null
      };
    }
    if (a && b) {
      const tupleA = toDivergenceTuple(a, relativeSeq, input.forkTimeUs);
      const tupleB = toDivergenceTuple(b, relativeSeq, input.forkTimeUs);
      if (
        tupleA.virtualTimeUs !== tupleB.virtualTimeUs ||
        tupleA.type !== tupleB.type ||
        tupleA.componentId !== tupleB.componentId ||
        tupleA.requestId !== tupleB.requestId ||
        tupleA.failureReason !== tupleB.failureReason
      ) {
        const diffReasons: string[] = [];
        if (tupleA.type !== tupleB.type) diffReasons.push(`type ${tupleA.type} vs ${tupleB.type}`);
        if (tupleA.componentId !== tupleB.componentId) {
          diffReasons.push(`component ${tupleA.componentId} vs ${tupleB.componentId}`);
        }
        if (tupleA.virtualTimeUs !== tupleB.virtualTimeUs) {
          diffReasons.push(`time +${String(tupleA.relativeTimeMs)}ms vs +${String(tupleB.relativeTimeMs)}ms`);
        }
        if (tupleA.requestId !== tupleB.requestId) {
          diffReasons.push(`request ${String(tupleA.requestId)} vs ${String(tupleB.requestId)}`);
        }
        if (tupleA.failureReason !== tupleB.failureReason) {
          diffReasons.push(`reason ${String(tupleA.failureReason)} vs ${String(tupleB.failureReason)}`);
        }
        return {
          relativeSeq,
          virtualTimeUs: Math.min(tupleA.virtualTimeUs, tupleB.virtualTimeUs) as SimTimeUs,
          relativeTimeMs: Math.min(tupleA.relativeTimeMs, tupleB.relativeTimeMs),
          reason: `Post-fork event #${String(relativeSeq)} diverged (${diffReasons.join("; ")})`,
          eventA: tupleA,
          eventB: tupleB
        };
      }
    }
  }

  return null;
}

function buildTimeSeriesOverlay(
  tsA: readonly TimeSeriesPoint[],
  tsB: readonly TimeSeriesPoint[],
  maxTimeMs: number | undefined
): readonly ComparisonTimeSeriesPoint[] {
  const mapA = new Map<number, TimeSeriesPoint>();
  const mapB = new Map<number, TimeSeriesPoint>();
  const allTimes = new Set<number>();

  for (const pt of tsA) {
    const timeMs = usToMs(pt.timestampUs);
    if (maxTimeMs === undefined || timeMs <= maxTimeMs) {
      mapA.set(timeMs, pt);
      allTimes.add(timeMs);
    }
  }
  for (const pt of tsB) {
    const timeMs = usToMs(pt.timestampUs);
    if (maxTimeMs === undefined || timeMs <= maxTimeMs) {
      mapB.set(timeMs, pt);
      allTimes.add(timeMs);
    }
  }

  return [...allTimes]
    .sort((a, b) => a - b)
    .map((timeMs) => {
      const a = mapA.get(timeMs);
      const b = mapB.get(timeMs);
      return {
        timeMs,
        completedRpsA: a?.completedRps ?? null,
        completedRpsB: b?.completedRps ?? null,
        failedRpsA: a?.failedRps ?? null,
        failedRpsB: b?.failedRps ?? null,
        p95MsA: a?.p95Ms ?? null,
        p95MsB: b?.p95Ms ?? null,
        totalQueueDepthA: a?.totalQueueDepth ?? null,
        totalQueueDepthB: b?.totalQueueDepth ?? null,
        avgUtilizationA: a?.avgUtilization ?? null,
        avgUtilizationB: b?.avgUtilization ?? null,
        completedA: a?.completedRequests ?? null,
        completedB: b?.completedRequests ?? null,
        failedA: a?.failedRequests ?? null,
        failedB: b?.failedRequests ?? null
      };
    });
}

function nullableDelta(a: number | null, b: number | null): number | null {
  return a !== null && b !== null ? b - a : null;
}

interface PendingHorizonReplayTask {
  readonly slot: "A" | "B";
  readonly terminal: ResolvedBranchTerminal;
  readonly baseAnchorCheckpoint: CheckpointRecord | null;
  readonly replaySim: HydratedSimulation;
  readonly horizonUs: SimTimeUs;
  done: boolean;
  result?: {
    readonly status: RunStatus;
    readonly endTimeUs: SimTimeUs;
    readonly eventsProcessed: number;
    readonly canonicalStateHash: string;
    readonly metrics: MetricsSnapshot;
    readonly stitchedTrace: {
      readonly events: readonly TraceEvent[];
      readonly traceDigest: string;
      readonly traceTruncated: boolean;
      readonly truncatedCount: number;
    };
  };
}

/**
 * Creates a cooperative sliced branch comparison session runnable cleanly inside worker slices or synchronously.
 */
export function createBranchComparisonSession(input: CompareBranchesInput): BranchComparisonSession {
  const windowMode: ComparisonObservationWindow = input.windowMode ?? "SHARED_HORIZON";
  const branchA = input.branchManager.getBranch(input.branchIdA);
  const branchB = input.branchManager.getBranch(input.branchIdB);
  if (!branchA || !branchB) {
    throw new ParadoxError(
      "INVALID_STATE",
      `Cannot compare branches: "${!branchA ? input.branchIdA : input.branchIdB}" not found`
    );
  }

  const termA = resolveBranchTerminal(branchA, input.hydratedBranches, input.checkpointManager);
  const termB = resolveBranchTerminal(branchB, input.hydratedBranches, input.checkpointManager);

  const lcaCkpt = findLcaCheckpoint(branchA, branchB, input.branchManager, input.checkpointManager);
  const forkTimeUs = lcaCkpt?.virtualTimeUs ?? MIN_VIRTUAL_TIME_US;
  const forkTraceSeq = lcaCkpt?.traceCutoffSeq ?? 0;
  const baselineCompletedAtFork = lcaCkpt?.metricsSummary?.completedRequests ?? 0;
  const baselineEventsAtFork = lcaCkpt?.eventsProcessed ?? 0;

  const endTimeAUs = termA.endTimeUs;
  const endTimeBUs = termB.endTimeUs;
  const commonHorizonUs = Math.min(endTimeAUs, endTimeBUs) as SimTimeUs;

  const replayTasks: PendingHorizonReplayTask[] = [];

  const prepareHorizonTask = (
    slot: "A" | "B",
    terminal: ResolvedBranchTerminal
  ): void => {
    if (windowMode !== "SHARED_HORIZON" || terminal.endTimeUs <= commonHorizonUs) {
      return;
    }

    const bestCkpt = findBestCheckpointForHorizon(
      terminal.branch,
      commonHorizonUs,
      input.branchManager,
      input.checkpointManager
    );

    let replaySim: HydratedSimulation;
    if (bestCkpt) {
      replaySim = input.checkpointManager.restoreCheckpoint(bestCkpt.checkpointId, input.hydrateOptions).sim;
    } else if (terminal.branch.branchId === "trunk") {
      replaySim = hydrateExperiment(input.baseExperiment, input.hydrateOptions);
      replaySim.engine.initialize();
    } else {
      throw new ParadoxError(
        "INVALID_STATE",
        `Cannot evaluate SHARED_HORIZON=${String(commonHorizonUs)}us before branch "${terminal.branch.branchId}" fork time (${String(terminal.branch.forkVirtualTimeUs)}us)`
      );
    }

    replayTasks.push({
      slot,
      terminal,
      baseAnchorCheckpoint: bestCkpt,
      replaySim,
      horizonUs: commonHorizonUs,
      done: false
    });
  };

  prepareHorizonTask("A", termA);
  prepareHorizonTask("B", termB);

  const finalizeTask = (task: PendingHorizonReplayTask): void => {
    const { replaySim, baseAnchorCheckpoint, horizonUs } = task;
    const prefixEvents: TraceEvent[] = [];
    let prefixTruncated = false;
    let prefixTruncCount = 0;

    if (baseAnchorCheckpoint) {
      for (const segId of baseAnchorCheckpoint.traceSegmentIds) {
        const seg = input.traceLineage.getSegment(segId);
        if (seg) {
          prefixEvents.push(...seg.events);
          prefixTruncated = prefixTruncated || seg.traceTruncated;
          prefixTruncCount = Math.max(prefixTruncCount, seg.truncatedCount);
        }
      }
      // Also stitch any ancestor segments preceding baseAnchorCheckpoint if bestCkpt belongs to a forked branch
      const anchorBranch = input.branchManager.getBranch(baseAnchorCheckpoint.branchId);
      if (anchorBranch && anchorBranch.ancestorTraceSegmentIds.length > 0) {
        const prefixSet = new Set(prefixEvents.map((e) => e.traceSeq));
        const ancEvents: TraceEvent[] = [];
        for (const segId of anchorBranch.ancestorTraceSegmentIds) {
          const seg = input.traceLineage.getSegment(segId);
          if (seg) {
            for (const ev of seg.events) {
              if (!prefixSet.has(ev.traceSeq)) {
                ancEvents.push(ev);
              }
            }
            prefixTruncated = prefixTruncated || seg.traceTruncated;
            prefixTruncCount = Math.max(prefixTruncCount, seg.truncatedCount);
          }
        }
        prefixEvents.unshift(...ancEvents);
      }
    }

    const suffixEvents = replaySim.trace.exportEvents();
    const seen = new Set(prefixEvents.map((e) => e.traceSeq));
    const merged: TraceEvent[] = [...prefixEvents];

    for (const ev of suffixEvents) {
      if (seen.has(ev.traceSeq)) continue;
      seen.add(ev.traceSeq);
      merged.push(ev);
    }
    merged.sort((a, b) => a.traceSeq - b.traceSeq);
    const anchor = replaySim.trace.getAnchor();
    const traceTruncated = prefixTruncated || anchor.traceTruncated;
    const truncatedCount = Math.max(prefixTruncCount, anchor.evictedCount);

    task.result = {
      status: replaySim.engine.getRunStatus(),
      endTimeUs: horizonUs,
      eventsProcessed: replaySim.engine.getEventsProcessed(),
      canonicalStateHash: replaySim.engine.getCanonicalStateHash(),
      metrics: deepCloneJson(replaySim.metrics.getSummary(horizonUs)),
      stitchedTrace: {
        events: merged,
        traceDigest: computeTraceEventsDigest(
          merged,
          replaySim.trace.overflowPolicy,
          traceTruncated,
          truncatedCount
        ),
        traceTruncated,
        truncatedCount
      }
    };
    task.done = true;
  };

  const buildFinalReport = (): BranchComparisonReport => {
    const taskA = replayTasks.find((t) => t.slot === "A");
    const taskB = replayTasks.find((t) => t.slot === "B");

    const traceA =
      taskA?.result?.stitchedTrace ??
      collectStitchedEventsForBranch({
        branch: termA.branch,
        branchManager: input.branchManager,
        traceLineage: input.traceLineage,
        ...(termA.liveSim ? { liveSim: termA.liveSim } : {})
      });

    const traceB =
      taskB?.result?.stitchedTrace ??
      collectStitchedEventsForBranch({
        branch: termB.branch,
        branchManager: input.branchManager,
        traceLineage: input.traceLineage,
        ...(termB.liveSim ? { liveSim: termB.liveSim } : {})
      });

    const snapA = taskA?.result?.metrics ?? termA.metrics;
    const snapB = taskB?.result?.metrics ?? termB.metrics;
    const effectiveEndA = taskA?.result?.endTimeUs ?? termA.endTimeUs;
    const effectiveEndB = taskB?.result?.endTimeUs ?? termB.endTimeUs;
    const statusA = taskA?.result?.status ?? termA.status;
    const statusB = taskB?.result?.status ?? termB.status;
    const eventsProcA = taskA?.result?.eventsProcessed ?? termA.eventsProcessed;
    const eventsProcB = taskB?.result?.eventsProcessed ?? termB.eventsProcessed;
    const hashA = taskA?.result?.canonicalStateHash ?? termA.canonicalStateHash;
    const hashB = taskB?.result?.canonicalStateHash ?? termB.canonicalStateHash;

    const metricsA = buildComparisonMetricSummary({
      snapshot: snapA,
      windowStartUs: forkTimeUs,
      windowEndUs: effectiveEndA,
      baselineCompletedAtFork
    });
    const metricsB = buildComparisonMetricSummary({
      snapshot: snapB,
      windowStartUs: forkTimeUs,
      windowEndUs: effectiveEndB,
      baselineCompletedAtFork
    });

    const entryA: BranchComparisonEntry = {
      branchId: branchA.branchId,
      name: branchA.name,
      status: statusA,
      endTimeUs: effectiveEndA,
      eventsProcessed: eventsProcA,
      postForkEvents: Math.max(0, eventsProcA - baselineEventsAtFork),
      canonicalStateHash: hashA,
      traceDigest: traceA.traceDigest,
      traceTruncated: traceA.traceTruncated,
      truncatedCount: traceA.truncatedCount,
      metrics: metricsA,
      appliedMutations: branchA.appliedMutations
    };
    const entryB: BranchComparisonEntry = {
      branchId: branchB.branchId,
      name: branchB.name,
      status: statusB,
      endTimeUs: effectiveEndB,
      eventsProcessed: eventsProcB,
      postForkEvents: Math.max(0, eventsProcB - baselineEventsAtFork),
      canonicalStateHash: hashB,
      traceDigest: traceB.traceDigest,
      traceTruncated: traceB.traceTruncated,
      truncatedCount: traceB.truncatedCount,
      metrics: metricsB,
      appliedMutations: branchB.appliedMutations
    };

    const allComponentIds = [...new Set([...Object.keys(snapA.components), ...Object.keys(snapB.components)])].sort();
    const componentDeltas: ComponentComparisonDelta[] = allComponentIds.map((componentId) => {
      const ca = snapA.components[componentId];
      const cb = snapB.components[componentId];
      const availPctA = ca?.availabilityPct ?? null;
      const availPctB = cb?.availabilityPct ?? null;
      const utilA = ca?.utilization ?? null;
      const utilB = cb?.utilization ?? null;
      const qA = ca?.queueDepth ?? null;
      const qB = cb?.queueDepth ?? null;
      const downA = ca?.downtimeMs ?? 0;
      const downB = cb?.downtimeMs ?? 0;
      return {
        componentId,
        presentInA: ca !== undefined,
        presentInB: cb !== undefined,
        availabilityA: ca?.availability ?? null,
        availabilityB: cb?.availability ?? null,
        availabilityPctA: availPctA,
        availabilityPctB: availPctB,
        availabilityPctDelta: nullableDelta(availPctA, availPctB),
        downtimeMsA: downA,
        downtimeMsB: downB,
        downtimeMsDelta: downB - downA,
        utilizationA: utilA,
        utilizationB: utilB,
        utilizationDelta: nullableDelta(utilA, utilB),
        queueDepthA: qA,
        queueDepthB: qB,
        queueDepthDelta: nullableDelta(qA, qB)
      };
    });

    const allReasons = [
      ...new Set([...Object.keys(snapA.failedByReason), ...Object.keys(snapB.failedByReason)])
    ].sort();
    const failureReasons: FailureReasonDelta[] = allReasons.map((reason) => {
      const countA = snapA.failedByReason[reason] ?? 0;
      const countB = snapB.failedByReason[reason] ?? 0;
      return { reason, countA, countB, delta: countB - countA };
    });

    const firstDivergence = findFirstTraceDivergence({
      eventsA: traceA.events,
      eventsB: traceB.events,
      forkTraceSeq,
      forkTimeUs,
      ...(windowMode === "SHARED_HORIZON" ? { maxTimeUs: commonHorizonUs } : {})
    });
    const firstOperationalDivergence = findFirstTraceDivergence({
      eventsA: traceA.events,
      eventsB: traceB.events,
      forkTraceSeq,
      forkTimeUs,
      ...(windowMode === "SHARED_HORIZON" ? { maxTimeUs: commonHorizonUs } : {}),
      ignoreBranchMutationMarkers: true
    });

    const warnings: BranchComparisonWarning[] = [];
    if (windowMode === "FULL_RUN" && endTimeAUs !== endTimeBUs) {
      warnings.push({
        code: "WINDOW_MISMATCH_WARNING",
        severity: "warning",
        message: `FULL_RUN durations differ (${String(usToMs(endTimeAUs))}ms vs ${String(usToMs(endTimeBUs))}ms); use SHARED_HORIZON for equal-duration throughput and count deltas.`
      });
    }
    if (isBranchAborted(statusA) || isBranchAborted(statusB)) {
      warnings.push({
        code: "ABORTED_RUN_WARNING",
        severity: "warning",
        message: `At least one branch terminated early with non-completion status (${statusA} vs ${statusB}).`
      });
    }
    if (snapA.completedLatency.sampleTruncated || snapB.completedLatency.sampleTruncated) {
      warnings.push({
        code: "LATENCY_SAMPLE_TRUNCATED",
        severity: "warning",
        message: "Completed latency sample cap was reached; quantile estimates reflect bounded samples only."
      });
    }
    if (traceA.traceTruncated || traceB.traceTruncated) {
      warnings.push({
        code: "TRACE_TRUNCATED",
        severity: "warning",
        message: "Trace ring buffer evicted earlier events; First Divergence checks surviving trace segments only."
      });
    }
    if (branchA.appliedMutations.length > 0 || branchB.appliedMutations.length > 0 || firstDivergence !== null) {
      warnings.push({
        code: "PRNG_PATH_DIVERGENCE",
        severity: "info",
        message:
          "Because entity PRNG streams advance per draw without branch-ID salting, timing or schedule shifts after fork can cause downstream stochastic arrival/jitter draws to diverge organically."
      });
    }
    warnings.push({
      code: "NON_PRODUCTION_ESTIMATE",
      severity: "info",
      message:
        "Comparison metrics summarize deterministic discrete-event simulations under configured parameters and must not be treated as production performance guarantees."
    });

    const maxOverlayMs = windowMode === "SHARED_HORIZON" ? usToMs(commonHorizonUs) : undefined;
    return {
      experimentId: branchA.experimentId,
      windowMode,
      lcaCheckpointId: lcaCkpt?.checkpointId ?? null,
      windowBounds: {
        forkTimeUs,
        forkTraceSeq,
        endTimeAUs,
        endTimeBUs,
        commonHorizonUs,
        durationsMatch: effectiveEndA === effectiveEndB
      },
      branchA: entryA,
      branchB: entryB,
      deltas: {
        generatedRequestsDelta: metricsB.generatedRequests - metricsA.generatedRequests,
        completedRequestsDelta: metricsB.completedRequests - metricsA.completedRequests,
        failedRequestsDelta: metricsB.failedRequests - metricsA.failedRequests,
        pendingRequestsDelta: metricsB.pendingRequests - metricsA.pendingRequests,
        resolvedFailureRateDelta: metricsB.resolvedFailureRate - metricsA.resolvedFailureRate,
        generatedFailureRateDelta: metricsB.generatedFailureRate - metricsA.generatedFailureRate,
        postForkThroughputRpsDelta: metricsB.postForkThroughputRps - metricsA.postForkThroughputRps,
        meanLatencyMsDelta: nullableDelta(metricsA.completedLatency.meanMs, metricsB.completedLatency.meanMs),
        p50LatencyMsDelta: nullableDelta(metricsA.completedLatency.p50Ms, metricsB.completedLatency.p50Ms),
        p95LatencyMsDelta: nullableDelta(metricsA.completedLatency.p95Ms, metricsB.completedLatency.p95Ms),
        p99LatencyMsDelta: nullableDelta(metricsA.completedLatency.p99Ms, metricsB.completedLatency.p99Ms),
        componentDeltas,
        failureReasons
      },
      timeSeriesOverlay: buildTimeSeriesOverlay(snapA.timeSeries, snapB.timeSeries, maxOverlayMs),
      firstDivergence,
      firstOperationalDivergence,
      tracesIdenticalPostFork: firstDivergence === null,
      warnings
    };
  };

  return {
    stepSlice(maxWallClockMs = Number.POSITIVE_INFINITY, nowMs?: () => number): ComparisonSliceResult {
      const startMs = nowMs ? nowMs() : 0;

      for (const task of replayTasks) {
        if (task.done) continue;
        task.replaySim.engine.markRunning();
        let stepsInTask = 0;

        while (!task.done) {
          if (nowMs && stepsInTask > 0 && nowMs() - startMs >= maxWallClockMs) {
            const totalHorizonSpan = replayTasks.reduce(
              (acc, t) => acc + Math.max(1, t.horizonUs - (t.baseAnchorCheckpoint?.virtualTimeUs ?? 0)),
              0
            );
            const completedSpan = replayTasks.reduce((acc, t) => {
              if (t.done) return acc + Math.max(1, t.horizonUs - (t.baseAnchorCheckpoint?.virtualTimeUs ?? 0));
              const baseUs = t.baseAnchorCheckpoint?.virtualTimeUs ?? 0;
              return acc + Math.max(0, Math.min(t.horizonUs, t.replaySim.engine.getVirtualTimeUs()) - baseUs);
            }, 0);
            return {
              done: false,
              progressFraction: Math.min(0.99, completedSpan / Math.max(1, totalHorizonSpan))
            };
          }

          const nextTs = task.replaySim.engine.peekNextEventTimestampUs();
          if (nextTs === undefined || nextTs > task.horizonUs) {
            finalizeTask(task);
            break;
          }
          const stepRes = task.replaySim.engine.step();
          stepsInTask += 1;
          if (!stepRes.executed || task.replaySim.engine.getRunStatus() === "COMPLETED_BY_CONDITION" || task.replaySim.engine.getRunStatus().startsWith("ABORTED_")) {
            finalizeTask(task);
            break;
          }
        }
      }

      const report = buildFinalReport();
      return {
        done: true,
        progressFraction: 1,
        report
      };
    }
  };
}

/**
 * Compares two simulation branches deterministically under FULL_RUN or SHARED_HORIZON windows.
 */
export function compareBranches(input: CompareBranchesInput): BranchComparisonReport {
  const session = createBranchComparisonSession(input);
  const res = session.stepSlice();
  if (!res.done || !res.report) {
    throw new ParadoxError("INVALID_STATE", "Synchronous branch comparison failed to finalize");
  }
  return res.report;
}
