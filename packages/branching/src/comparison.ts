import {
  MIN_VIRTUAL_TIME_US,
  ParadoxError,
  deepCloneJson,
  usToMs,
  type RunStatus,
  type SimTimeUs
} from "@paradox/core";
import type {
  ComponentMetricSummary,
  ConsensusSummaryView,
  MetricsSnapshot,
  ResilienceSummaryView,
  TimeSeriesPoint
} from "@paradox/metrics";
import type { ReplicationConsistencySummary } from "@paradox/protocols";
import {
  hydrateExperiment,
  type ExperimentDefinitionV1,
  type HydrateOptions,
  type HydratedSimulation
} from "@paradox/schema";
import {
  createIncrementalTraceDigestRunner,
  type IncrementalTraceDigestRunner,
  type TraceEvent,
  type TraceOverflowPolicy
} from "@paradox/trace";
import type { BranchManager } from "./branch-manager.js";
import type { CheckpointManager } from "./checkpoint-manager.js";
import {
  extractConsensusStats,
  extractReplicationStats,
  extractResilienceStats,
  verifyAndRestoreSnapshotV2,
  type ExtractedReplicationStats
} from "./snapshot-v2.js";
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
    | "PRNG_PATH_DIVERGENCE"
    | "CONSENSUS_EVIDENCE_INCOMPLETE"
    | "CONSENSUS_INVARIANT_VIOLATION";
  readonly severity: "info" | "warning";
  readonly message: string;
}

export interface BranchReplicationEntry {
  readonly summary: ReplicationConsistencySummary;
  readonly maxReplicaLagEntries: number;
}

export interface BranchReplicationComparison {
  readonly branchA: BranchReplicationEntry | null;
  readonly branchB: BranchReplicationEntry | null;
  readonly deltas: {
    readonly writesCommittedDelta: number | null;
    readonly writesAcknowledgedDelta: number | null;
    readonly writeAckTimeoutsDelta: number | null;
    readonly uncertainTimeoutsDelta: number | null;
    readonly expectedStaleReadsDelta: number | null;
    readonly observedRywAnomaliesDelta: number | null;
    readonly observedMonotonicAnomaliesDelta: number | null;
    readonly enforcedRywViolationsDelta: number | null;
    readonly enforcedMonotonicViolationsDelta: number | null;
    readonly enforcedPrimaryLocalReadViolationsDelta: number | null;
    readonly consistentPrefixViolationsDelta: number | null;
    readonly ackedWritesLostDelta: number | null;
    readonly maxReplicaLagEntriesDelta: number | null;
  };
}

export interface BranchResilienceComparison {
  readonly branchA: ResilienceSummaryView | null;
  readonly branchB: ResilienceSummaryView | null;
  readonly deltas: {
    readonly logicalRequestsSucceededDelta: number | null;
    readonly logicalRequestsFailedDelta: number | null;
    readonly totalTransportAttemptsDelta: number | null;
    readonly retryAttemptsSentDelta: number | null;
    readonly retriesSuppressedByBudgetDelta: number | null;
    readonly brokerAcceptedDelta: number | null;
    readonly brokerRejectedFullDelta: number | null;
    readonly dlqMovedTotalDelta: number | null;
    readonly duplicateMutationsExecutedDelta: number | null;
    readonly idempotentReplaysServedDelta: number | null;
    readonly circuitBreakerRejectionsDelta: number | null;
    readonly rateLimitRejectedDelta: number | null;
    readonly clockSkewAnomaliesDelta: number | null;
    readonly diskIoErrorsDelta: number | null;
    readonly attemptAmplificationA: number | null;
    readonly attemptAmplificationB: number | null;
    readonly attemptAmplificationDelta: number | null;
  };
}

export interface BranchConsensusComparison {
  readonly branchA: ConsensusSummaryView | null;
  readonly branchB: ConsensusSummaryView | null;
  readonly deltas: {
    readonly maxTermObservedDelta: number | null;
    readonly electionsStartedDelta: number | null;
    readonly electionWinsDelta: number | null;
    readonly leaderCountCurrentDelta: number | null;
    readonly maxCommitIndexDelta: number | null;
    readonly maxLastAppliedDelta: number | null;
    readonly clientWritesAdmittedDelta: number | null;
    readonly clientLoggedReadsAdmittedDelta: number | null;
    readonly staleLocalReadsServedDelta: number | null;
    readonly nonLeaderRejectionsDelta: number | null;
    readonly diskAbortedClientOpsDelta: number | null;
    readonly committedEntriesTotalDelta: number | null;
    readonly appliedClientOpsTotalDelta: number | null;
    readonly staleRpcsIgnoredDelta: number | null;
    readonly stalePersistencesIgnoredDelta: number | null;
    readonly diskIoErrorsDelta: number | null;
    readonly invariantViolationsTotalDelta: number | null;
  };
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
  readonly replication?: BranchReplicationComparison;
  readonly resilience?: BranchResilienceComparison;
  readonly consensus?: BranchConsensusComparison;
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
  readonly replicationStats?: ExtractedReplicationStats | undefined;
  readonly resilienceSummary?: ResilienceSummaryView | undefined;
  readonly consensusSummary?: ConsensusSummaryView | undefined;
  readonly liveSim?: HydratedSimulation;
}

function isBranchAborted(status: RunStatus): boolean {
  return (
    status === "ABORTED_LIMIT_EXCEEDED" ||
    status === "ABORTED_SAFETY_TIMEOUT" ||
    status === "ABORTED_USER_CANCEL" ||
    status === "FAILED_INTERNAL"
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
        ckpt.snapshot.kernelSnapshot.runStatus !== "FAILED_INTERNAL" &&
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
        fk.snapshot.kernelSnapshot.runStatus !== "ABORTED_USER_CANCEL" &&
        fk.snapshot.kernelSnapshot.runStatus !== "FAILED_INTERNAL"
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
  checkpointManager: CheckpointManager,
  hydrateOptions?: HydrateOptions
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
      replicationStats: extractReplicationStats(live),
      resilienceSummary: extractResilienceStats(live),
      consensusSummary: extractConsensusStats(live),
      liveSim: live
    };
  }

  if (branch.outcomeSummary) {
    const replicationStats =
      branch.outcomeSummary.replicationSummary !== undefined
        ? {
            summary: deepCloneJson(branch.outcomeSummary.replicationSummary),
            maxReplicaLagEntries: branch.outcomeSummary.maxReplicaLagEntries ?? 0
          }
        : undefined;
    const resilienceSummary =
      branch.outcomeSummary.resilienceSummary !== undefined
        ? deepCloneJson(branch.outcomeSummary.resilienceSummary)
        : undefined;
    const consensusSummary =
      branch.outcomeSummary.consensusSummary !== undefined
        ? deepCloneJson(branch.outcomeSummary.consensusSummary)
        : undefined;
    return {
      branch,
      status: branch.outcomeSummary.status,
      endTimeUs: branch.outcomeSummary.endTimeUs,
      eventsProcessed: branch.outcomeSummary.eventsProcessed,
      canonicalStateHash: branch.outcomeSummary.canonicalStateHash,
      metrics: deepCloneJson(branch.outcomeSummary.metrics),
      replicationStats,
      resilienceSummary,
      consensusSummary
    };
  }

  if (branch.headCheckpointId) {
    const head = checkpointManager.getCheckpoint(branch.headCheckpointId);
    if (head && head.metricsSummary) {
      let replicationStats: ExtractedReplicationStats | undefined;
      let resilienceSummary: ResilienceSummaryView | undefined;
      let consensusSummary: ConsensusSummaryView | undefined;
      if (
        head.snapshot.effectiveConfig.schemaVersion === "1.1.0" ||
        head.snapshot.effectiveConfig.schemaVersion === "1.2.0" ||
        head.snapshot.effectiveConfig.schemaVersion === "1.3.0"
      ) {
        const restored = verifyAndRestoreSnapshotV2(head.snapshot, hydrateOptions);
        replicationStats = extractReplicationStats(restored);
        resilienceSummary = extractResilienceStats(restored);
        consensusSummary = extractConsensusStats(restored);
      }
      return {
        branch,
        status: head.snapshot.kernelSnapshot.runStatus,
        endTimeUs: head.virtualTimeUs,
        eventsProcessed: head.eventsProcessed,
        canonicalStateHash: head.canonicalStateHash,
        metrics: deepCloneJson(head.metricsSummary),
        replicationStats,
        resilienceSummary,
        consensusSummary
      };
    }
  }

  throw new ParadoxError(
    "INVALID_STATE",
    `Branch "${branch.branchId}" has no completed outcome, live simulation, or restorable checkpoint state`
  );
}

interface RawBranchTraceInput {
  readonly events: readonly TraceEvent[];
  readonly forkBoundaries: readonly ForkBoundaryMarker[];
  readonly overflowPolicy: TraceOverflowPolicy;
  readonly traceTruncated: boolean;
  readonly truncatedCount: number;
}

function collectRawTraceForBranch(input: {
  readonly branch: ExperimentBranch;
  readonly branchManager: BranchManager;
  readonly traceLineage: TraceLineageStore;
  readonly liveSim?: HydratedSimulation;
}): RawBranchTraceInput {
  const markers = input.branchManager.getForkBoundariesForBranch(input.branch.branchId);
  return input.traceLineage.collectRawBranchTrace({
    branch: input.branch,
    ancestryForkMarkers: markers,
    ...(input.liveSim ? { liveTailTraceStore: input.liveSim.trace } : {})
  });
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

function matchesDivergenceFilter(
  e: TraceEvent,
  forkTraceSeq: number,
  maxTimeUs: SimTimeUs | undefined,
  ignoreBranchMutationMarkers: boolean
): boolean {
  if (e.traceSeq <= forkTraceSeq) return false;
  if (maxTimeUs !== undefined && e.virtualTimeUs > maxTimeUs) return false;
  if (
    ignoreBranchMutationMarkers &&
    e.type === "BRANCH_MUTATION_APPLIED" &&
    e.componentId === "__paradox_branch_manager__"
  ) {
    return false;
  }
  return true;
}

interface IncrementalDivergenceScanner {
  stepSlice(
    maxWallClockMs?: number,
    nowMs?: () => number
  ): {
    readonly done: boolean;
    readonly scannedFraction: number;
    readonly result: TraceDivergenceSummary | null;
  };
}

function createIncrementalTraceDivergenceScanner(input: {
  readonly eventsA: readonly TraceEvent[];
  readonly eventsB: readonly TraceEvent[];
  readonly forkTraceSeq: number;
  readonly forkTimeUs: SimTimeUs;
  readonly maxTimeUs?: SimTimeUs;
  readonly ignoreBranchMutationMarkers?: boolean;
}): IncrementalDivergenceScanner {
  const ignoreMarkers = Boolean(input.ignoreBranchMutationMarkers);
  const totalLen = Math.max(1, input.eventsA.length + input.eventsB.length);
  let idxA = 0;
  let idxB = 0;
  let relativeSeq = 0;
  let done = false;
  let result: TraceDivergenceSummary | null = null;

  return {
    stepSlice(
      maxWallClockMs = Number.POSITIVE_INFINITY,
      nowMs?: () => number
    ): {
      readonly done: boolean;
      readonly scannedFraction: number;
      readonly result: TraceDivergenceSummary | null;
    } {
      if (done) {
        return { done: true, scannedFraction: 1, result };
      }

      const startMs = nowMs ? nowMs() : 0;
      let workUnits = 0;
      const shouldYield = (): boolean =>
        Boolean(nowMs && workUnits >= 256 && nowMs() - startMs >= maxWallClockMs);

      while (!done) {
        while (
          idxA < input.eventsA.length &&
          !matchesDivergenceFilter(input.eventsA[idxA]!, input.forkTraceSeq, input.maxTimeUs, ignoreMarkers)
        ) {
          idxA += 1;
          workUnits += 1;
          if (shouldYield()) {
            return {
              done: false,
              scannedFraction: Math.min(0.99, (idxA + idxB) / totalLen),
              result: null
            };
          }
        }
        while (
          idxB < input.eventsB.length &&
          !matchesDivergenceFilter(input.eventsB[idxB]!, input.forkTraceSeq, input.maxTimeUs, ignoreMarkers)
        ) {
          idxB += 1;
          workUnits += 1;
          if (shouldYield()) {
            return {
              done: false,
              scannedFraction: Math.min(0.99, (idxA + idxB) / totalLen),
              result: null
            };
          }
        }

        const a = idxA < input.eventsA.length ? input.eventsA[idxA++] : undefined;
        const b = idxB < input.eventsB.length ? input.eventsB[idxB++] : undefined;
        if (!a && !b) {
          result = null;
          done = true;
          break;
        }

        relativeSeq += 1;
        if (!a && b) {
          result = {
            relativeSeq,
            virtualTimeUs: b.virtualTimeUs,
            relativeTimeMs: usToMs((b.virtualTimeUs - input.forkTimeUs) as SimTimeUs),
            reason: `Branch B emitted extra event ${b.type} on ${b.componentId} where Branch A stream ended`,
            eventA: null,
            eventB: toDivergenceTuple(b, relativeSeq, input.forkTimeUs)
          };
          done = true;
          break;
        }
        if (a && !b) {
          result = {
            relativeSeq,
            virtualTimeUs: a.virtualTimeUs,
            relativeTimeMs: usToMs((a.virtualTimeUs - input.forkTimeUs) as SimTimeUs),
            reason: `Branch A emitted extra event ${a.type} on ${a.componentId} where Branch B stream ended`,
            eventA: toDivergenceTuple(a, relativeSeq, input.forkTimeUs),
            eventB: null
          };
          done = true;
          break;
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
              diffReasons.push(
                `time +${String(tupleA.relativeTimeMs)}ms vs +${String(tupleB.relativeTimeMs)}ms`
              );
            }
            if (tupleA.requestId !== tupleB.requestId) {
              diffReasons.push(`request ${String(tupleA.requestId)} vs ${String(tupleB.requestId)}`);
            }
            if (tupleA.failureReason !== tupleB.failureReason) {
              diffReasons.push(`reason ${String(tupleA.failureReason)} vs ${String(tupleB.failureReason)}`);
            }
            result = {
              relativeSeq,
              virtualTimeUs: Math.min(tupleA.virtualTimeUs, tupleB.virtualTimeUs) as SimTimeUs,
              relativeTimeMs: Math.min(tupleA.relativeTimeMs, tupleB.relativeTimeMs),
              reason: `Post-fork event #${String(relativeSeq)} diverged (${diffReasons.join("; ")})`,
              eventA: tupleA,
              eventB: tupleB
            };
            done = true;
            break;
          }
        }

        workUnits += 1;
        if (shouldYield()) {
          return {
            done: false,
            scannedFraction: Math.min(0.99, (idxA + idxB) / totalLen),
            result: null
          };
        }
      }

      return { done: true, scannedFraction: 1, result };
    }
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
  return createIncrementalTraceDivergenceScanner(input).stepSlice().result;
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

function buildReplicationComparison(
  repA: ExtractedReplicationStats | undefined,
  repB: ExtractedReplicationStats | undefined
): BranchReplicationComparison | undefined {
  if (!repA && !repB) {
    return undefined;
  }
  const entryA: BranchReplicationEntry | null = repA
    ? { summary: repA.summary, maxReplicaLagEntries: repA.maxReplicaLagEntries }
    : null;
  const entryB: BranchReplicationEntry | null = repB
    ? { summary: repB.summary, maxReplicaLagEntries: repB.maxReplicaLagEntries }
    : null;

  return {
    branchA: entryA,
    branchB: entryB,
    deltas: {
      writesCommittedDelta: nullableDelta(repA?.summary.writesCommitted ?? null, repB?.summary.writesCommitted ?? null),
      writesAcknowledgedDelta: nullableDelta(
        repA?.summary.writesAcknowledged ?? null,
        repB?.summary.writesAcknowledged ?? null
      ),
      writeAckTimeoutsDelta: nullableDelta(
        repA?.summary.writeAckTimeouts ?? null,
        repB?.summary.writeAckTimeouts ?? null
      ),
      uncertainTimeoutsDelta: nullableDelta(
        repA?.summary.uncertainTimeoutsTotal ?? null,
        repB?.summary.uncertainTimeoutsTotal ?? null
      ),
      expectedStaleReadsDelta: nullableDelta(
        repA?.summary.expectedStaleReads ?? null,
        repB?.summary.expectedStaleReads ?? null
      ),
      observedRywAnomaliesDelta: nullableDelta(
        repA?.summary.observedSessionAnomalies.readYourWrites ?? null,
        repB?.summary.observedSessionAnomalies.readYourWrites ?? null
      ),
      observedMonotonicAnomaliesDelta: nullableDelta(
        repA?.summary.observedSessionAnomalies.monotonicReads ?? null,
        repB?.summary.observedSessionAnomalies.monotonicReads ?? null
      ),
      enforcedRywViolationsDelta: nullableDelta(
        repA?.summary.enforcedViolations.readYourWrites ?? null,
        repB?.summary.enforcedViolations.readYourWrites ?? null
      ),
      enforcedMonotonicViolationsDelta: nullableDelta(
        repA?.summary.enforcedViolations.monotonicReads ?? null,
        repB?.summary.enforcedViolations.monotonicReads ?? null
      ),
      enforcedPrimaryLocalReadViolationsDelta: nullableDelta(
        repA?.summary.enforcedViolations.primaryLocalRead ?? null,
        repB?.summary.enforcedViolations.primaryLocalRead ?? null
      ),
      consistentPrefixViolationsDelta: nullableDelta(
        repA?.summary.enforcedViolations.consistentPrefix ?? null,
        repB?.summary.enforcedViolations.consistentPrefix ?? null
      ),
      ackedWritesLostDelta: nullableDelta(
        repA?.summary.ackedWritesLost ?? null,
        repB?.summary.ackedWritesLost ?? null
      ),
      maxReplicaLagEntriesDelta: nullableDelta(repA?.maxReplicaLagEntries ?? null, repB?.maxReplicaLagEntries ?? null)
    }
  };
}

function buildResilienceComparison(
  resA: ResilienceSummaryView | undefined,
  resB: ResilienceSummaryView | undefined
): BranchResilienceComparison | undefined {
  if (!resA && !resB) {
    return undefined;
  }
  const ampA =
    resA && resA.logicalRequestsStarted > 0
      ? Number((resA.totalTransportAttempts / resA.logicalRequestsStarted).toFixed(4))
      : null;
  const ampB =
    resB && resB.logicalRequestsStarted > 0
      ? Number((resB.totalTransportAttempts / resB.logicalRequestsStarted).toFixed(4))
      : null;
  return {
    branchA: resA ?? null,
    branchB: resB ?? null,
    deltas: {
      logicalRequestsSucceededDelta: nullableDelta(
        resA?.logicalRequestsSucceeded ?? null,
        resB?.logicalRequestsSucceeded ?? null
      ),
      logicalRequestsFailedDelta: nullableDelta(
        resA?.logicalRequestsFailed ?? null,
        resB?.logicalRequestsFailed ?? null
      ),
      totalTransportAttemptsDelta: nullableDelta(
        resA?.totalTransportAttempts ?? null,
        resB?.totalTransportAttempts ?? null
      ),
      retryAttemptsSentDelta: nullableDelta(
        resA?.retryAttemptsSent ?? null,
        resB?.retryAttemptsSent ?? null
      ),
      retriesSuppressedByBudgetDelta: nullableDelta(
        resA?.retriesSuppressedByBudget ?? null,
        resB?.retriesSuppressedByBudget ?? null
      ),
      brokerAcceptedDelta: nullableDelta(
        resA?.brokerAccepted ?? null,
        resB?.brokerAccepted ?? null
      ),
      brokerRejectedFullDelta: nullableDelta(
        resA?.brokerRejectedFull ?? null,
        resB?.brokerRejectedFull ?? null
      ),
      dlqMovedTotalDelta: nullableDelta(resA?.dlqMovedTotal ?? null, resB?.dlqMovedTotal ?? null),
      duplicateMutationsExecutedDelta: nullableDelta(
        resA?.duplicateMutationsExecuted ?? null,
        resB?.duplicateMutationsExecuted ?? null
      ),
      idempotentReplaysServedDelta: nullableDelta(
        resA?.idempotentReplaysServed ?? null,
        resB?.idempotentReplaysServed ?? null
      ),
      circuitBreakerRejectionsDelta: nullableDelta(
        resA?.circuitBreakerRejections ?? null,
        resB?.circuitBreakerRejections ?? null
      ),
      rateLimitRejectedDelta: nullableDelta(
        resA?.rateLimitRejected ?? null,
        resB?.rateLimitRejected ?? null
      ),
      clockSkewAnomaliesDelta: nullableDelta(
        resA?.clockSkewAnomalies ?? null,
        resB?.clockSkewAnomalies ?? null
      ),
      diskIoErrorsDelta: nullableDelta(resA?.diskIoErrors ?? null, resB?.diskIoErrors ?? null),
      attemptAmplificationA: ampA,
      attemptAmplificationB: ampB,
      attemptAmplificationDelta: nullableDelta(ampA, ampB)
    }
  };
}

function buildConsensusComparison(
  conA: ConsensusSummaryView | undefined,
  conB: ConsensusSummaryView | undefined
): BranchConsensusComparison | undefined {
  if (!conA && !conB) {
    return undefined;
  }
  return {
    branchA: conA ?? null,
    branchB: conB ?? null,
    deltas: {
      maxTermObservedDelta: nullableDelta(conA?.maxTermObserved ?? null, conB?.maxTermObserved ?? null),
      electionsStartedDelta: nullableDelta(conA?.electionsStarted ?? null, conB?.electionsStarted ?? null),
      electionWinsDelta: nullableDelta(conA?.electionWins ?? null, conB?.electionWins ?? null),
      leaderCountCurrentDelta: nullableDelta(conA?.leaderCountCurrent ?? null, conB?.leaderCountCurrent ?? null),
      maxCommitIndexDelta: nullableDelta(conA?.maxCommitIndex ?? null, conB?.maxCommitIndex ?? null),
      maxLastAppliedDelta: nullableDelta(conA?.maxLastApplied ?? null, conB?.maxLastApplied ?? null),
      clientWritesAdmittedDelta: nullableDelta(
        conA?.clientWritesAdmitted ?? null,
        conB?.clientWritesAdmitted ?? null
      ),
      clientLoggedReadsAdmittedDelta: nullableDelta(
        conA?.clientLoggedReadsAdmitted ?? null,
        conB?.clientLoggedReadsAdmitted ?? null
      ),
      staleLocalReadsServedDelta: nullableDelta(
        conA?.staleLocalReadsServed ?? null,
        conB?.staleLocalReadsServed ?? null
      ),
      nonLeaderRejectionsDelta: nullableDelta(
        conA?.nonLeaderRejections ?? null,
        conB?.nonLeaderRejections ?? null
      ),
      diskAbortedClientOpsDelta: nullableDelta(
        conA?.diskAbortedClientOps ?? null,
        conB?.diskAbortedClientOps ?? null
      ),
      committedEntriesTotalDelta: nullableDelta(
        conA?.committedEntriesTotal ?? null,
        conB?.committedEntriesTotal ?? null
      ),
      appliedClientOpsTotalDelta: nullableDelta(
        conA?.appliedClientOpsTotal ?? null,
        conB?.appliedClientOpsTotal ?? null
      ),
      staleRpcsIgnoredDelta: nullableDelta(conA?.staleRpcsIgnored ?? null, conB?.staleRpcsIgnored ?? null),
      stalePersistencesIgnoredDelta: nullableDelta(
        conA?.stalePersistencesIgnored ?? null,
        conB?.stalePersistencesIgnored ?? null
      ),
      diskIoErrorsDelta: nullableDelta(conA?.diskIoErrors ?? null, conB?.diskIoErrors ?? null),
      invariantViolationsTotalDelta: nullableDelta(
        conA?.invariantViolationsTotal ?? null,
        conB?.invariantViolationsTotal ?? null
      )
    }
  };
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
    readonly replicationStats?: ExtractedReplicationStats | undefined;
    readonly resilienceSummary?: ResilienceSummaryView | undefined;
    readonly consensusSummary?: ConsensusSummaryView | undefined;
    readonly rawTrace: RawBranchTraceInput;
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

  const termA = resolveBranchTerminal(branchA, input.hydratedBranches, input.checkpointManager, input.hydrateOptions);
  const termB = resolveBranchTerminal(branchB, input.hydratedBranches, input.checkpointManager, input.hydrateOptions);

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

  const finalizeTask = (task: PendingHorizonReplayTask, reachedHorizon: boolean): void => {
    const { replaySim, baseAnchorCheckpoint, horizonUs } = task;
    const prefixEvents: TraceEvent[] = [];
    let prefixTruncated = false;
    let prefixTruncCount = 0;

    if (baseAnchorCheckpoint) {
      for (const segId of baseAnchorCheckpoint.traceSegmentIds) {
        const seg = input.traceLineage.getSegment(segId);
        if (seg) {
          for (const ev of seg.events) {
            if (ev.traceSeq <= baseAnchorCheckpoint.traceCutoffSeq) {
              prefixEvents.push(ev);
            }
          }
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
              if (ev.traceSeq <= anchorBranch.forkTraceSeq && !prefixSet.has(ev.traceSeq)) {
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
    const status = replaySim.engine.getRunStatus();
    const isEarlyAbort = status.startsWith("ABORTED_") || status === "FAILED_INTERNAL";
    const actualEndTimeUs =
      reachedHorizon && !isEarlyAbort ? horizonUs : replaySim.engine.getVirtualTimeUs();

    task.result = {
      status,
      endTimeUs: actualEndTimeUs,
      eventsProcessed: replaySim.engine.getEventsProcessed(),
      canonicalStateHash: replaySim.engine.getCanonicalStateHash(),
      metrics: deepCloneJson(replaySim.metrics.getSummary(actualEndTimeUs)),
      replicationStats: extractReplicationStats(replaySim),
      resilienceSummary: extractResilienceStats(replaySim),
      consensusSummary: extractConsensusStats(replaySim),
      rawTrace: {
        events: merged,
        forkBoundaries: input.branchManager.getForkBoundariesForBranch(task.terminal.branch.branchId),
        overflowPolicy: replaySim.trace.overflowPolicy,
        traceTruncated,
        truncatedCount
      }
    };
    task.done = true;
  };

  type ComparisonStage =
    | "REPLAYING"
    | "DIGESTING_A"
    | "DIGESTING_B"
    | "ANALYZING_STRUCTURAL"
    | "ANALYZING_OPERATIONAL"
    | "DONE";

  let stage: ComparisonStage = replayTasks.length > 0 ? "REPLAYING" : "DIGESTING_A";
  let rawTraceA: RawBranchTraceInput | null = null;
  let rawTraceB: RawBranchTraceInput | null = null;
  let digestRunnerA: IncrementalTraceDigestRunner | null = null;
  let digestRunnerB: IncrementalTraceDigestRunner | null = null;
  let traceDigestA = "";
  let traceDigestB = "";
  let divergenceScannerStructural: IncrementalDivergenceScanner | null = null;
  let divergenceScannerOperational: IncrementalDivergenceScanner | null = null;
  let firstDivergence: TraceDivergenceSummary | null = null;
  let firstOperationalDivergence: TraceDivergenceSummary | null = null;
  let cachedReport: BranchComparisonReport | null = null;

  const ensurePostReplayResources = (): void => {
    if (rawTraceA && rawTraceB && digestRunnerA && digestRunnerB) {
      return;
    }
    const taskA = replayTasks.find((t) => t.slot === "A");
    const taskB = replayTasks.find((t) => t.slot === "B");

    rawTraceA =
      taskA?.result?.rawTrace ??
      collectRawTraceForBranch({
        branch: termA.branch,
        branchManager: input.branchManager,
        traceLineage: input.traceLineage,
        ...(termA.liveSim ? { liveSim: termA.liveSim } : {})
      });
    rawTraceB =
      taskB?.result?.rawTrace ??
      collectRawTraceForBranch({
        branch: termB.branch,
        branchManager: input.branchManager,
        traceLineage: input.traceLineage,
        ...(termB.liveSim ? { liveSim: termB.liveSim } : {})
      });

    digestRunnerA = createIncrementalTraceDigestRunner({
      events: rawTraceA.events,
      overflowPolicy: rawTraceA.overflowPolicy,
      traceTruncated: rawTraceA.traceTruncated,
      truncatedCount: rawTraceA.truncatedCount
    });
    digestRunnerB = createIncrementalTraceDigestRunner({
      events: rawTraceB.events,
      overflowPolicy: rawTraceB.overflowPolicy,
      traceTruncated: rawTraceB.traceTruncated,
      truncatedCount: rawTraceB.truncatedCount
    });

    const maxTimeOption = windowMode === "SHARED_HORIZON" ? { maxTimeUs: commonHorizonUs } : {};
    divergenceScannerStructural = createIncrementalTraceDivergenceScanner({
      eventsA: rawTraceA.events,
      eventsB: rawTraceB.events,
      forkTraceSeq,
      forkTimeUs,
      ...maxTimeOption
    });
    divergenceScannerOperational = createIncrementalTraceDivergenceScanner({
      eventsA: rawTraceA.events,
      eventsB: rawTraceB.events,
      forkTraceSeq,
      forkTimeUs,
      ...maxTimeOption,
      ignoreBranchMutationMarkers: true
    });
  };

  const buildFinalReport = (): BranchComparisonReport => {
    ensurePostReplayResources();
    const traceA = rawTraceA!;
    const traceB = rawTraceB!;
    const taskA = replayTasks.find((t) => t.slot === "A");
    const taskB = replayTasks.find((t) => t.slot === "B");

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
      traceDigest: traceDigestA,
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
      traceDigest: traceDigestB,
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
        message: "Completed latency sample cap was reached; full-run percentiles (p50/p95/p99) are marked unavailable."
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

    const replication = buildReplicationComparison(
      taskA ? taskA.result?.replicationStats : termA.replicationStats,
      taskB ? taskB.result?.replicationStats : termB.replicationStats
    );
    const resilience = buildResilienceComparison(
      taskA ? taskA.result?.resilienceSummary : termA.resilienceSummary,
      taskB ? taskB.result?.resilienceSummary : termB.resilienceSummary
    );
    const consensus = buildConsensusComparison(
      taskA ? taskA.result?.consensusSummary : termA.consensusSummary,
      taskB ? taskB.result?.consensusSummary : termB.consensusSummary
    );
    if (consensus?.branchA?.anyIncompleteEvidence || consensus?.branchB?.anyIncompleteEvidence) {
      warnings.push({
        code: "CONSENSUS_EVIDENCE_INCOMPLETE",
        severity: "warning",
        message:
          "Consensus invariant verification ledger has truncated or incomplete historical evidence on at least one branch."
      });
    }
    if (
      (consensus?.branchA?.invariantViolationsTotal ?? 0) > 0 ||
      (consensus?.branchB?.invariantViolationsTotal ?? 0) > 0
    ) {
      warnings.push({
        code: "CONSENSUS_INVARIANT_VIOLATION",
        severity: "warning",
        message: `Consensus invariant violation(s) recorded (${String(consensus?.branchA?.invariantViolationsTotal ?? 0)} vs ${String(consensus?.branchB?.invariantViolationsTotal ?? 0)}).`
      });
    }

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
      ...(replication !== undefined ? { replication } : {}),
      ...(resilience !== undefined ? { resilience } : {}),
      ...(consensus !== undefined ? { consensus } : {}),
      timeSeriesOverlay: buildTimeSeriesOverlay(snapA.timeSeries, snapB.timeSeries, maxOverlayMs),
      firstDivergence,
      firstOperationalDivergence,
      tracesIdenticalPostFork: firstDivergence === null && entryA.traceDigest === entryB.traceDigest,
      warnings
    };
  };

  return {
    stepSlice(maxWallClockMs = Number.POSITIVE_INFINITY, nowMs?: () => number): ComparisonSliceResult {
      if (Number.isFinite(maxWallClockMs) && !nowMs) {
        throw new ParadoxError(
          "INVALID_STATE",
          "createBranchComparisonSession.stepSlice requires a nowMs clock function when a finite maxWallClockMs budget is provided"
        );
      }
      if (stage === "DONE") {
        cachedReport ??= buildFinalReport();
        return { done: true, progressFraction: 1, report: cachedReport };
      }

      const startMs = nowMs ? nowMs() : 0;
      const remainingMs = (): number =>
        nowMs ? Math.max(0, maxWallClockMs - (nowMs() - startMs)) : Number.POSITIVE_INFINITY;
      const budgetReached = (): boolean => Boolean(nowMs && nowMs() - startMs >= maxWallClockMs);

      if (stage === "REPLAYING") {
        let stepsInSlice = 0;
        for (const task of replayTasks) {
          if (task.done) continue;
          task.replaySim.engine.markRunning();

          while (!task.done) {
            if (nowMs && stepsInSlice > 0 && budgetReached()) {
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
                progressFraction: 0.7 * Math.min(0.99, completedSpan / Math.max(1, totalHorizonSpan))
              };
            }

            const nextTs = task.replaySim.engine.peekNextEventTimestampUs();
            if (nextTs === undefined || nextTs > task.horizonUs) {
              finalizeTask(task, true);
              stepsInSlice += 1;
              break;
            }
            const stepRes = task.replaySim.engine.step();
            stepsInSlice += 1;
            if (
              !stepRes.executed ||
              task.replaySim.engine.getRunStatus() === "COMPLETED_BY_CONDITION" ||
              task.replaySim.engine.getRunStatus().startsWith("ABORTED_") ||
              task.replaySim.engine.getRunStatus() === "FAILED_INTERNAL"
            ) {
              finalizeTask(task, false);
              break;
            }
          }
        }

        ensurePostReplayResources();
        stage = "DIGESTING_A";
        if (stepsInSlice > 0 && budgetReached()) {
          return { done: false, progressFraction: 0.7 };
        }
      }

      if (stage === "DIGESTING_A") {
        ensurePostReplayResources();
        const resA = digestRunnerA!.stepSlice(remainingMs(), nowMs);
        if (!resA.done) {
          const frac = resA.totalCount > 0 ? resA.processedCount / resA.totalCount : 0;
          return { done: false, progressFraction: 0.7 + 0.12 * frac };
        }
        traceDigestA = resA.digest!;
        stage = "DIGESTING_B";
        if (budgetReached()) {
          return { done: false, progressFraction: 0.82 };
        }
      }

      if (stage === "DIGESTING_B") {
        ensurePostReplayResources();
        const resB = digestRunnerB!.stepSlice(remainingMs(), nowMs);
        if (!resB.done) {
          const frac = resB.totalCount > 0 ? resB.processedCount / resB.totalCount : 0;
          return { done: false, progressFraction: 0.82 + 0.12 * frac };
        }
        traceDigestB = resB.digest!;
        stage = "ANALYZING_STRUCTURAL";
        if (budgetReached()) {
          return { done: false, progressFraction: 0.94 };
        }
      }

      if (stage === "ANALYZING_STRUCTURAL") {
        ensurePostReplayResources();
        const scanA = divergenceScannerStructural!.stepSlice(remainingMs(), nowMs);
        if (!scanA.done) {
          return { done: false, progressFraction: 0.94 + 0.03 * scanA.scannedFraction };
        }
        firstDivergence = scanA.result;
        stage = "ANALYZING_OPERATIONAL";
        if (budgetReached()) {
          return { done: false, progressFraction: 0.97 };
        }
      }

      if (stage === "ANALYZING_OPERATIONAL") {
        ensurePostReplayResources();
        const scanOp = divergenceScannerOperational!.stepSlice(remainingMs(), nowMs);
        if (!scanOp.done) {
          return { done: false, progressFraction: 0.97 + 0.02 * scanOp.scannedFraction };
        }
        firstOperationalDivergence = scanOp.result;
        stage = "DONE";
        if (budgetReached()) {
          return { done: false, progressFraction: 0.99 };
        }
      }

      cachedReport = buildFinalReport();
      return {
        done: true,
        progressFraction: 1,
        report: cachedReport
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
