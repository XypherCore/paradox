import {
  BranchManager,
  CheckpointManager,
  TraceLineageStore,
  captureSnapshotV2,
  createBranchComparisonSession,
  exportBranchAsExperimentV1,
  shouldTriggerAutoCheckpoint,
  verifyAndRestoreSnapshotV2,
  type AutoCheckpointPolicy,
  type BranchComparisonSession,
  type SimulationSnapshotV2
} from "@paradox/branching";
import { EventPriority, ParadoxError, asSimTimeUs, msToUs, type RunStatus, type SimTimeUs } from "@paradox/core";
import { MessageQueueComponent, type LinkTelemetrySnapshot } from "@paradox/components";
import { faultInputToExternalCommand } from "@paradox/faults";
import type { ConsensusSummaryView } from "@paradox/metrics";
import {
  RaftNodeComponent,
  ReplicatedPrimaryComponent,
  ReplicatedReplicaComponent
} from "@paradox/protocols";
import { hydrateExperiment, type ExperimentDefinitionV1, type HydratedSimulation } from "@paradox/schema";
import { TraceStore, type TraceEvent } from "@paradox/trace";
import {
  playbackSpeedToMultiplier,
  toCheckpointSummary,
  type ConsensusClusterReportView,
  type ConsensusNodeDetailSnapshot,
  type ConsensusObservedLeaderEntry,
  type ConsensusTelemetryPoint,
  type FaultTimelineMarker,
  type PlaybackSpeed,
  type ReplicationNodeDetailSnapshot,
  type ReplicationTelemetryPoint,
  type ResilienceNodeDetailSnapshot,
  type ResilienceTelemetryPoint,
  type SimulationTelemetrySnapshot,
  type WorkerCommand,
  type WorkerErrorInfo,
  type WorkerOutboundMessage
} from "../types/worker-protocol.js";
import { applyWorkerNetworkLockdown } from "./network-lockdown.js";

const NETWORK_LOCKDOWN_ACTIVE = applyWorkerNetworkLockdown();

const SLICE_BUDGET_MS = 8;
const TELEMETRY_INTERVAL_MS = 34; // <= 30 Hz UI update cadence
const MAX_PACE_WAIT_MS = 33;
const REPL_SAMPLE_INTERVAL_US = 50_000;
const MAX_REPL_SERIES_POINTS = 240;
const MAX_KV_PREVIEW_ENTRIES = 24;
const MAX_OOO_PREVIEW_ENTRIES = 16;

let baseExperiment: ExperimentDefinitionV1 | null = null;
let activeEffectiveConfig: ExperimentDefinitionV1 | null = null;
let activeBranchId = "trunk";
let hydrated: HydratedSimulation | null = null;
let playbackSpeed: PlaybackSpeed = "1x";
let runLoopTimerId: ReturnType<typeof setTimeout> | null = null;
let lastTelemetrySentAtMs = 0;
let lastSentTraceSeq = 0;
let speedAnchorWallMs = 0;
let speedAnchorSimUs = 0;

let autoCheckpointPolicy: AutoCheckpointPolicy = { mode: "OFF" };
let lastAutoTimeUs: SimTimeUs = asSimTimeUs(0);
let lastAutoEvents = 0;

let replicationSeries: ReplicationTelemetryPoint[] = [];
let lastReplicationSampleBucket = -1;
let resilienceSeries: ResilienceTelemetryPoint[] = [];
let lastResilienceSampleBucket = -1;
let consensusSeries: ConsensusTelemetryPoint[] = [];
let lastConsensusSampleBucket = -1;

let traceLineage = new TraceLineageStore();
let checkpointManager = new CheckpointManager(traceLineage);
let branchManager = new BranchManager(checkpointManager, traceLineage);

// Holds ephemeral latest snapshot per switched-out branch in worker memory so branch switches do not lose unsaved progress.
const branchLatestSnapshots = new Map<
  string,
  { readonly snapshot: SimulationSnapshotV2; readonly config: ExperimentDefinitionV1 }
>();

let activeComparison: {
  readonly requestId: string;
  readonly session: BranchComparisonSession;
  timerId: ReturnType<typeof setTimeout> | null;
} | null = null;

function postOutbound(msg: WorkerOutboundMessage): void {
  self.postMessage(msg);
}

function clearRunTimer(): void {
  if (runLoopTimerId !== null) {
    clearTimeout(runLoopTimerId);
    runLoopTimerId = null;
  }
}

function clearComparisonTask(): void {
  if (activeComparison) {
    if (activeComparison.timerId !== null) {
      clearTimeout(activeComparison.timerId);
    }
    activeComparison = null;
  }
}

function isTerminalStatus(status: RunStatus): boolean {
  return (
    status === "COMPLETED_BY_CONDITION" ||
    status === "ABORTED_LIMIT_EXCEEDED" ||
    status === "ABORTED_SAFETY_TIMEOUT" ||
    status === "ABORTED_USER_CANCEL" ||
    status === "FAILED_INTERNAL"
  );
}

function isNondeterministicAbort(status: RunStatus): boolean {
  return (
    status === "ABORTED_SAFETY_TIMEOUT" ||
    status === "ABORTED_USER_CANCEL" ||
    status === "FAILED_INTERNAL"
  );
}

function resetPaceAnchor(): void {
  speedAnchorWallMs = performance.now();
  speedAnchorSimUs = hydrated ? hydrated.engine.getVirtualTimeUs() : 0;
}

function syncAutoCountersToHydrated(): void {
  if (!hydrated) {
    lastAutoTimeUs = asSimTimeUs(0);
    lastAutoEvents = 0;
    return;
  }
  lastAutoTimeUs = hydrated.engine.getVirtualTimeUs();
  lastAutoEvents = hydrated.engine.getEventsProcessed();
}

function toWorkerErrorInfo(err: unknown): WorkerErrorInfo {
  if (err instanceof ParadoxError) {
    return {
      code: err.code,
      message: err.message,
      details: err.details
    };
  }
  if (err instanceof Error) {
    return {
      code: "UNKNOWN_ERROR",
      message: err.message
    };
  }
  return {
    code: "UNKNOWN_ERROR",
    message: String(err)
  };
}

function collectStitchedEventsForActiveBranch(): readonly TraceEvent[] {
  if (!hydrated) return [];
  const branch = branchManager.getBranch(activeBranchId);
  if (!branch) {
    return hydrated.trace.exportEvents();
  }

  const markers = branchManager.getForkBoundariesForBranch(activeBranchId);
  const materialized = traceLineage.materializeBranchTrace({
    branch,
    ancestryForkMarkers: markers
  });
  const live = hydrated.trace.exportEvents();
  if (materialized.events.length === 0) {
    return live;
  }

  const seen = new Set(materialized.events.map((e) => e.traceSeq));
  const merged = [...materialized.events];
  for (const ev of live) {
    if (!seen.has(ev.traceSeq)) {
      seen.add(ev.traceSeq);
      merged.push(ev);
    }
  }
  merged.sort((a, b) => a.traceSeq - b.traceSeq);
  return merged;
}

function collectTraceDelta(includeFullStitched: boolean): {
  readonly delta: readonly TraceEvent[];
  readonly totalSize: number;
} {
  if (!hydrated) return { delta: [], totalSize: 0 };

  if (includeFullStitched) {
    const allStitched = collectStitchedEventsForActiveBranch();
    const tail = allStitched[allStitched.length - 1];
    lastSentTraceSeq = tail ? tail.traceSeq : hydrated.trace.getAnchor().nextTraceSeq - 1;
    return { delta: allStitched, totalSize: allStitched.length };
  }

  const allLive = hydrated.trace.getAll();
  const branch = branchManager.getBranch(activeBranchId);
  let ancestorCount = 0;
  if (branch) {
    for (const segId of branch.ancestorTraceSegmentIds) {
      ancestorCount += traceLineage.getSegment(segId)?.events.length ?? 0;
    }
    for (const segId of branch.branchTraceSegmentIds) {
      ancestorCount += traceLineage.getSegment(segId)?.events.length ?? 0;
    }
  }

  if (allLive.length === 0) {
    return { delta: [], totalSize: ancestorCount };
  }

  let splitIdx = allLive.length;
  while (splitIdx > 0 && allLive[splitIdx - 1]!.traceSeq > lastSentTraceSeq) {
    splitIdx -= 1;
  }
  if (splitIdx === allLive.length) {
    return { delta: [], totalSize: Math.max(hydrated.trace.size, ancestorCount + allLive.length) };
  }
  const delta = allLive.slice(splitIdx);
  const tail = delta[delta.length - 1];
  if (tail) {
    lastSentTraceSeq = tail.traceSeq;
  }
  return { delta, totalSize: Math.max(hydrated.trace.size, ancestorCount) };
}

function collectFaultMarkers(): readonly FaultTimelineMarker[] {
  const cfg = activeEffectiveConfig ?? baseExperiment;
  if (!cfg || !hydrated) return [];
  const markers: FaultTimelineMarker[] = [];

  for (const fault of cfg.faults) {
    markers.push({
      id: fault.id,
      timestampUs: msToUs(fault.atTimeMs),
      faultType: fault.type,
      targetId: fault.targetId,
      direction: "direction" in fault ? fault.direction : undefined,
      source: "SCHEDULED"
    });
  }

  for (const cmd of hydrated.engine.getRecordedCommands()) {
    const dir = cmd.action.params.direction;
    markers.push({
      id: `cmd-${String(cmd.commandSeq)}`,
      timestampUs: cmd.atTimeUs,
      faultType: cmd.action.kind,
      targetId: cmd.action.targetId,
      direction: typeof dir === "string" ? dir : undefined,
      source: "LIVE_COMMAND"
    });
  }

  markers.sort((a, b) => a.timestampUs - b.timestampUs || a.id.localeCompare(b.id));
  return markers;
}

function resetReplicationOnlySeries(): void {
  replicationSeries = [];
  lastReplicationSampleBucket = -1;
}

function resetResilienceOnlySeries(): void {
  resilienceSeries = [];
  lastResilienceSampleBucket = -1;
}

function resetConsensusOnlySeries(): void {
  consensusSeries = [];
  lastConsensusSampleBucket = -1;
}

function resetReplicationTelemetrySeries(): void {
  resetReplicationOnlySeries();
  resetResilienceOnlySeries();
  resetConsensusOnlySeries();
}

function sampleConsensusTelemetrySeries(
  consensusSummary: ConsensusSummaryView | undefined,
  virtualTimeUs: SimTimeUs,
  status: RunStatus
): void {
  if (!hydrated?.consensusMonitor || !consensusSummary) {
    resetConsensusOnlySeries();
    return;
  }

  const bucket = Math.floor(virtualTimeUs / REPL_SAMPLE_INTERVAL_US);
  if (consensusSeries.length > 0 && bucket <= lastConsensusSampleBucket && !isTerminalStatus(status)) {
    return;
  }

  const point: ConsensusTelemetryPoint = {
    timestampUs: virtualTimeUs,
    maxTermObserved: consensusSummary.maxTermObserved,
    electionsStarted: consensusSummary.electionsStarted,
    electionWins: consensusSummary.electionWins,
    leaderCountCurrent: consensusSummary.leaderCountCurrent,
    maxCommitIndex: consensusSummary.maxCommitIndex,
    maxLastApplied: consensusSummary.maxLastApplied,
    committedEntriesTotal: consensusSummary.committedEntriesTotal,
    appliedClientOpsTotal: consensusSummary.appliedClientOpsTotal,
    diskIoErrors: consensusSummary.diskIoErrors,
    invariantViolationsTotal: consensusSummary.invariantViolationsTotal
  };

  lastConsensusSampleBucket = bucket;
  const lastPoint = consensusSeries[consensusSeries.length - 1];
  if (lastPoint && lastPoint.timestampUs === virtualTimeUs) {
    consensusSeries[consensusSeries.length - 1] = point;
  } else {
    consensusSeries.push(point);
    if (consensusSeries.length > MAX_REPL_SERIES_POINTS) {
      consensusSeries.splice(0, consensusSeries.length - MAX_REPL_SERIES_POINTS);
    }
  }
}

function undirectedLinkKey(a: string, b: string): string {
  return a < b ? `${a}\u0000${b}` : `${b}\u0000${a}`;
}

function collectConsensusDetailsAndClusters(linkTelemetry: readonly LinkTelemetrySnapshot[]): {
  readonly consensusNodeDetails: Readonly<Record<string, ConsensusNodeDetailSnapshot>>;
  readonly consensusClusters: readonly ConsensusClusterReportView[];
} {
  if (!hydrated?.consensusMonitor) {
    return { consensusNodeDetails: {}, consensusClusters: [] };
  }

  const connectedPairs = new Set<string>();
  for (const link of linkTelemetry) {
    if (link.forward.connectivity !== "DISCONNECTED" && link.reverse.connectivity !== "DISCONNECTED") {
      connectedPairs.add(undirectedLinkKey(link.sourceId, link.targetId));
    }
  }

  const details: Record<string, ConsensusNodeDetailSnapshot> = {};
  const byCluster = new Map<string, ConsensusNodeDetailSnapshot[]>();
  for (const comp of hydrated.nodes.values()) {
    if (!(comp instanceof RaftNodeComponent)) {
      continue;
    }
    const insp = comp.getConsensusInspection(MAX_KV_PREVIEW_ENTRIES);
    const reachablePeerIds = insp.clusterNodeIds.filter(
      (peerId) => peerId !== comp.id && connectedPairs.has(undirectedLinkKey(comp.id, peerId))
    );
    const fullDetail: ConsensusNodeDetailSnapshot = {
      ...insp,
      reachablePeerIds
    };
    details[comp.id] = fullDetail;
    const cKey = `${insp.clusterId}\u0000${insp.branchId}`;
    const list = byCluster.get(cKey) ?? [];
    list.push(fullDetail);
    byCluster.set(cKey, list);
  }

  const clusters: ConsensusClusterReportView[] = [];
  for (const members of byCluster.values()) {
    if (members.length === 0) continue;
    members.sort((a, b) => a.nodeId.localeCompare(b.nodeId));
    const sample = members[0]!;
    let maxTerm = 0;
    for (const m of members) {
      if (m.currentTerm > maxTerm) maxTerm = m.currentTerm;
    }
    const observedLeaders: ConsensusObservedLeaderEntry[] = members
      .filter((m) => m.availability === "HEALTHY" && m.role === "LEADER")
      .sort((a, b) => b.currentTerm - a.currentTerm || a.nodeId.localeCompare(b.nodeId))
      .map((leader) => ({
        nodeId: leader.nodeId,
        term: leader.currentTerm,
        reachablePeersCount: leader.reachablePeerIds.length,
        clusterSize: leader.clusterNodeIds.length,
        quorumSize: leader.quorumSize,
        staleRelativeToMaxTerm: leader.currentTerm < maxTerm
      }));

    const invariantReport = hydrated.consensusMonitor.getLedgerReport(sample.clusterId, sample.branchId);
    clusters.push({
      clusterId: sample.clusterId,
      branchId: sample.branchId,
      memberIds: [...sample.clusterNodeIds],
      quorumSize: sample.quorumSize,
      observedLeaders,
      invariantReport
    });
  }
  clusters.sort((a, b) => a.clusterId.localeCompare(b.clusterId));

  return {
    consensusNodeDetails: details,
    consensusClusters: clusters
  };
}

function sampleResilienceTelemetrySeries(nodeTelemetry?: ReturnType<HydratedSimulation["getNodeTelemetry"]>): void {
  if (!hydrated?.resilienceMonitor) {
    resetResilienceOnlySeries();
    return;
  }

  const virtualTimeUs = hydrated.engine.getVirtualTimeUs();
  const status = hydrated.engine.getRunStatus();
  const bucket = Math.floor(virtualTimeUs / REPL_SAMPLE_INTERVAL_US);
  if (resilienceSeries.length > 0 && bucket <= lastResilienceSampleBucket && !isTerminalStatus(status)) {
    return;
  }

  const nodesTel = nodeTelemetry ?? hydrated.getNodeTelemetry();
  let queueDepthTotal = 0;
  for (const nt of nodesTel) {
    if (nt.kind === "message_queue") {
      queueDepthTotal += nt.queueDepth;
    }
  }

  const summary = hydrated.resilienceMonitor.getSummary();
  const point: ResilienceTelemetryPoint = {
    timestampUs: virtualTimeUs,
    totalTransportAttempts: summary.totalTransportAttempts,
    retryAttemptsSent: summary.retryAttemptsSent,
    rateLimitRejected: summary.rateLimitRejected,
    circuitBreakerRejections: summary.circuitBreakerRejections,
    dlqMovedTotal: summary.dlqMovedTotal,
    queueDepthTotal,
    clockSkewAnomalies: summary.clockSkewAnomalies,
    diskIoErrors: summary.diskIoErrors
  };

  lastResilienceSampleBucket = bucket;
  const lastPoint = resilienceSeries[resilienceSeries.length - 1];
  if (lastPoint && lastPoint.timestampUs === virtualTimeUs) {
    resilienceSeries[resilienceSeries.length - 1] = point;
  } else {
    resilienceSeries.push(point);
    if (resilienceSeries.length > MAX_REPL_SERIES_POINTS) {
      resilienceSeries.splice(0, resilienceSeries.length - MAX_REPL_SERIES_POINTS);
    }
  }
}

function collectResilienceNodeDetails(): Readonly<Record<string, ResilienceNodeDetailSnapshot>> {
  if (!hydrated?.resilienceMonitor) {
    return {};
  }
  const details: Record<string, ResilienceNodeDetailSnapshot> = {};
  for (const comp of hydrated.nodes.values()) {
    if (comp instanceof MessageQueueComponent) {
      const insp = comp.getQueueInspection(MAX_KV_PREVIEW_ENTRIES);
      details[comp.id] = {
        kind: "message_queue",
        queueDepth: insp.queueDepth,
        inFlightCount: insp.inFlightCount,
        dlqDepth: insp.dlqDepth,
        backpressureActive: insp.backpressureActive,
        dlqDroppedCount: insp.dlqDroppedCount,
        messagesLostOnCrash: insp.messagesLostOnCrash,
        queuedPreview: insp.queuedPreview,
        dlqPreview: insp.dlqPreview
      };
    }
  }
  return details;
}

function sampleReplicationTelemetrySeries(nodeTelemetry?: ReturnType<HydratedSimulation["getNodeTelemetry"]>): void {
  if (!hydrated?.replicationMonitor) {
    resetReplicationOnlySeries();
    return;
  }

  const virtualTimeUs = hydrated.engine.getVirtualTimeUs();
  const status = hydrated.engine.getRunStatus();
  const bucket = Math.floor(virtualTimeUs / REPL_SAMPLE_INTERVAL_US);
  if (
    replicationSeries.length > 0 &&
    bucket <= lastReplicationSampleBucket &&
    !isTerminalStatus(status)
  ) {
    return;
  }

  const nodesTel = nodeTelemetry ?? hydrated.getNodeTelemetry();
  let maxLagEntries = 0;
  for (const nt of nodesTel) {
    if (nt.kind === "replicated_primary" && nt.extra && typeof nt.extra.maxLagEntries === "number") {
      maxLagEntries = Math.max(maxLagEntries, nt.extra.maxLagEntries);
    }
  }

  const summary = hydrated.replicationMonitor.getSummary();
  const totalViolations =
    summary.enforcedViolations.readYourWrites +
    summary.enforcedViolations.monotonicReads +
    summary.enforcedViolations.primaryLocalRead +
    summary.enforcedViolations.consistentPrefix;

  const point: ReplicationTelemetryPoint = {
    timestampUs: virtualTimeUs,
    maxLagEntries,
    totalViolations,
    expectedStaleReads: summary.expectedStaleReads,
    ackedWritesLost: summary.ackedWritesLost
  };

  lastReplicationSampleBucket = bucket;
  const lastPoint = replicationSeries[replicationSeries.length - 1];
  if (lastPoint && lastPoint.timestampUs === virtualTimeUs) {
    replicationSeries[replicationSeries.length - 1] = point;
  } else {
    replicationSeries.push(point);
    if (replicationSeries.length > MAX_REPL_SERIES_POINTS) {
      replicationSeries.splice(0, replicationSeries.length - MAX_REPL_SERIES_POINTS);
    }
  }
}

function collectReplicationNodeDetails(): Readonly<Record<string, ReplicationNodeDetailSnapshot>> {
  if (!hydrated?.replicationMonitor) {
    return {};
  }
  const details: Record<string, ReplicationNodeDetailSnapshot> = {};
  for (const comp of hydrated.nodes.values()) {
    if (comp instanceof ReplicatedPrimaryComponent) {
      const snap = comp.snapshot();
      const sortedKeys = Object.keys(snap.kv).sort();
      details[comp.id] = {
        kind: "replicated_primary",
        kvEntries: sortedKeys.slice(0, MAX_KV_PREVIEW_ENTRIES).map((k) => snap.kv[k]!),
        totalKvKeys: sortedKeys.length,
        outOfOrderEntries: [],
        outOfOrderCount: 0
      };
    } else if (comp instanceof ReplicatedReplicaComponent) {
      const snap = comp.snapshot();
      const sortedKeys = Object.keys(snap.kv).sort();
      details[comp.id] = {
        kind: "replicated_replica",
        kvEntries: sortedKeys.slice(0, MAX_KV_PREVIEW_ENTRIES).map((k) => snap.kv[k]!),
        totalKvKeys: sortedKeys.length,
        outOfOrderEntries: snap.outOfOrderBuffer.slice(0, MAX_OOO_PREVIEW_ENTRIES).map(([_lsn, entry]) => ({
          epoch: entry.epoch,
          lsn: entry.lsn,
          key: entry.key,
          value: entry.value
        })),
        outOfOrderCount: snap.outOfOrderBuffer.length
      };
    }
  }
  return details;
}

function emitTelemetry(options: {
  readonly immediate: boolean;
  readonly traceReset?: boolean;
  readonly error?: WorkerErrorInfo;
}): void {
  if (!hydrated) return;

  const { engine, trace, metrics } = hydrated;
  const runStatus = engine.getRunStatus();
  const virtualTimeUs = engine.getVirtualTimeUs();
  const shouldIncludeHash = runStatus === "PAUSED" || isTerminalStatus(runStatus);
  const lastErr = options.error ?? (engine.getLastError() ? toWorkerErrorInfo(engine.getLastError()) : undefined);
  const expId = baseExperiment?.metadata.id;
  const { delta, totalSize } = collectTraceDelta(Boolean(options.traceReset));
  const nodeTelemetry = hydrated.getNodeTelemetry();
  const linkTelemetry = hydrated.getLinkTelemetry();
  const metricsSummary = metrics.getSummary(virtualTimeUs);
  sampleReplicationTelemetrySeries(nodeTelemetry);
  sampleResilienceTelemetrySeries(nodeTelemetry);
  sampleConsensusTelemetrySeries(metricsSummary.consensus, virtualTimeUs, runStatus);
  const { consensusNodeDetails, consensusClusters } = collectConsensusDetailsAndClusters(linkTelemetry);

  const snapshot: SimulationTelemetrySnapshot = {
    runStatus,
    virtualTimeUs,
    eventsProcessed: engine.getEventsProcessed(),
    pendingEventsCount: engine.getPendingEventsCount(),
    recordedCommands: engine.getRecordedCommands(),
    nodeTelemetry,
    linkTelemetry,
    metrics: metricsSummary,
    replicationSummary: hydrated.replicationMonitor?.getSummary() ?? null,
    replicationTimeSeries: hydrated.replicationMonitor ? [...replicationSeries] : [],
    replicationNodeDetails: collectReplicationNodeDetails(),
    resilienceSummary: hydrated.resilienceMonitor?.getSummary() ?? null,
    resilienceTimeSeries: hydrated.resilienceMonitor ? [...resilienceSeries] : [],
    resilienceNodeDetails: collectResilienceNodeDetails(),
    consensusSummary: metricsSummary.consensus ?? null,
    consensusTimeSeries: hydrated.consensusMonitor ? [...consensusSeries] : [],
    consensusNodeDetails,
    consensusClusters,
    faultMarkers: collectFaultMarkers(),
    traceDelta: delta,
    traceReset: Boolean(options.traceReset),
    traceTotalSize: totalSize,
    traceMaxEvents: trace.maxTraceEvents,
    traceTruncated: trace.isTruncated,
    traceEvictedCount: trace.evictedCount,
    canonicalStateHash: shouldIncludeHash ? engine.getCanonicalStateHash() : undefined,
    error: lastErr,
    networkLockdownActive: NETWORK_LOCKDOWN_ACTIVE,
    activeBranchId,
    activeEffectiveConfig: activeEffectiveConfig ? structuredClone(activeEffectiveConfig) : null,
    autoCheckpointPolicy,
    checkpoints: checkpointManager.listCheckpoints(expId).map((c) => toCheckpointSummary(c)),
    branches: branchManager.listBranches(expId),
    forkBoundaries: branchManager.getForkBoundariesForBranch(activeBranchId)
  };

  lastTelemetrySentAtMs = performance.now();
  postOutbound({
    type: "TELEMETRY",
    immediate: options.immediate,
    snapshot
  });
}

function maybeTriggerAutoCheckpoint(options: { readonly pendingLiveFault?: boolean } = {}): void {
  if (autoCheckpointPolicy.mode === "OFF" || !hydrated || !activeEffectiveConfig) {
    return;
  }
  const status = hydrated.engine.getRunStatus();
  if (status === "IDLE" || isNondeterministicAbort(status)) {
    return;
  }

  const nextEv = hydrated.engine.peekNextEventSummary();
  const evalTimeUs =
    autoCheckpointPolicy.mode === "INTERVAL_TIME" && nextEv
      ? nextEv.timestampUs
      : hydrated.engine.getVirtualTimeUs();

  const shouldCapture = shouldTriggerAutoCheckpoint({
    policy: autoCheckpointPolicy,
    virtualTimeUs: evalTimeUs,
    eventsProcessed: hydrated.engine.getEventsProcessed(),
    lastAutoTimeUs,
    lastAutoEvents,
    nextEventIsFault: nextEv?.priority === EventPriority.SYSTEM_FAULT,
    ...(options.pendingLiveFault !== undefined ? { pendingLiveFault: options.pendingLiveFault } : {})
  });

  if (!shouldCapture) {
    return;
  }

  const nowVirtualUs = hydrated.engine.getVirtualTimeUs();
  const eventsCount = hydrated.engine.getEventsProcessed();
  const label = options.pendingLiveFault
    ? `Pre-live-fault @ ${String(Math.round(nowVirtualUs / 1000))}ms`
    : autoCheckpointPolicy.mode === "ON_FAULT_INJECTION"
      ? `Pre-fault @ ${String(Math.round(nowVirtualUs / 1000))}ms`
      : `Auto @ ${String(Math.round(nowVirtualUs / 1000))}ms`;

  branchManager.recordCheckpointOnBranch({
    sim: hydrated,
    effectiveConfig: activeEffectiveConfig,
    branchId: activeBranchId,
    kind: "AUTO",
    label,
    pinned: false,
    createdAtIso: new Date().toISOString()
  });

  lastAutoTimeUs = nowVirtualUs;
  lastAutoEvents = eventsCount;
}

function scheduleRunTick(delayMs: number): void {
  clearRunTimer();
  runLoopTimerId = setTimeout(executeRunTick, delayMs);
}

function executeRunTick(): void {
  runLoopTimerId = null;
  if (!hydrated) return;

  const engine = hydrated.engine;
  if (engine.getRunStatus() !== "RUNNING") {
    emitTelemetry({ immediate: true });
    return;
  }

  const multiplier = playbackSpeedToMultiplier(playbackSpeed);
  let capturedError: WorkerErrorInfo | undefined;
  let targetVirtualUs = Number.POSITIVE_INFINITY;

  try {
    if (!Number.isFinite(multiplier) && autoCheckpointPolicy.mode === "OFF") {
      engine.stepBatch({
        maxWallClockMs: SLICE_BUDGET_MS,
        nowMs: () => performance.now()
      });
    } else {
      const sliceStartMs = performance.now();
      if (Number.isFinite(multiplier)) {
        targetVirtualUs = speedAnchorSimUs + (sliceStartMs - speedAnchorWallMs) * multiplier * 1000;
      }
      let stepsInSlice = 0;

      while (
        engine.getRunStatus() === "RUNNING" &&
        (!Number.isFinite(targetVirtualUs) || engine.getVirtualTimeUs() <= targetVirtualUs)
      ) {
        if (stepsInSlice > 0 && performance.now() - sliceStartMs >= SLICE_BUDGET_MS) {
          break;
        }
        maybeTriggerAutoCheckpoint();
        const res = engine.step();
        stepsInSlice += 1;
        sampleReplicationTelemetrySeries();
        sampleResilienceTelemetrySeries();
        if (!res.executed) {
          break;
        }
      }
    }
  } catch (err) {
    capturedError = toWorkerErrorInfo(err);
  }

  const statusAfter = engine.getRunStatus();
  if (capturedError || statusAfter !== "RUNNING") {
    if (hydrated && baseExperiment) {
      branchManager.syncBranchProgress(activeBranchId, hydrated);
    }
    emitTelemetry({
      immediate: true,
      ...(capturedError !== undefined ? { error: capturedError } : {})
    });
    return;
  }

  const nowMs = performance.now();
  if (nowMs - lastTelemetrySentAtMs >= TELEMETRY_INTERVAL_MS) {
    emitTelemetry({ immediate: false });
  }

  let nextDelayMs = 0;
  if (Number.isFinite(multiplier)) {
    const currentSimUs = engine.getVirtualTimeUs();
    if (currentSimUs > targetVirtualUs) {
      const rawWaitMs = (currentSimUs - targetVirtualUs) / (1000 * multiplier);
      nextDelayMs = Math.min(MAX_PACE_WAIT_MS, Math.max(1, Math.ceil(rawWaitMs)));
    }
  }

  scheduleRunTick(nextDelayMs);
}

function handleInit(requestId: string, experiment: ExperimentDefinitionV1): void {
  clearRunTimer();
  clearComparisonTask();
  lastSentTraceSeq = 0;
  branchLatestSnapshots.clear();

  traceLineage = new TraceLineageStore();
  checkpointManager = new CheckpointManager(traceLineage);
  branchManager = new BranchManager(checkpointManager, traceLineage);

  const { trunk, sim } = branchManager.initTrunkWorkspace(experiment);
  baseExperiment = sim.experiment;
  activeEffectiveConfig = sim.experiment;
  activeBranchId = trunk.branchId;
  hydrated = sim;
  resetReplicationTelemetrySeries();

  syncAutoCountersToHydrated();
  resetPaceAnchor();
  emitTelemetry({ immediate: true, traceReset: true });
  postOutbound({ type: "ACK", requestId });
}

function handleRun(requestId: string, speed: PlaybackSpeed): void {
  if (!hydrated) {
    postOutbound({
      type: "ERROR",
      requestId,
      error: { code: "INVALID_STATE", message: "Simulation worker is not initialized." }
    });
    return;
  }

  clearRunTimer();
  playbackSpeed = speed;
  hydrated.engine.markRunning();
  resetPaceAnchor();
  postOutbound({ type: "ACK", requestId });

  if (hydrated.engine.getRunStatus() !== "RUNNING") {
    branchManager.syncBranchProgress(activeBranchId, hydrated);
    emitTelemetry({ immediate: true });
    return;
  }
  scheduleRunTick(0);
}

function handlePause(requestId: string): void {
  if (!hydrated) {
    postOutbound({
      type: "ERROR",
      requestId,
      error: { code: "INVALID_STATE", message: "Simulation worker is not initialized." }
    });
    return;
  }

  clearRunTimer();
  hydrated.engine.pause();
  branchManager.syncBranchProgress(activeBranchId, hydrated);
  emitTelemetry({ immediate: true });
  postOutbound({ type: "ACK", requestId });
}

function handleStep(requestId: string): void {
  if (!hydrated) {
    postOutbound({
      type: "ERROR",
      requestId,
      error: { code: "INVALID_STATE", message: "Simulation worker is not initialized." }
    });
    return;
  }

  clearRunTimer();
  if (hydrated.engine.getRunStatus() === "IDLE") {
    hydrated.engine.initialize();
  }
  if (hydrated.engine.getRunStatus() === "RUNNING") {
    hydrated.engine.pause();
  }

  let stepError: WorkerErrorInfo | undefined;
  try {
    maybeTriggerAutoCheckpoint();
    hydrated.engine.step();
    branchManager.syncBranchProgress(activeBranchId, hydrated);
  } catch (err) {
    stepError = toWorkerErrorInfo(err);
  }

  emitTelemetry({
    immediate: true,
    ...(stepError !== undefined ? { error: stepError } : {})
  });
  postOutbound({ type: "ACK", requestId });
}

function handleSetSpeed(requestId: string, speed: PlaybackSpeed): void {
  playbackSpeed = speed;
  resetPaceAnchor();
  postOutbound({ type: "ACK", requestId });

  if (hydrated && hydrated.engine.getRunStatus() === "RUNNING") {
    scheduleRunTick(0);
  }
}

function handleInjectFault(requestId: string, cmd: Extract<WorkerCommand, { type: "INJECT_FAULT" }>): void {
  if (!hydrated) {
    postOutbound({
      type: "ERROR",
      requestId,
      error: { code: "INVALID_STATE", message: "Simulation worker is not initialized." }
    });
    return;
  }

  const engine = hydrated.engine;
  if (isTerminalStatus(engine.getRunStatus())) {
    postOutbound({
      type: "ERROR",
      requestId,
      error: {
        code: "INVALID_STATE",
        message: `Cannot inject live fault in terminal state ${engine.getRunStatus()}`
      }
    });
    return;
  }

  let faultErr: WorkerErrorInfo | undefined;
  try {
    if (engine.getRunStatus() === "IDLE") {
      engine.initialize();
    }
    maybeTriggerAutoCheckpoint({ pendingLiveFault: true });
    const action = faultInputToExternalCommand(cmd.fault);
    engine.enqueueLiveCommand(action);

    if (engine.getRunStatus() === "PAUSED") {
      engine.step();
    }
    branchManager.syncBranchProgress(activeBranchId, hydrated);
  } catch (err) {
    faultErr = toWorkerErrorInfo(err);
  }

  if (faultErr) {
    postOutbound({ type: "ERROR", requestId, error: faultErr });
    emitTelemetry({ immediate: true, error: faultErr });
    return;
  }

  emitTelemetry({ immediate: true });
  postOutbound({ type: "ACK", requestId });
}

function handleReset(requestId: string): void {
  if (!baseExperiment) {
    postOutbound({
      type: "ERROR",
      requestId,
      error: { code: "INVALID_STATE", message: "No experiment loaded to reset." }
    });
    return;
  }

  clearRunTimer();
  clearComparisonTask();
  lastSentTraceSeq = 0;
  branchLatestSnapshots.clear();

  traceLineage = new TraceLineageStore();
  checkpointManager = new CheckpointManager(traceLineage);
  branchManager = new BranchManager(checkpointManager, traceLineage);

  const { trunk, sim } = branchManager.initTrunkWorkspace(baseExperiment);
  activeBranchId = trunk.branchId;
  activeEffectiveConfig = sim.experiment;
  hydrated = sim;
  resetReplicationTelemetrySeries();

  syncAutoCountersToHydrated();
  resetPaceAnchor();
  emitTelemetry({ immediate: true, traceReset: true });
  postOutbound({ type: "ACK", requestId });
}

function buildCombinedTraceStore(): TraceStore | null {
  if (!hydrated) return null;
  const branch = branchManager.getBranch(activeBranchId);
  if (!branch || (branch.ancestorTraceSegmentIds.length === 0 && branch.branchTraceSegmentIds.length === 0)) {
    return hydrated.trace;
  }

  const stitched = collectStitchedEventsForActiveBranch();
  const rawTrace = traceLineage.collectRawBranchTrace({
    branch,
    ancestryForkMarkers: [],
    liveTailTraceStore: hydrated.trace
  });
  const anchor = hydrated.trace.getAnchor();
  const transient = new TraceStore({
    maxTraceEvents: Math.max(hydrated.trace.maxTraceEvents, stitched.length + 1),
    overflowPolicy: rawTrace.overflowPolicy
  });
  transient.restore({
    maxTraceEvents: Math.max(hydrated.trace.maxTraceEvents, stitched.length + 1),
    overflowPolicy: rawTrace.overflowPolicy,
    nextTraceSeq: anchor.nextTraceSeq,
    traceTruncated: rawTrace.traceTruncated || hydrated.trace.isTruncated,
    truncatedCount: Math.max(rawTrace.truncatedCount, hydrated.trace.evictedCount),
    events: stitched
  });
  return transient;
}

function handleQueryTrace(cmd: Extract<WorkerCommand, { type: "QUERY_TRACE" }>): void {
  const store = buildCombinedTraceStore();
  if (!store || !hydrated) {
    postOutbound({
      type: "TRACE_QUERY_RESULT",
      requestId: cmd.requestId,
      totalMatched: 0,
      events: [],
      traceTruncated: false,
      evictedCount: 0
    });
    return;
  }

  const matched = store.query(cmd.filter);
  const offset = Math.max(0, cmd.offset ?? 0);
  const limit = cmd.limit !== undefined && cmd.limit > 0 ? cmd.limit : matched.length;
  const slice = matched.slice(offset, offset + limit);

  postOutbound({
    type: "TRACE_QUERY_RESULT",
    requestId: cmd.requestId,
    totalMatched: matched.length,
    events: slice,
    traceTruncated: hydrated.trace.isTruncated,
    evictedCount: hydrated.trace.evictedCount
  });
}

function handleGetCausalChain(cmd: Extract<WorkerCommand, { type: "GET_CAUSAL_CHAIN" }>): void {
  const store = buildCombinedTraceStore();
  if (!store) {
    postOutbound({
      type: "CAUSAL_CHAIN_RESULT",
      requestId: cmd.requestId,
      targetEvent: null,
      ancestors: [],
      descendants: []
    });
    return;
  }

  const targetEvent = store.getById(cmd.traceId) ?? null;
  const ancestors = targetEvent ? store.getCausalAncestors(cmd.traceId) : [];
  const descendants = targetEvent ? store.getCausalDescendants(cmd.traceId) : [];

  postOutbound({
    type: "CAUSAL_CHAIN_RESULT",
    requestId: cmd.requestId,
    targetEvent,
    ancestors,
    descendants
  });
}

function saveOutgoingBranchState(): void {
  if (!hydrated || !baseExperiment || !activeEffectiveConfig) {
    return;
  }
  const branch = branchManager.getBranch(activeBranchId);
  if (!branch) return;

  branchManager.syncBranchProgress(activeBranchId, hydrated);
  if (!isNondeterministicAbort(hydrated.engine.getRunStatus())) {
    const updatedBranch = branchManager.getBranch(activeBranchId)!;
    const allMutations = branchManager.collectAncestryMutations(activeBranchId);
    const cap = captureSnapshotV2({
      sim: hydrated,
      effectiveConfig: activeEffectiveConfig,
      experimentId: baseExperiment.metadata.id,
      branchId: activeBranchId,
      parentCheckpointId: updatedBranch.headCheckpointId ?? updatedBranch.forkCheckpointId,
      branchMutationsApplied: allMutations
    });
    branchLatestSnapshots.set(activeBranchId, {
      snapshot: cap.snapshot,
      config: activeEffectiveConfig
    });
  }
}

function restoreBranchIntoWorker(targetBranchId: string): void {
  if (!baseExperiment) {
    throw new ParadoxError("INVALID_STATE", "No active experiment loaded");
  }
  const target = branchManager.getBranch(targetBranchId);
  if (!target) {
    throw new ParadoxError("INVALID_STATE", `Branch "${targetBranchId}" not found`);
  }

  const cached = branchLatestSnapshots.get(targetBranchId);
  if (cached) {
    const restoredSim = verifyAndRestoreSnapshotV2(cached.snapshot);
    hydrated = restoredSim;
    activeEffectiveConfig = restoredSim.experiment;
  } else if (target.headCheckpointId) {
    const restored = checkpointManager.restoreCheckpoint(target.headCheckpointId);
    hydrated = restored.sim;
    activeEffectiveConfig = restored.sim.experiment;
  } else if (targetBranchId === "trunk") {
    hydrated = hydrateExperiment(baseExperiment);
    activeEffectiveConfig = hydrated.experiment;
  } else {
    throw new ParadoxError("INVALID_STATE", `Branch "${targetBranchId}" has no restorable checkpoint`);
  }

  if (hydrated.engine.getRunStatus() === "RUNNING") {
    hydrated.engine.pause();
  }
  activeBranchId = targetBranchId;
  lastSentTraceSeq = 0;
  resetReplicationTelemetrySeries();
  syncAutoCountersToHydrated();
  resetPaceAnchor();
}

function handleSetAutoPolicy(
  requestId: string,
  policy: AutoCheckpointPolicy
): void {
  autoCheckpointPolicy = policy;
  syncAutoCountersToHydrated();
  emitTelemetry({ immediate: true });
  postOutbound({ type: "ACK", requestId });
}

function handleCaptureCheckpoint(
  requestId: string,
  cmd: Extract<WorkerCommand, { type: "CAPTURE_CHECKPOINT" }>
): void {
  if (!hydrated || !activeEffectiveConfig) {
    postOutbound({
      type: "ERROR",
      requestId,
      error: { code: "INVALID_STATE", message: "Simulation worker is not initialized." }
    });
    return;
  }
  clearRunTimer();
  if (hydrated.engine.getRunStatus() === "RUNNING") {
    hydrated.engine.pause();
  }
  if (hydrated.engine.getRunStatus() === "IDLE") {
    hydrated.engine.initialize();
  }

  const ckpt = branchManager.recordCheckpointOnBranch({
    sim: hydrated,
    effectiveConfig: activeEffectiveConfig,
    branchId: activeBranchId,
    kind: "MANUAL",
    ...(cmd.label !== undefined ? { label: cmd.label } : {}),
    pinned: cmd.pinned ?? true,
    createdAtIso: cmd.createdAtIso ?? new Date().toISOString()
  });
  branchLatestSnapshots.delete(activeBranchId);

  emitTelemetry({ immediate: true });
  postOutbound({
    type: "CHECKPOINT_CAPTURED",
    requestId,
    checkpoint: toCheckpointSummary(ckpt)
  });
}

function handleSetCheckpointPinned(
  requestId: string,
  cmd: Extract<WorkerCommand, { type: "SET_CHECKPOINT_PINNED" }>
): void {
  checkpointManager.setPinned(cmd.checkpointId, cmd.pinned);
  emitTelemetry({ immediate: true });
  postOutbound({ type: "ACK", requestId });
}

function handleDeleteCheckpoint(
  requestId: string,
  cmd: Extract<WorkerCommand, { type: "DELETE_CHECKPOINT" }>
): void {
  const res = branchManager.deleteCheckpointWithCascade(cmd.checkpointId, {
    ...(cmd.cascade !== undefined ? { cascade: cmd.cascade } : {})
  });
  if (res.deletedBranchIds.includes(activeBranchId)) {
    restoreBranchIntoWorker("trunk");
  }
  emitTelemetry({ immediate: true, traceReset: res.deletedBranchIds.includes(activeBranchId) });
  postOutbound({ type: "ACK", requestId });
}

function handleRestoreCheckpoint(requestId: string, checkpointId: string): void {
  clearRunTimer();
  clearComparisonTask();
  const { checkpoint, sim } = checkpointManager.restoreCheckpoint(checkpointId);
  if (sim.engine.getRunStatus() === "RUNNING") {
    sim.engine.pause();
  }
  hydrated = sim;
  activeEffectiveConfig = sim.experiment;
  activeBranchId = checkpoint.branchId;
  branchLatestSnapshots.delete(checkpoint.branchId);
  lastSentTraceSeq = 0;
  resetReplicationTelemetrySeries();

  syncAutoCountersToHydrated();
  resetPaceAnchor();
  emitTelemetry({ immediate: true, traceReset: true });
  postOutbound({ type: "ACK", requestId });
}

function handleForkAndMutate(
  requestId: string,
  cmd: Extract<WorkerCommand, { type: "FORK_AND_MUTATE_BRANCH" }>
): void {
  clearRunTimer();
  clearComparisonTask();
  if (hydrated && baseExperiment) {
    saveOutgoingBranchState();
  }

  const forked = branchManager.forkBranch({
    parentCheckpointId: cmd.parentCheckpointId,
    name: cmd.name,
    mutations: cmd.mutations,
    nowIso: cmd.nowIso ?? new Date().toISOString()
  });

  hydrated = forked.sim;
  activeEffectiveConfig = forked.baseCheckpoint.snapshot.effectiveConfig;
  activeBranchId = forked.branch.branchId;
  branchLatestSnapshots.delete(activeBranchId);
  lastSentTraceSeq = 0;
  resetReplicationTelemetrySeries();

  syncAutoCountersToHydrated();
  resetPaceAnchor();
  emitTelemetry({ immediate: true, traceReset: true });
  postOutbound({
    type: "BRANCH_FORKED",
    requestId,
    branch: forked.branch,
    baseCheckpoint: toCheckpointSummary(forked.baseCheckpoint)
  });
}

function handleSwitchBranch(requestId: string, branchId: string): void {
  if (!hydrated || !baseExperiment) {
    postOutbound({
      type: "ERROR",
      requestId,
      error: { code: "INVALID_STATE", message: "Simulation worker is not initialized." }
    });
    return;
  }
  clearRunTimer();
  clearComparisonTask();
  if (hydrated.engine.getRunStatus() === "RUNNING") {
    hydrated.engine.pause();
  }

  const switching = branchId !== activeBranchId;
  if (switching) {
    saveOutgoingBranchState();
    restoreBranchIntoWorker(branchId);
  }

  emitTelemetry({ immediate: true, traceReset: switching });
  postOutbound({ type: "ACK", requestId });
}

function handleDeleteBranch(
  requestId: string,
  cmd: Extract<WorkerCommand, { type: "DELETE_BRANCH" }>
): void {
  clearRunTimer();
  clearComparisonTask();
  const deleted = branchManager.deleteBranch(cmd.branchId, {
    ...(cmd.cascade !== undefined ? { cascade: cmd.cascade } : {})
  });
  for (const id of deleted.deletedBranchIds) {
    branchLatestSnapshots.delete(id);
  }
  const activeWasDeleted = deleted.deletedBranchIds.includes(activeBranchId);
  if (activeWasDeleted) {
    restoreBranchIntoWorker("trunk");
  }
  emitTelemetry({ immediate: true, traceReset: activeWasDeleted });
  postOutbound({ type: "ACK", requestId });
}

function stepComparisonTick(): void {
  if (!activeComparison) return;
  const { requestId, session } = activeComparison;
  activeComparison.timerId = null;

  try {
    const res = session.stepSlice(SLICE_BUDGET_MS, () => performance.now());
    if (res.done && res.report) {
      activeComparison = null;
      postOutbound({
        type: "COMPARE_RESULT",
        requestId,
        report: res.report
      });
      return;
    }
    postOutbound({
      type: "COMPARE_PROGRESS",
      requestId,
      progressFraction: res.progressFraction
    });
    if (activeComparison) {
      activeComparison.timerId = setTimeout(stepComparisonTick, 0);
    }
  } catch (err) {
    activeComparison = null;
    postOutbound({
      type: "ERROR",
      requestId,
      error: toWorkerErrorInfo(err)
    });
  }
}

function handleCompareBranches(
  requestId: string,
  cmd: Extract<WorkerCommand, { type: "COMPARE_BRANCHES" }>
): void {
  if (!hydrated || !baseExperiment) {
    postOutbound({
      type: "ERROR",
      requestId,
      error: { code: "INVALID_STATE", message: "Simulation worker is not initialized." }
    });
    return;
  }

  clearRunTimer();
  clearComparisonTask();
  if (hydrated.engine.getRunStatus() === "RUNNING") {
    hydrated.engine.pause();
  }
  branchManager.syncBranchProgress(activeBranchId, hydrated);

  const hydratedMap = new Map<string, HydratedSimulation>([[activeBranchId, hydrated]]);
  const session = createBranchComparisonSession({
    baseExperiment,
    branchIdA: cmd.branchIdA,
    branchIdB: cmd.branchIdB,
    branchManager,
    checkpointManager,
    traceLineage,
    windowMode: cmd.windowMode,
    hydratedBranches: hydratedMap
  });

  activeComparison = {
    requestId,
    session,
    timerId: null
  };
  stepComparisonTick();
}

function handleExportWorkspaceBundle(
  requestId: string,
  cmd: Extract<WorkerCommand, { type: "EXPORT_WORKSPACE_BUNDLE" }>
): void {
  if (!hydrated || !baseExperiment) {
    postOutbound({
      type: "ERROR",
      requestId,
      error: { code: "INVALID_STATE", message: "No active experiment to export." }
    });
    return;
  }
  branchManager.syncBranchProgress(activeBranchId, hydrated);
  const bundle = branchManager.exportWorkspaceBundle(
    baseExperiment,
    cmd.exportedAtIso ?? new Date().toISOString()
  );
  postOutbound({
    type: "WORKSPACE_BUNDLE_EXPORTED",
    requestId,
    bundle
  });
}

function handleLoadWorkspaceBundle(
  requestId: string,
  cmd: Extract<WorkerCommand, { type: "LOAD_WORKSPACE_BUNDLE" }>
): void {
  const prevLineage = traceLineage;
  const prevCheckpoints = checkpointManager;
  const prevBranchManager = branchManager;
  const prevBaseExperiment = baseExperiment;
  const prevActiveBranchId = activeBranchId;
  const prevSnapshots = new Map(branchLatestSnapshots);

  // D-10: Stage and validate in isolated managers before mutating active worker state.
  const nextLineage = new TraceLineageStore();
  const nextCheckpoints = new CheckpointManager(nextLineage);
  const nextBranchManager = new BranchManager(nextCheckpoints, nextLineage);
  nextBranchManager.loadWorkspaceBundle(cmd.bundle);

  const requestedId = cmd.activeBranchId ?? "trunk";
  if (!nextBranchManager.getBranch(requestedId)) {
    throw new ParadoxError("INVALID_STATE", `Branch "${requestedId}" does not exist in workspace bundle`);
  }

  clearRunTimer();
  clearComparisonTask();
  branchLatestSnapshots.clear();
  lastSentTraceSeq = 0;

  traceLineage = nextLineage;
  checkpointManager = nextCheckpoints;
  branchManager = nextBranchManager;
  baseExperiment = cmd.bundle.baseExperiment;

  try {
    restoreBranchIntoWorker(requestedId);
  } catch (err) {
    traceLineage = prevLineage;
    checkpointManager = prevCheckpoints;
    branchManager = prevBranchManager;
    baseExperiment = prevBaseExperiment;
    activeBranchId = prevActiveBranchId;
    branchLatestSnapshots.clear();
    for (const [k, v] of prevSnapshots) {
      branchLatestSnapshots.set(k, v);
    }
    throw err;
  }

  emitTelemetry({ immediate: true, traceReset: true });
  postOutbound({ type: "ACK", requestId });
}

function handleExportBranchExperiment(
  requestId: string,
  cmd: Extract<WorkerCommand, { type: "EXPORT_BRANCH_EXPERIMENT" }>
): void {
  if (!baseExperiment) {
    postOutbound({
      type: "ERROR",
      requestId,
      error: { code: "INVALID_STATE", message: "Simulation worker is not initialized." }
    });
    return;
  }
  const branch = branchManager.getBranch(cmd.branchId);
  if (!branch) {
    postOutbound({
      type: "ERROR",
      requestId,
      error: { code: "INVALID_STATE", message: `Branch "${cmd.branchId}" not found.` }
    });
    return;
  }

  let effectiveCfg: ExperimentDefinitionV1 = baseExperiment;
  if (cmd.branchId === activeBranchId && activeEffectiveConfig) {
    effectiveCfg = activeEffectiveConfig;
  } else if (branch.headCheckpointId) {
    effectiveCfg = checkpointManager.getCheckpoint(branch.headCheckpointId)?.snapshot.effectiveConfig ?? baseExperiment;
  }

  const exported = exportBranchAsExperimentV1({
    effectiveConfig: effectiveCfg,
    branchName: branch.name
  });
  postOutbound({
    type: "BRANCH_EXPERIMENT_EXPORTED",
    requestId,
    experiment: exported
  });
}

function handleMessage(cmd: WorkerCommand): void {
  switch (cmd.type) {
    case "INIT":
      handleInit(cmd.requestId, cmd.experiment);
      break;
    case "RUN":
      handleRun(cmd.requestId, cmd.playbackSpeed);
      break;
    case "PAUSE":
      handlePause(cmd.requestId);
      break;
    case "STEP":
      handleStep(cmd.requestId);
      break;
    case "SET_SPEED":
      handleSetSpeed(cmd.requestId, cmd.playbackSpeed);
      break;
    case "INJECT_FAULT":
      handleInjectFault(cmd.requestId, cmd);
      break;
    case "RESET":
      handleReset(cmd.requestId);
      break;
    case "QUERY_TRACE":
      handleQueryTrace(cmd);
      break;
    case "GET_CAUSAL_CHAIN":
      handleGetCausalChain(cmd);
      break;
    case "PING":
      postOutbound({
        type: "PONG",
        requestId: cmd.requestId,
        lockdownActive: NETWORK_LOCKDOWN_ACTIVE
      });
      break;
    case "SET_AUTO_CHECKPOINT_POLICY":
      handleSetAutoPolicy(cmd.requestId, cmd.policy);
      break;
    case "CAPTURE_CHECKPOINT":
      handleCaptureCheckpoint(cmd.requestId, cmd);
      break;
    case "SET_CHECKPOINT_PINNED":
      handleSetCheckpointPinned(cmd.requestId, cmd);
      break;
    case "DELETE_CHECKPOINT":
      handleDeleteCheckpoint(cmd.requestId, cmd);
      break;
    case "RESTORE_CHECKPOINT":
      handleRestoreCheckpoint(cmd.requestId, cmd.checkpointId);
      break;
    case "FORK_AND_MUTATE_BRANCH":
      handleForkAndMutate(cmd.requestId, cmd);
      break;
    case "SWITCH_BRANCH":
      handleSwitchBranch(cmd.requestId, cmd.branchId);
      break;
    case "DELETE_BRANCH":
      handleDeleteBranch(cmd.requestId, cmd);
      break;
    case "COMPARE_BRANCHES":
      handleCompareBranches(cmd.requestId, cmd);
      break;
    case "EXPORT_WORKSPACE_BUNDLE":
      handleExportWorkspaceBundle(cmd.requestId, cmd);
      break;
    case "LOAD_WORKSPACE_BUNDLE":
      handleLoadWorkspaceBundle(cmd.requestId, cmd);
      break;
    case "EXPORT_BRANCH_EXPERIMENT":
      handleExportBranchExperiment(cmd.requestId, cmd);
      break;
  }
}

self.onmessage = (event: MessageEvent<unknown>) => {
  const raw = event.data;
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || typeof (raw as { type?: unknown }).type !== "string") {
    postOutbound({
      type: "ERROR",
      error: {
        code: "INVALID_COMMAND",
        message: "Malformed worker command payload rejected."
      }
    });
    return;
  }
  const cmd = raw as WorkerCommand;
  try {
    handleMessage(cmd);
  } catch (err) {
    const errorInfo = toWorkerErrorInfo(err);
    postOutbound({
      type: "ERROR",
      requestId: cmd.requestId,
      error: errorInfo
    });
  }
};

export const INITIAL_WORKER_TIME_US = asSimTimeUs(0);
