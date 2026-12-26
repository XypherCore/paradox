import {
  ParadoxError,
  PARADOX_CORE_VERSION,
  SimulationEngine,
  addSimTimeUs,
  assertSafeJsonStructure,
  canonicalStringify,
  deepCloneJson,
  msToUs,
  type ExternalCommandAction,
  type RecordedCommand,
  type SimTimeUs,
  type SimulationComponent,
  type SimulationContext,
  type SimulationEvent,
  type SimulationSnapshot
} from "@paradox/core";
import {
  BidirectionalNetworkLinkComponent,
  LinkDirectory,
  NODE_DELIVERY_EVENT_KIND,
  sendOverLink,
  type NetworkEnvelope
} from "@paradox/components";
import type { ScheduledFault } from "@paradox/faults";
import { TraceStore } from "@paradox/trace";
import { RaftInvariantMonitor } from "./raft-invariants.js";
import { RaftNodeComponent } from "./raft-node.js";
import type { RaftInvariantViolation, RaftLogEntry, RaftRole } from "./raft-types.js";

export interface BoundedExplorerBounds {
  readonly nodeIds: readonly string[];
  readonly maxTerm: number;
  readonly maxClientOps: number;
  readonly maxCrashEvents: number;
  readonly maxPartitionSwitches: number;
  readonly maxDiskFaultEvents: number;
  readonly maxDepth: number;
  readonly maxExploredStates: number;
  readonly stepEpochMs: number;
  readonly maxEventsPerStep?: number | undefined;
  readonly seed: string | number;
}

export type ExplorerActionKind =
  | "STEP_NATURAL"
  | "TRIGGER_SPLIT_SKEW"
  | "DISCONNECT_LINK_BOTH"
  | "DISCONNECT_LINK_FORWARD"
  | "RECONNECT_LINK"
  | "CRASH_NODE"
  | "RECOVER_NODE"
  | "CLIENT_WRITE"
  | "CLIENT_READ_LOG"
  | "CLIENT_READ_STALE"
  | "DISK_FAILURE_NODE"
  | "DISK_RECOVER_NODE";

export interface ExplorerActionStep {
  readonly kind: ExplorerActionKind;
  readonly targetId: string;
  readonly params?: Readonly<Record<string, unknown>>;
}

export type ExplorerSearchStrategy = "BFS" | "DFS";

export interface ExplorerNodeObservation {
  readonly nodeId: string;
  readonly availability: "HEALTHY" | "CRASHED";
  readonly role: RaftRole;
  readonly currentTerm: number;
  readonly durableTerm: number;
  readonly commitIndex: number;
  readonly lastApplied: number;
  readonly durableLogLength: number;
  readonly diskFailureMode: string;
}

export interface ExplorerProtocolObservation {
  readonly virtualTimeUs: SimTimeUs;
  readonly canonicalStateHash: string;
  readonly protocolSignature: string;
  readonly maxTerm: number;
  readonly maxCommitIndex: number;
  readonly nodes: readonly ExplorerNodeObservation[];
}

export interface BoundedExplorationOptions {
  readonly bounds?: Partial<BoundedExplorerBounds>;
  readonly strategy?: ExplorerSearchStrategy;
  readonly heartbeatIntervalMs?: number;
  readonly electionTimeoutMinMs?: number;
  readonly electionTimeoutMaxMs?: number;
  readonly diskFlushLatencyMs?: number;
  readonly adversarialStepHook?: (context: {
    readonly depth: number;
    readonly actionPath: readonly ExplorerActionStep[];
    readonly observation: ExplorerProtocolObservation;
  }) => RaftInvariantViolation | null;
}

export interface BoundedExplorationReport {
  readonly configuredBounds: BoundedExplorerBounds;
  readonly strategy: ExplorerSearchStrategy;
  readonly exhaustiveVerificationClaimed: false;
  readonly statesVisited: number;
  readonly uniqueCanonicalStates: number;
  readonly uniqueProtocolStates: number;
  readonly maxDepthReached: number;
  readonly maxTermObserved: number;
  readonly maxCommitIndexObserved: number;
  readonly transitionsExercised: number;
  readonly distinctActionKindsExercised: readonly ExplorerActionKind[];
  readonly distinctProtocolTransitionsObserved: readonly string[];
  readonly roleTransitionsObserved: number;
  readonly clientWritesCommittedObserved: number;
  readonly budgetExhausted: boolean;
  readonly exhaustionReason: "MAX_EXPLORED_STATES" | "FRONTIER_COMPLETE" | "COUNTEREXAMPLE_FOUND";
  readonly unexploredFrontierCount: number;
  readonly epochEventsTruncated: boolean;
  readonly epochEventsTruncatedCount: number;
  readonly maxEventsPerStep: number;
  readonly abstractionsDisclosed: readonly string[];
  readonly invariantViolations: readonly RaftInvariantViolation[];
  readonly counterexampleActions: readonly ExplorerActionStep[] | null;
  readonly counterexampleCanonicalHash: string | null;
  readonly maxVirtualTimeReachedUs: SimTimeUs;
  readonly totalEngineEventsExecuted: number;
}

export interface MinimizeResult<T> {
  readonly originalCount: number;
  readonly minimizedCount: number;
  readonly minimized: readonly T[];
  readonly removedIndices: readonly number[];
  readonly checksExecuted: number;
  readonly oneMinimalVerified: boolean;
}

const DEFAULT_EXPLORER_BOUNDS: BoundedExplorerBounds = {
  nodeIds: ["r1", "r2", "r3"],
  maxTerm: 3,
  maxClientOps: 2,
  maxCrashEvents: 2,
  maxPartitionSwitches: 3,
  maxDiskFaultEvents: 2,
  maxDepth: 14,
  maxExploredStates: 2_500,
  stepEpochMs: 90,
  seed: "raft-bounded-explorer-v1"
};

const EXPLORER_CLIENT_ID = "explorer-client";

class ExplorerClientComponent implements SimulationComponent {
  public readonly id = EXPLORER_CLIENT_ID;
  public readonly kind = "explorer_client";
  public replies: NetworkEnvelope[] = [];
  private sentCount = 0;
  private readonly links: LinkDirectory;

  public constructor(links: LinkDirectory) {
    this.links = links;
  }

  public init(_ctx: SimulationContext): void {
    this.replies = [];
    this.sentCount = 0;
  }

  public onEvent(event: SimulationEvent, _ctx: SimulationContext): void {
    if (event.kind === NODE_DELIVERY_EVENT_KIND) {
      this.replies.push(event.payload as NetworkEnvelope);
    }
  }

  public onExternalCommand(command: RecordedCommand, ctx: SimulationContext): void {
    if (command.action.kind !== "EXPLORER_SEND_CLIENT_OP") return;
    const params = command.action.params;
    const targetNodeId = typeof params.targetNodeId === "string" ? params.targetNodeId : "";
    const key = typeof params.key === "string" ? params.key : "k-exp";
    const value = typeof params.value === "string" ? params.value : `v-${String(this.sentCount + 1)}`;
    const operation = params.operation === "READ" ? "READ" : "WRITE";
    const readConsistency =
      params.readConsistency === "STALE_LOCAL_READ"
        ? "STALE_LOCAL_READ"
        : params.readConsistency === "READ_AS_LOG_ENTRY"
          ? "READ_AS_LOG_ENTRY"
          : undefined;
    if (!targetNodeId) return;
    this.sentCount += 1;
    const requestId = `exp-req-${String(this.sentCount)}`;
    sendOverLink(ctx, this.links, {
      messageId: ctx.nextEntityId("exp-msg"),
      kind: "CLIENT_REQUEST",
      requestId,
      operation,
      sourceNodeId: this.id,
      targetNodeId,
      replyToNodeId: this.id,
      correlationTag: requestId,
      meta: operation === "WRITE" ? { key, value } : { key },
      ...(operation === "READ" && readConsistency !== undefined
        ? { protocolPayload: { readConsistency } }
        : {}),
      causalParentEventId: ctx.currentEventId
    });
  }

  public snapshot(): unknown {
    return {
      sentCount: this.sentCount,
      replies: deepCloneJson(this.replies)
    };
  }

  public restore(state: unknown): void {
    assertSafeJsonStructure(state);
    if (!state || typeof state !== "object" || Array.isArray(state)) {
      throw new ParadoxError("INVALID_STATE", "Invalid ExplorerClientComponent snapshot");
    }
    const data = state as { readonly sentCount?: number; readonly replies?: NetworkEnvelope[] };
    this.sentCount = typeof data.sentCount === "number" ? data.sentCount : 0;
    this.replies = Array.isArray(data.replies) ? deepCloneJson(data.replies) : [];
  }
}

interface SearchNodeState {
  readonly snapshot: SimulationSnapshot;
  readonly depth: number;
  readonly clientOpsUsed: number;
  readonly crashEventsUsed: number;
  readonly partitionSwitchesUsed: number;
  readonly diskFaultsUsed: number;
  readonly skewApplied: boolean;
  readonly actions: readonly ExplorerActionStep[];
  readonly observation: ExplorerProtocolObservation;
}

interface ClusterExplorerHarness {
  readonly engine: SimulationEngine;
  readonly nodes: readonly RaftNodeComponent[];
  readonly nodeMap: ReadonlyMap<string, RaftNodeComponent>;
  readonly peerLinks: readonly BidirectionalNetworkLinkComponent[];
  readonly peerLinkMap: ReadonlyMap<string, BidirectionalNetworkLinkComponent>;
  readonly monitor: RaftInvariantMonitor;
  readonly client: ExplorerClientComponent;
}

function normalizeBounds(partial?: Partial<BoundedExplorerBounds>): BoundedExplorerBounds {
  const bounds: BoundedExplorerBounds = {
    nodeIds: partial?.nodeIds ? [...partial.nodeIds] : DEFAULT_EXPLORER_BOUNDS.nodeIds,
    maxTerm: partial?.maxTerm ?? DEFAULT_EXPLORER_BOUNDS.maxTerm,
    maxClientOps: partial?.maxClientOps ?? DEFAULT_EXPLORER_BOUNDS.maxClientOps,
    maxCrashEvents: partial?.maxCrashEvents ?? DEFAULT_EXPLORER_BOUNDS.maxCrashEvents,
    maxPartitionSwitches: partial?.maxPartitionSwitches ?? DEFAULT_EXPLORER_BOUNDS.maxPartitionSwitches,
    maxDiskFaultEvents: partial?.maxDiskFaultEvents ?? DEFAULT_EXPLORER_BOUNDS.maxDiskFaultEvents,
    maxDepth: partial?.maxDepth ?? DEFAULT_EXPLORER_BOUNDS.maxDepth,
    maxExploredStates: partial?.maxExploredStates ?? DEFAULT_EXPLORER_BOUNDS.maxExploredStates,
    stepEpochMs: partial?.stepEpochMs ?? DEFAULT_EXPLORER_BOUNDS.stepEpochMs,
    ...(partial?.maxEventsPerStep !== undefined ? { maxEventsPerStep: partial.maxEventsPerStep } : {}),
    seed: partial?.seed ?? DEFAULT_EXPLORER_BOUNDS.seed
  };
  if (bounds.nodeIds.length < 3 || bounds.nodeIds.length > 5 || bounds.nodeIds.length % 2 === 0) {
    throw new ParadoxError("INVALID_STATE", "Bounded Raft explorer requires odd cluster size 3 or 5");
  }
  if (bounds.maxExploredStates < 1 || bounds.maxExploredStates > 25_000) {
    throw new ParadoxError("INVALID_STATE", "maxExploredStates must be between 1 and 25,000");
  }
  if (bounds.maxDepth < 1 || bounds.maxDepth > 24) {
    throw new ParadoxError("INVALID_STATE", "maxDepth must be between 1 and 24");
  }
  if (bounds.maxTerm < 1 || bounds.maxTerm > 6) {
    throw new ParadoxError("INVALID_STATE", "maxTerm must be between 1 and 6");
  }
  if (bounds.stepEpochMs < 1 || bounds.stepEpochMs > 500) {
    throw new ParadoxError("INVALID_STATE", "stepEpochMs must be between 1 and 500");
  }
  return bounds;
}

function createClusterExplorerHarness(
  bounds: BoundedExplorerBounds,
  options: BoundedExplorationOptions
): ClusterExplorerHarness {
  const trace = new TraceStore({
    maxTraceEvents: 25_000,
    overflowPolicy: "RING_BUFFER"
  });
  const engine = new SimulationEngine({
    engineVersion: PARADOX_CORE_VERSION,
    experimentSchemaVersion: "1.3.0",
    masterSeed: bounds.seed,
    traceRecorder: trace,
    termination: {
      maxVirtualTimeUs: msToUs(120_000),
      stopWhenIdle: false
    },
    limits: {
      maxNodes: 16,
      maxLinks: 32,
      maxVirtualTimeUs: msToUs(180_000),
      maxSimulationEvents: 500_000,
      maxPendingEvents: 10_000,
      maxSameTimestampEvents: 5_000,
      maxQueueDepthPerComponent: 1_000,
      maxTraceEvents: 25_000,
      maxTrackedRequestLatencies: 10_000
    }
  });

  const links = new LinkDirectory();
  const monitor = new RaftInvariantMonitor({
    maxViolationsPerLedger: 100,
    maxHistoryEntries: 5_000
  });
  engine.registerSystemComponent(monitor);

  const nodes: RaftNodeComponent[] = [];
  const nodeMap = new Map<string, RaftNodeComponent>();
  for (const nodeId of bounds.nodeIds) {
    const node = new RaftNodeComponent({
      id: nodeId,
      clusterId: "explorer-cluster",
      branchId: "trunk",
      clusterNodeIds: bounds.nodeIds,
      storageMode: "DURABLE_ATOMIC_FSYNC",
      readConsistency: "READ_AS_LOG_ENTRY",
      heartbeatIntervalMs: options.heartbeatIntervalMs ?? 15,
      electionTimeoutMinMs: options.electionTimeoutMinMs ?? 45,
      electionTimeoutMaxMs: options.electionTimeoutMaxMs ?? 75,
      diskFlushLatencyMs: options.diskFlushLatencyMs ?? 1,
      links,
      invariantMonitor: monitor
    });
    nodes.push(node);
    nodeMap.set(nodeId, node);
    engine.registerComponent(node);
  }

  const client = new ExplorerClientComponent(links);
  engine.registerComponent(client);

  const peerLinks: BidirectionalNetworkLinkComponent[] = [];
  const peerLinkMap = new Map<string, BidirectionalNetworkLinkComponent>();
  for (let i = 0; i < bounds.nodeIds.length; i++) {
    for (let j = i + 1; j < bounds.nodeIds.length; j++) {
      const a = bounds.nodeIds[i];
      const b = bounds.nodeIds[j];
      if (a === undefined || b === undefined) continue;
      const linkId = `exp-link-${a}-${b}`;
      links.register(linkId, a, b);
      const link = new BidirectionalNetworkLinkComponent({
        id: linkId,
        sourceId: a,
        targetId: b,
        forward: {
          baseLatencyMs: 2,
          jitterMs: 1,
          packetLossRate: 0,
          connectivity: "CONNECTED",
          preserveFifoOrder: true
        },
        reverse: {
          baseLatencyMs: 2,
          jitterMs: 1,
          packetLossRate: 0,
          connectivity: "CONNECTED",
          preserveFifoOrder: true
        }
      });
      peerLinks.push(link);
      peerLinkMap.set(linkId, link);
      engine.registerComponent(link);
    }
  }

  for (const nodeId of bounds.nodeIds) {
    const clientLinkId = `exp-client-link-${nodeId}`;
    links.register(clientLinkId, EXPLORER_CLIENT_ID, nodeId);
    const link = new BidirectionalNetworkLinkComponent({
      id: clientLinkId,
      sourceId: EXPLORER_CLIENT_ID,
      targetId: nodeId,
      forward: {
        baseLatencyMs: 1,
        jitterMs: 0,
        packetLossRate: 0,
        connectivity: "CONNECTED",
        preserveFifoOrder: true
      },
      reverse: {
        baseLatencyMs: 1,
        jitterMs: 0,
        packetLossRate: 0,
        connectivity: "CONNECTED",
        preserveFifoOrder: true
      }
    });
    engine.registerComponent(link);
  }

  engine.initialize();
  return { engine, nodes, nodeMap, peerLinks, peerLinkMap, monitor, client };
}

function advanceHarnessEpoch(
  engine: SimulationEngine,
  epochUs: SimTimeUs,
  maxEventsPerStep = 80
): { readonly processed: number; readonly truncated: boolean } {
  const stopAtUs = addSimTimeUs(engine.getVirtualTimeUs(), epochUs);
  let processed = 0;
  while (processed < maxEventsPerStep) {
    const nextTs = engine.peekNextEventTimestampUs();
    if (nextTs === undefined || nextTs > stopAtUs) return { processed, truncated: false };
    const res = engine.step();
    if (!res.executed) return { processed, truncated: false };
    processed += 1;
  }
  const trailingTs = engine.peekNextEventTimestampUs();
  return { processed, truncated: trailingTs !== undefined && trailingTs <= stopAtUs };
}

function observeHarnessState(harness: ClusterExplorerHarness): ExplorerProtocolObservation {
  const nodeObs: ExplorerNodeObservation[] = [];
  let maxTerm = 0;
  let maxCommitIndex = 0;
  const sigParts: string[] = [];

  for (const node of harness.nodes) {
    const tel = node.getTelemetry();
    const durableLog = node.getDurableLog();
    const role = node.getRole();
    const term = node.getCurrentTerm();
    const commitIdx = node.getCommitIndex();
    const lastApplied = node.getLastApplied();
    const diskMode = typeof tel.extra?.diskFailureMode === "string" ? tel.extra.diskFailureMode : "NONE";
    maxTerm = Math.max(maxTerm, term);
    maxCommitIndex = Math.max(maxCommitIndex, commitIdx);
    nodeObs.push({
      nodeId: node.id,
      availability: tel.availability,
      role,
      currentTerm: term,
      durableTerm: typeof tel.extra?.durableTerm === "number" ? tel.extra.durableTerm : term,
      commitIndex: commitIdx,
      lastApplied,
      durableLogLength: durableLog.length,
      diskFailureMode: diskMode
    });
    const logSig = durableLog.map((e) => `${String(e.term)}:${e.entryKind}:${e.commandDigest}`).join(",");
    const nodeSnap = node.snapshot() as {
      readonly inFlightPersist?: { readonly persistKind: string; readonly term: number } | null;
      readonly pendingPersistQueue?: readonly { readonly persistKind: string; readonly term: number }[];
      readonly outboundRpcs?: readonly { readonly kind: string; readonly targetPeerId: string; readonly term: number; readonly expectedMatchEnd: number }[];
      readonly nextIndex?: ReadonlyArray<readonly [string, number]>;
      readonly matchIndex?: ReadonlyArray<readonly [string, number]>;
      readonly kv?: ReadonlyArray<readonly [string, { readonly value?: string; readonly versionIndex?: number }]>;
      readonly pendingClientOps?: readonly { readonly logIndex: number; readonly requestId: string }[];
      readonly votersGrantedThisElection?: readonly string[];
      readonly localClock?: { readonly offsetMs?: number; readonly driftPpm?: number };
      readonly diskModel?: { readonly slowActive?: boolean };
    };
    const durableVotedFor = node.getDurableVotedFor() ?? "";
    const volatileVotedFor = node.getVotedFor() ?? "";
    const durableTerm = typeof tel.extra?.durableTerm === "number" ? tel.extra.durableTerm : term;
    const persistSig = `${nodeSnap.inFlightPersist ? `${nodeSnap.inFlightPersist.persistKind}@${String(nodeSnap.inFlightPersist.term)}` : "-"}:${(nodeSnap.pendingPersistQueue ?? []).map((p) => `${p.persistKind}@${String(p.term)}`).join(",")}`;
    const rpcSig = (nodeSnap.outboundRpcs ?? [])
      .map((r) => `${r.kind}>${r.targetPeerId}@${String(r.term)}=${String(r.expectedMatchEnd)}`)
      .sort()
      .join(",");
    const idxSig = `n[${(nodeSnap.nextIndex ?? []).map(([p, v]) => `${p}=${String(v)}`).sort().join(",")}]m[${(nodeSnap.matchIndex ?? []).map(([p, v]) => `${p}=${String(v)}`).sort().join(",")}]`;
    const kvSig = (nodeSnap.kv ?? [])
      .map(([k, v]) => `${k}=${String(v.value ?? "")}@${String(v.versionIndex ?? 0)}`)
      .sort()
      .join(",");
    const pendingOpsSig = (nodeSnap.pendingClientOps ?? [])
      .map((o) => `${String(o.logIndex)}:${o.requestId}`)
      .sort()
      .join(",");
    const votesSig = [...(nodeSnap.votersGrantedThisElection ?? [])].sort().join(",");
    const clockOffset = nodeSnap.localClock?.offsetMs ?? 0;
    const clockDrift = nodeSnap.localClock?.driftPpm ?? 0;
    const diskSlow = tel.extra?.diskSlowActive === true || nodeSnap.diskModel?.slowActive === true ? "S" : "N";
    sigParts.push(
      `${node.id}:${tel.availability}:${role}:vt${String(term)}:dt${String(durableTerm)}:vv${volatileVotedFor}:dv${durableVotedFor}:${String(commitIdx)}:${String(lastApplied)}:${diskMode}:${diskSlow}:clk${String(clockOffset)}/${String(clockDrift)}:[${logSig}]:kv[${kvSig}]:ops[${pendingOpsSig}]:vg[${votesSig}]:(${persistSig}):(${rpcSig}):${idxSig}`
    );
  }

  const linkSig = harness.peerLinks
    .map((l) => {
      const t = l.getLinkTelemetry();
      const lSnap = l.snapshot() as {
        readonly inFlight?: readonly {
          readonly direction?: string;
          readonly deliverAtUs?: number;
          readonly envelope?: {
            readonly kind?: string;
            readonly ok?: boolean;
            readonly protocolPayload?: {
              readonly term?: number;
              readonly leaderCommit?: number;
              readonly entries?: readonly unknown[];
              readonly voteGranted?: boolean;
              readonly success?: boolean;
              readonly matchIndex?: number;
            };
          };
        }[];
      };
      const pktSig = (lSnap.inFlight ?? [])
        .map((p) => {
          const pp = p.envelope?.protocolPayload;
          const ek = p.envelope?.kind ?? "?";
          const dir = p.direction === "REVERSE" ? "R" : "F";
          const tVal = typeof pp?.term === "number" ? String(pp.term) : "-";
          const lc = typeof pp?.leaderCommit === "number" ? String(pp.leaderCommit) : "-";
          const el = Array.isArray(pp?.entries) ? String(pp.entries.length) : "-";
          const g = typeof pp?.voteGranted === "boolean" ? (pp.voteGranted ? "1" : "0") : typeof pp?.success === "boolean" ? (pp.success ? "1" : "0") : "-";
          return `${dir}:${ek}@${tVal}/c${lc}/e${el}/g${g}`;
        })
        .sort()
        .join(",");
      return `${l.id}:${t.forward.connectivity === "CONNECTED" ? "C" : "D"}${t.reverse.connectivity === "CONNECTED" ? "C" : "D"}:${String(t.forward.inFlightCount + t.reverse.inFlightCount)}[${pktSig}]`;
    })
    .join(";");

  const timerSig = `nextTs=${String(harness.engine.peekNextEventTimestampUs() ?? "NONE")}`;

  return {
    virtualTimeUs: harness.engine.getVirtualTimeUs(),
    canonicalStateHash: harness.engine.getCanonicalStateHash(),
    protocolSignature: `${sigParts.join("|")}#${linkSig}#${timerSig}`,
    maxTerm,
    maxCommitIndex,
    nodes: nodeObs
  };
}

function checkCrossNodeSafetyAndMonitor(
  harness: ClusterExplorerHarness,
  observation: ExplorerProtocolObservation
): RaftInvariantViolation | null {
  const monitorReport = harness.monitor.getReport();
  for (const clusterReport of monitorReport.clusters) {
    if (clusterReport.violations.length > 0) {
      return clusterReport.violations[0] ?? null;
    }
  }

  // Independent cross-node check of Election Safety & Log Matching directly on durable logs
  const healthyLeadersByTerm = new Map<number, string>();
  const logsByNode = new Map<string, readonly RaftLogEntry[]>();
  for (const node of harness.nodes) {
    logsByNode.set(node.id, node.getDurableLog());
    if (node.getRole() === "LEADER") {
      const term = node.getCurrentTerm();
      const prev = healthyLeadersByTerm.get(term);
      if (prev !== undefined && prev !== node.id) {
        return {
          invariant: "ELECTION_SAFETY",
          code: "EXPLORER_DUAL_LEADER_IN_TERM",
          clusterId: node.getClusterId(),
          branchId: node.getBranchId(),
          nodeId: node.id,
          term,
          message: `Concurrent leaders "${prev}" and "${node.id}" detected in term ${String(term)}`,
          timestampUs: observation.virtualTimeUs,
          eventSeq: harness.engine.getLastProcessedSeq()
        };
      }
      healthyLeadersByTerm.set(term, node.id);
    }
  }

  const nodeIds = [...logsByNode.keys()];
  for (let a = 0; a < nodeIds.length; a++) {
    const idA = nodeIds[a];
    if (idA === undefined) continue;
    const logA = logsByNode.get(idA);
    if (!logA) continue;
    for (let b = a + 1; b < nodeIds.length; b++) {
      const idB = nodeIds[b];
      if (idB === undefined) continue;
      const logB = logsByNode.get(idB);
      if (!logB) continue;
      const minLen = Math.min(logA.length, logB.length);
      for (let i = minLen - 1; i >= 0; i--) {
        const entryA = logA[i];
        const entryB = logB[i];
        if (!entryA || !entryB) continue;
        if (entryA.term === entryB.term) {
          for (let prefix = 0; prefix <= i; prefix++) {
            const pA = logA[prefix];
            const pB = logB[prefix];
            if (!pA || !pB) continue;
            if (pA.term !== pB.term || pA.entryKind !== pB.entryKind || pA.commandDigest !== pB.commandDigest) {
              return {
                invariant: "LOG_MATCHING",
                code: "EXPLORER_LOG_MATCHING_DIVERGENCE",
                clusterId: "explorer-cluster",
                branchId: "trunk",
                nodeId: idB,
                term: entryB.term,
                index: pB.index,
                message: `Log matching violated: "${idA}" and "${idB}" match term ${String(entryA.term)} at index ${String(entryA.index)} yet diverge at index ${String(pB.index)}`,
                timestampUs: observation.virtualTimeUs,
                eventSeq: harness.engine.getLastProcessedSeq()
              };
            }
          }
          break;
        }
      }
    }
  }

  return null;
}

function recordTransitionDeltas(
  prev: ExplorerProtocolObservation,
  next: ExplorerProtocolObservation,
  observedTransitions: Set<string>,
  counters: { roleTransitions: number; writesCommitted: number }
): void {
  for (let i = 0; i < next.nodes.length; i++) {
    const before = prev.nodes[i];
    const after = next.nodes[i];
    if (!before || !after) continue;
    if (before.role !== after.role) {
      observedTransitions.add(`ROLE:${before.role}->${after.role}`);
      counters.roleTransitions += 1;
    }
    if (after.currentTerm > before.currentTerm) {
      observedTransitions.add("TERM_ADVANCED");
    }
    if (after.commitIndex > before.commitIndex) {
      observedTransitions.add("ENTRY_COMMITTED");
      counters.writesCommitted += after.commitIndex - before.commitIndex;
    }
    if (after.lastApplied > before.lastApplied) {
      observedTransitions.add("ENTRY_APPLIED");
    }
    if (after.durableLogLength < before.durableLogLength) {
      observedTransitions.add("LOG_TRUNCATED");
    }
    if (before.availability !== after.availability) {
      observedTransitions.add(after.availability === "CRASHED" ? "NODE_CRASHED" : "NODE_RECOVERED");
    }
    if (before.diskFailureMode !== after.diskFailureMode) {
      observedTransitions.add(after.diskFailureMode === "NONE" ? "DISK_RECOVERED" : "DISK_FAILED");
    }
  }
}

function generateCandidateActions(
  harness: ClusterExplorerHarness,
  state: SearchNodeState,
  bounds: BoundedExplorerBounds
): readonly ExplorerActionStep[] {
  const actions: ExplorerActionStep[] = [{ kind: "STEP_NATURAL", targetId: "cluster" }];
  const leaderNode = harness.nodes.find((n) => n.getRole() === "LEADER" && n.getTelemetry().availability === "HEALTHY");
  const healthyNodes = harness.nodes.filter((n) => n.getTelemetry().availability === "HEALTHY");
  const crashedNodes = harness.nodes.filter((n) => n.getTelemetry().availability === "CRASHED");

  if (!state.skewApplied && state.observation.maxTerm < bounds.maxTerm) {
    actions.push({
      kind: "TRIGGER_SPLIT_SKEW",
      targetId: bounds.nodeIds[0] ?? "r1",
      params: { secondaryTargetId: bounds.nodeIds[1] ?? "r2", offsetMs: 110 }
    });
  }

  if (state.clientOpsUsed < bounds.maxClientOps && leaderNode !== undefined) {
    actions.push({
      kind: "CLIENT_WRITE",
      targetId: leaderNode.id,
      params: {
        key: `k${String(state.clientOpsUsed + 1)}`,
        value: `v-${String(state.depth + 1)}-${leaderNode.id}`
      }
    });
    actions.push({
      kind: "CLIENT_READ_LOG",
      targetId: leaderNode.id,
      params: { key: `k${String(Math.max(1, state.clientOpsUsed))}` }
    });
    const followerNode = healthyNodes.find((n) => n.id !== leaderNode.id);
    if (followerNode !== undefined) {
      actions.push({
        kind: "CLIENT_READ_STALE",
        targetId: followerNode.id,
        params: { key: `k${String(Math.max(1, state.clientOpsUsed))}` }
      });
    }
  }

  if (state.partitionSwitchesUsed < bounds.maxPartitionSwitches) {
    const preferredLink =
      harness.peerLinks.find((l) => {
        const tel = l.getLinkTelemetry();
        const involvesLeader =
          leaderNode !== undefined && (l.sourceId === leaderNode.id || l.targetId === leaderNode.id);
        return involvesLeader && tel.forward.connectivity === "CONNECTED" && tel.reverse.connectivity === "CONNECTED";
      }) ??
      harness.peerLinks.find((l) => {
        const tel = l.getLinkTelemetry();
        return tel.forward.connectivity === "CONNECTED" && tel.reverse.connectivity === "CONNECTED";
      });
    if (preferredLink) {
      actions.push({ kind: "DISCONNECT_LINK_BOTH", targetId: preferredLink.id });
      actions.push({ kind: "DISCONNECT_LINK_FORWARD", targetId: preferredLink.id });
    }
    const brokenLink = harness.peerLinks.find((l) => {
      const tel = l.getLinkTelemetry();
      return tel.forward.connectivity !== "CONNECTED" || tel.reverse.connectivity !== "CONNECTED";
    });
    if (brokenLink) {
      actions.push({ kind: "RECONNECT_LINK", targetId: brokenLink.id });
    }
  }

  if (crashedNodes.length > 0) {
    const target = crashedNodes[0];
    if (target) {
      actions.push({ kind: "RECOVER_NODE", targetId: target.id });
    }
  } else if (state.crashEventsUsed < bounds.maxCrashEvents && healthyNodes.length > 1) {
    const crashTarget = leaderNode ?? healthyNodes[0];
    if (crashTarget) {
      actions.push({ kind: "CRASH_NODE", targetId: crashTarget.id });
    }
  }

  const diskBrokenNode = healthyNodes.find((n) => n.getTelemetry().extra?.diskFailureMode !== "NONE");
  if (diskBrokenNode) {
    actions.push({ kind: "DISK_RECOVER_NODE", targetId: diskBrokenNode.id });
  } else if (state.diskFaultsUsed < bounds.maxDiskFaultEvents && healthyNodes.length > 0) {
    const target = leaderNode ?? healthyNodes[0];
    if (target) {
      actions.push({ kind: "DISK_FAILURE_NODE", targetId: target.id });
    }
  }

  return actions;
}

function enqueueExplorerAction(harness: ClusterExplorerHarness, action: ExplorerActionStep): void {
  const submit = (cmd: ExternalCommandAction): void => {
    harness.engine.enqueueLiveCommand(cmd);
  };

  switch (action.kind) {
    case "STEP_NATURAL":
      return;
    case "TRIGGER_SPLIT_SKEW": {
      const offsetMs = typeof action.params?.offsetMs === "number" ? action.params.offsetMs : 110;
      const secondary =
        typeof action.params?.secondaryTargetId === "string" ? action.params.secondaryTargetId : "";
      submit({ kind: "CLOCK_SKEW", targetId: action.targetId, params: { offsetMs, driftPpm: 0 } });
      if (secondary && secondary !== action.targetId) {
        submit({ kind: "CLOCK_SKEW", targetId: secondary, params: { offsetMs, driftPpm: 0 } });
      }
      return;
    }
    case "DISCONNECT_LINK_BOTH":
      submit({ kind: "LINK_DISCONNECT", targetId: action.targetId, params: { direction: "BOTH" } });
      return;
    case "DISCONNECT_LINK_FORWARD":
      submit({ kind: "LINK_DISCONNECT", targetId: action.targetId, params: { direction: "FORWARD" } });
      return;
    case "RECONNECT_LINK":
      submit({ kind: "LINK_RECONNECT", targetId: action.targetId, params: { direction: "BOTH" } });
      return;
    case "CRASH_NODE":
      submit({ kind: "NODE_CRASH", targetId: action.targetId, params: {} });
      return;
    case "RECOVER_NODE":
      submit({ kind: "NODE_RECOVER", targetId: action.targetId, params: {} });
      return;
    case "CLIENT_WRITE":
      submit({
        kind: "EXPLORER_SEND_CLIENT_OP",
        targetId: EXPLORER_CLIENT_ID,
        params: {
          targetNodeId: action.targetId,
          operation: "WRITE",
          key: typeof action.params?.key === "string" ? action.params.key : "k1",
          value: typeof action.params?.value === "string" ? action.params.value : "v1"
        }
      });
      return;
    case "CLIENT_READ_LOG":
      submit({
        kind: "EXPLORER_SEND_CLIENT_OP",
        targetId: EXPLORER_CLIENT_ID,
        params: {
          targetNodeId: action.targetId,
          operation: "READ",
          readConsistency: "READ_AS_LOG_ENTRY",
          key: typeof action.params?.key === "string" ? action.params.key : "k1"
        }
      });
      return;
    case "CLIENT_READ_STALE":
      submit({
        kind: "EXPLORER_SEND_CLIENT_OP",
        targetId: EXPLORER_CLIENT_ID,
        params: {
          targetNodeId: action.targetId,
          operation: "READ",
          readConsistency: "STALE_LOCAL_READ",
          key: typeof action.params?.key === "string" ? action.params.key : "k1"
        }
      });
      return;
    case "DISK_FAILURE_NODE":
      submit({ kind: "DISK_FAILURE", targetId: action.targetId, params: { mode: "FAIL_WRITES" } });
      return;
    case "DISK_RECOVER_NODE":
      submit({ kind: "DISK_RECOVER", targetId: action.targetId, params: {} });
      return;
  }
}

/**
 * Runs a strictly bounded, finite-horizon state exploration directly over live
 * `SimulationEngine` + `RaftNodeComponent` + `BidirectionalNetworkLinkComponent` instances.
 * Never claims unbounded formal proof; reports state-budget exhaustion and frontier honestly.
 */
export function runBoundedRaftStateExploration(
  options: BoundedExplorationOptions = {}
): BoundedExplorationReport {
  const bounds = normalizeBounds(options.bounds);
  const maxEventsPerStep = bounds.maxEventsPerStep ?? 80;
  const strategy: ExplorerSearchStrategy = options.strategy ?? "BFS";
  const harness = createClusterExplorerHarness(bounds, options);

  const epochUs = msToUs(bounds.stepEpochMs);
  const initialSnapshot = harness.engine.snapshot();
  const initialObs = observeHarnessState(harness);

  const visitedProtocolSignatures = new Set<string>([initialObs.protocolSignature]);
  const visitedCanonicalHashes = new Set<string>([initialObs.canonicalStateHash]);
  const actionKindsExercised = new Set<ExplorerActionKind>();
  const protocolTransitionsObserved = new Set<string>();
  const deltaCounters = { roleTransitions: 0, writesCommitted: 0 };

  const frontier: SearchNodeState[] = [
    {
      snapshot: initialSnapshot,
      depth: 0,
      clientOpsUsed: 0,
      crashEventsUsed: 0,
      partitionSwitchesUsed: 0,
      diskFaultsUsed: 0,
      skewApplied: false,
      actions: [],
      observation: initialObs
    }
  ];

  let statesVisited = 1;
  let maxDepthReached = 0;
  let maxTermObserved = initialObs.maxTerm;
  let maxCommitIndexObserved = initialObs.maxCommitIndex;
  let maxVirtualTimeReachedUs: SimTimeUs = initialObs.virtualTimeUs;
  let totalEngineEventsExecuted = 0;
  let epochEventsTruncatedCount = 0;
  let transitionsExercised = 0;
  let exhaustionReason: BoundedExplorationReport["exhaustionReason"] = "FRONTIER_COMPLETE";
  const violations: RaftInvariantViolation[] = [];
  let counterexampleActions: readonly ExplorerActionStep[] | null = null;
  let counterexampleCanonicalHash: string | null = null;

  while (frontier.length > 0) {
    if (statesVisited >= bounds.maxExploredStates) {
      exhaustionReason = "MAX_EXPLORED_STATES";
      break;
    }
    const current = strategy === "DFS" ? frontier.pop() : frontier.shift();
    if (!current) break;

    if (current.depth >= bounds.maxDepth || current.observation.maxTerm >= bounds.maxTerm) {
      continue;
    }

    harness.engine.restore(current.snapshot);
    const candidateActions = generateCandidateActions(harness, current, bounds);

    for (const action of candidateActions) {
      if (statesVisited >= bounds.maxExploredStates) {
        exhaustionReason = "MAX_EXPLORED_STATES";
        break;
      }

      harness.engine.restore(current.snapshot);
      enqueueExplorerAction(harness, action);
      const stepRes = advanceHarnessEpoch(harness.engine, epochUs, maxEventsPerStep);
      totalEngineEventsExecuted += stepRes.processed;
      if (stepRes.truncated) {
        epochEventsTruncatedCount += 1;
      }
      transitionsExercised += 1;
      actionKindsExercised.add(action.kind);

      const nextObs = observeHarnessState(harness);
      const nextDepth = current.depth + 1;
      maxDepthReached = Math.max(maxDepthReached, nextDepth);
      maxTermObserved = Math.max(maxTermObserved, nextObs.maxTerm);
      maxCommitIndexObserved = Math.max(maxCommitIndexObserved, nextObs.maxCommitIndex);
      if (nextObs.virtualTimeUs > maxVirtualTimeReachedUs) {
        maxVirtualTimeReachedUs = nextObs.virtualTimeUs;
      }
      recordTransitionDeltas(current.observation, nextObs, protocolTransitionsObserved, deltaCounters);

      const nextActionPath = [...current.actions, action];
      const syntheticViolation = options.adversarialStepHook
        ? options.adversarialStepHook({
            depth: nextDepth,
            actionPath: nextActionPath,
            observation: nextObs
          })
        : null;
      const violation = syntheticViolation ?? checkCrossNodeSafetyAndMonitor(harness, nextObs);
      if (violation !== null) {
        statesVisited += 1;
        visitedCanonicalHashes.add(nextObs.canonicalStateHash);
        visitedProtocolSignatures.add(nextObs.protocolSignature);
        violations.push(violation);
        counterexampleActions = nextActionPath;
        counterexampleCanonicalHash = nextObs.canonicalStateHash;
        exhaustionReason = "COUNTEREXAMPLE_FOUND";
        break;
      }

      visitedCanonicalHashes.add(nextObs.canonicalStateHash);
      if (!visitedProtocolSignatures.has(nextObs.protocolSignature)) {
        visitedProtocolSignatures.add(nextObs.protocolSignature);
        statesVisited += 1;

        if (nextDepth < bounds.maxDepth) {
          const nextSnapshot = harness.engine.snapshot();
          frontier.push({
            snapshot: nextSnapshot,
            depth: nextDepth,
            clientOpsUsed:
              current.clientOpsUsed +
              (action.kind === "CLIENT_WRITE" || action.kind === "CLIENT_READ_LOG" ? 1 : 0),
            crashEventsUsed: current.crashEventsUsed + (action.kind === "CRASH_NODE" ? 1 : 0),
            partitionSwitchesUsed:
              current.partitionSwitchesUsed +
              (action.kind === "DISCONNECT_LINK_BOTH" ||
              action.kind === "DISCONNECT_LINK_FORWARD" ||
              action.kind === "RECONNECT_LINK"
                ? 1
                : 0),
            diskFaultsUsed: current.diskFaultsUsed + (action.kind === "DISK_FAILURE_NODE" ? 1 : 0),
            skewApplied: current.skewApplied || action.kind === "TRIGGER_SPLIT_SKEW",
            actions: nextActionPath,
            observation: nextObs
          });
        }
      }
    }

    if (exhaustionReason === "COUNTEREXAMPLE_FOUND") {
      break;
    }
  }

  return {
    configuredBounds: bounds,
    strategy,
    exhaustiveVerificationClaimed: false,
    statesVisited,
    uniqueCanonicalStates: visitedCanonicalHashes.size,
    uniqueProtocolStates: visitedProtocolSignatures.size,
    maxDepthReached,
    maxTermObserved,
    maxCommitIndexObserved,
    transitionsExercised,
    distinctActionKindsExercised: [...actionKindsExercised].sort(),
    distinctProtocolTransitionsObserved: [...protocolTransitionsObserved].sort(),
    roleTransitionsObserved: deltaCounters.roleTransitions,
    clientWritesCommittedObserved: deltaCounters.writesCommitted,
    budgetExhausted:
      exhaustionReason === "MAX_EXPLORED_STATES" ||
      (exhaustionReason !== "COUNTEREXAMPLE_FOUND" && frontier.length > 0),
    exhaustionReason,
    unexploredFrontierCount: frontier.length,
    epochEventsTruncated: epochEventsTruncatedCount > 0,
    epochEventsTruncatedCount,
    maxEventsPerStep,
    abstractionsDisclosed: [
      "Finite-horizon BFS/DFS over fixed stepEpochMs chunks and maxEventsPerStep cap (not exhaustive state-space verification)",
      "Pending timer ordering summarized by next event timestamp only (not full priority-heap serialization inside protocolSignature)",
      "Fault candidate generation selects representative target node/link per step rather than all combinatorial node/link subsets",
      "Fixed odd cluster size {3,5} with DURABLE_ATOMIC_FSYNC only (no Byzantine or dynamic membership)"
    ],
    invariantViolations: violations,
    counterexampleActions,
    counterexampleCanonicalHash,
    maxVirtualTimeReachedUs,
    totalEngineEventsExecuted
  };
}

/**
 * Deterministic 1-minimal delta-debugging minimizer preserving original item order.
 */
export function minimizeSequenceDeltaDebug<T>(
  items: readonly T[],
  reproducesFailure: (candidate: readonly T[]) => boolean
): MinimizeResult<T> {
  if (items.length === 0) {
    return {
      originalCount: 0,
      minimizedCount: 0,
      minimized: [],
      removedIndices: [],
      checksExecuted: 0,
      oneMinimalVerified: true
    };
  }

  const indexed = items.map((item, idx) => ({ item, idx }));
  const cache = new Map<string, boolean>();
  let checksExecuted = 0;

  const check = (subset: ReadonlyArray<{ readonly item: T; readonly idx: number }>): boolean => {
    const key = subset.map((s) => String(s.idx)).join(",");
    const cached = cache.get(key);
    if (cached !== undefined) return cached;
    checksExecuted += 1;
    const res = reproducesFailure(subset.map((s) => s.item));
    cache.set(key, res);
    return res;
  };

  let current = indexed;
  let n = 2;

  while (current.length > 0 && n <= current.length) {
    const chunkSize = Math.ceil(current.length / n);
    let reduced = false;

    for (let start = 0; start < current.length; start += chunkSize) {
      const end = Math.min(current.length, start + chunkSize);
      const complement = [...current.slice(0, start), ...current.slice(end)];
      if (complement.length > 0 && check(complement)) {
        current = complement;
        n = Math.max(2, n - 1);
        reduced = true;
        break;
      }
      const sliceOnly = current.slice(start, end);
      if (sliceOnly.length < current.length && sliceOnly.length > 0 && check(sliceOnly)) {
        current = sliceOnly;
        n = 2;
        reduced = true;
        break;
      }
    }

    if (!reduced) {
      if (n >= current.length) break;
      n = Math.min(current.length, n * 2);
    }
  }

  // Final deterministic 1-minimal verification pass (handles non-monotonic or singleton edge cases cleanly)
  for (let i = current.length - 1; i >= 0; i--) {
    const withoutI = [...current.slice(0, i), ...current.slice(i + 1)];
    if (check(withoutI)) {
      current = withoutI;
    }
  }

  const keptIndices = new Set(current.map((entry) => entry.idx));
  const removedIndices: number[] = [];
  for (let i = 0; i < items.length; i++) {
    if (!keptIndices.has(i)) removedIndices.push(i);
  }

  return {
    originalCount: items.length,
    minimizedCount: current.length,
    minimized: current.map((entry) => entry.item),
    removedIndices,
    checksExecuted,
    oneMinimalVerified: true
  };
}

export function minimizeFaultSchedule(
  faults: readonly ScheduledFault[],
  reproducesFailure: (candidate: readonly ScheduledFault[]) => boolean
): MinimizeResult<ScheduledFault> {
  return minimizeSequenceDeltaDebug(faults, reproducesFailure);
}

export function minimizeExplorerActionPath(
  actions: readonly ExplorerActionStep[],
  reproducesFailure: (candidate: readonly ExplorerActionStep[]) => boolean
): MinimizeResult<ExplorerActionStep> {
  return minimizeSequenceDeltaDebug(actions, reproducesFailure);
}

export function replayExplorerActions(
  actions: readonly ExplorerActionStep[],
  options: BoundedExplorationOptions = {}
): {
  readonly observation: ExplorerProtocolObservation;
  readonly violation: RaftInvariantViolation | null;
  readonly serializedActionsJson: string;
} {
  const bounds = normalizeBounds(options.bounds);
  const harness = createClusterExplorerHarness(bounds, options);
  const epochUs = msToUs(bounds.stepEpochMs);
  for (let i = 0; i < actions.length; i++) {
    const action = actions[i];
    if (!action) continue;
    enqueueExplorerAction(harness, action);
    advanceHarnessEpoch(harness.engine, epochUs);
  }
  const observation = observeHarnessState(harness);
  const violation = checkCrossNodeSafetyAndMonitor(harness, observation);
  return {
    observation,
    violation,
    serializedActionsJson: canonicalStringify(actions)
  };
}
