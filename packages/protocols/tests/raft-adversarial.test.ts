import {
  EventPriority,
  PARADOX_CORE_VERSION,
  Sfc32Prng,
  SimulationEngine,
  deepCloneJson,
  msToUs,
  type SimulationComponent,
  type SimulationContext,
  type SimulationEvent
} from "@paradox/core";
import {
  BidirectionalNetworkLinkComponent,
  LinkDirectory,
  NODE_DELIVERY_EVENT_KIND,
  sendOverLink,
  type NetworkEnvelope
} from "@paradox/components";
import { FaultSchedulerComponent, type ScheduledFault } from "@paradox/faults";
import { TraceStore } from "@paradox/trace";
import { describe, expect, it } from "vitest";
import {
  RaftInvariantMonitor,
  RaftNodeComponent,
  minimizeExplorerActionPath,
  minimizeFaultSchedule,
  replayExplorerActions,
  runBoundedRaftStateExploration
} from "../src/index.js";

class AdversarialWorkloadComponent implements SimulationComponent {
  public readonly id: string;
  public readonly kind = "adversarial_client";
  public replies: NetworkEnvelope[] = [];
  private readonly links: LinkDirectory;
  private readonly nodeIds: readonly string[];
  private readonly burstTimesMs: readonly number[];
  private sentSeq = 0;

  public constructor(id: string, links: LinkDirectory, nodeIds: readonly string[], burstTimesMs: readonly number[]) {
    this.id = id;
    this.links = links;
    this.nodeIds = nodeIds;
    this.burstTimesMs = burstTimesMs;
  }

  public init(ctx: SimulationContext): void {
    this.replies = [];
    this.sentSeq = 0;
    for (let i = 0; i < this.burstTimesMs.length; i++) {
      const atMs = this.burstTimesMs[i];
      if (atMs === undefined) continue;
      ctx.schedule({
        timestampUs: msToUs(atMs),
        priority: EventPriority.WORKLOAD_ARRIVAL,
        kind: "adv.burst",
        targetComponentId: this.id,
        causalParentEventId: null,
        payload: { burstIdx: i }
      });
    }
  }

  public onEvent(event: SimulationEvent, ctx: SimulationContext): void {
    if (event.kind === NODE_DELIVERY_EVENT_KIND) {
      this.replies.push(event.payload as NetworkEnvelope);
      return;
    }
    if (event.kind === "adv.burst") {
      const prng = ctx.getPrng(`adv-client:${this.id}`);
      const targetIdx = prng.nextUint32() % this.nodeIds.length;
      const targetNodeId = this.nodeIds[targetIdx];
      if (!targetNodeId) return;
      this.sentSeq += 1;
      const requestId = `${this.id}-req-${String(this.sentSeq)}`;
      const isRead = this.sentSeq % 3 === 0;
      const useStaleRead = isRead && this.sentSeq % 6 === 0;
      sendOverLink(ctx, this.links, {
        messageId: ctx.nextEntityId("adv-msg"),
        kind: "CLIENT_REQUEST",
        requestId,
        operation: isRead ? "READ" : "WRITE",
        sourceNodeId: this.id,
        targetNodeId,
        replyToNodeId: this.id,
        correlationTag: requestId,
        meta: isRead
          ? { key: `k-${String((this.sentSeq % 4) + 1)}` }
          : { key: `k-${String((this.sentSeq % 4) + 1)}`, value: `val-${String(this.sentSeq)}` },
        ...(isRead
          ? { protocolPayload: { readConsistency: useStaleRead ? "STALE_LOCAL_READ" : "READ_AS_LOG_ENTRY" } }
          : {}),
        causalParentEventId: ctx.currentEventId
      });
    }
  }

  public snapshot(): unknown {
    return { sentSeq: this.sentSeq, replies: deepCloneJson(this.replies) };
  }

  public restore(state: unknown): void {
    const raw = state as { readonly sentSeq?: number; readonly replies?: NetworkEnvelope[] };
    this.sentSeq = typeof raw.sentSeq === "number" ? raw.sentSeq : 0;
    this.replies = Array.isArray(raw.replies) ? deepCloneJson(raw.replies) : [];
  }
}

function buildAdversarialSeedFaults(
  seedIdx: number,
  nodeIds: readonly string[],
  linkIds: readonly string[]
): { readonly faults: readonly ScheduledFault[]; readonly burstTimesMs: readonly number[] } {
  const prng = Sfc32Prng.fromSeed(`raft-adv-seed-${String(seedIdx)}`, "fault-matrix");
  const faults: ScheduledFault[] = [];
  const nextInt = (min: number, max: number): number => min + (prng.nextUint32() % (max - min + 1));

  // Generate randomized turmoil during [30ms, 1050ms] with asymmetric links, crashes, skew, and disk faults
  for (let k = 0; k < 10; k++) {
    const atTimeMs = 30 + k * 95 + nextInt(0, 35);
    const roll = prng.nextUint32() % 6;
    const linkId = linkIds[prng.nextUint32() % linkIds.length]!;
    const nodeId = nodeIds[prng.nextUint32() % nodeIds.length]!;
    const dirRoll = prng.nextUint32() % 3;
    const direction = dirRoll === 0 ? "FORWARD" : dirRoll === 1 ? "REVERSE" : "BOTH";

    if (roll === 0) {
      faults.push({
        id: `adv-disc-${String(k)}`,
        atTimeMs,
        type: "LINK_DISCONNECT",
        targetId: linkId,
        direction
      });
    } else if (roll === 1) {
      faults.push({
        id: `adv-loss-${String(k)}`,
        atTimeMs,
        type: "LINK_PACKET_LOSS",
        targetId: linkId,
        direction,
        packetLossRate: 0.25,
        durationMs: 220
      });
    } else if (roll === 2) {
      faults.push({
        id: `adv-crash-${String(k)}`,
        atTimeMs,
        type: "NODE_CRASH",
        targetId: nodeId
      });
      faults.push({
        id: `adv-rec-${String(k)}`,
        atTimeMs: atTimeMs + nextInt(90, 220),
        type: "NODE_RECOVER",
        targetId: nodeId
      });
    } else if (roll === 3) {
      const skewOffset = (prng.nextUint32() % 2 === 0 ? 1 : -1) * nextInt(60, 220);
      faults.push({
        id: `adv-skew-${String(k)}`,
        atTimeMs,
        type: "CLOCK_SKEW",
        targetId: nodeId,
        offsetMs: skewOffset,
        driftPpm: 5_000,
        durationMs: 300
      });
    } else if (roll === 4) {
      faults.push({
        id: `adv-diskslow-${String(k)}`,
        atTimeMs,
        type: "DISK_SLOW_IO",
        targetId: nodeId,
        addedLatencyMs: nextInt(12, 35),
        jitterMs: 5,
        ioScope: "WRITES_ONLY",
        durationMs: 240
      });
    } else {
      faults.push({
        id: `adv-diskfail-${String(k)}`,
        atTimeMs,
        type: "DISK_FAILURE",
        targetId: nodeId,
        mode: prng.nextUint32() % 2 === 0 ? "FAIL_WRITES" : "FAIL_ALL_IO",
        durationMs: 180
      });
    }
  }

  // Heal all links and recover all nodes/disks cleanly at t=1120ms so conditional liveness can be measured separately
  const healAtMs = 1_120;
  for (const linkId of linkIds) {
    faults.push({
      id: `adv-heal-link-${linkId}`,
      atTimeMs: healAtMs,
      type: "LINK_RECONNECT",
      targetId: linkId,
      direction: "BOTH"
    });
  }
  for (const nodeId of nodeIds) {
    faults.push({
      id: `adv-heal-node-${nodeId}`,
      atTimeMs: healAtMs,
      type: "NODE_RECOVER",
      targetId: nodeId
    });
    faults.push({
      id: `adv-heal-disk-${nodeId}`,
      atTimeMs: healAtMs + 5,
      type: "DISK_RECOVER",
      targetId: nodeId
    });
    faults.push({
      id: `adv-heal-skew-${nodeId}`,
      atTimeMs: healAtMs + 5,
      type: "CLOCK_SKEW_RESET",
      targetId: nodeId
    });
  }

  const burstTimesMs = [120, 260, 410, 580, 740, 920, 1_320, 1_520, 1_740];
  return { faults, burstTimesMs };
}

function runAdversarialClusterSeed(seedIdx: number, clusterSize: 3 | 5 | 7): {
  readonly violationsCount: number;
  readonly dualLeadersInSameTerm: number;
  readonly logMatchingFailures: number;
  readonly stateMachineSafetyFailures: number;
  readonly postRecoveryLeaderCount: number;
  readonly postRecoveryMaxTerm: number;
  readonly postRecoveryCommittedCount: number;
} {
  const nodeIds = Array.from({ length: clusterSize }, (_, idx) => `n${String(idx + 1)}`);
  const trace = new TraceStore({
    maxTraceEvents: 25_000,
    overflowPolicy: "RING_BUFFER"
  });
  const engine = new SimulationEngine({
    engineVersion: PARADOX_CORE_VERSION,
    experimentSchemaVersion: "1.3.0",
    masterSeed: `adv-matrix-seed-${String(seedIdx)}`,
    traceRecorder: trace,
    termination: {
      maxVirtualTimeUs: msToUs(2_600),
      stopWhenIdle: false
    },
    limits: {
      maxNodes: 16,
      maxLinks: 48,
      maxVirtualTimeUs: msToUs(10_000),
      maxSimulationEvents: 400_000,
      maxPendingEvents: 15_000,
      maxSameTimestampEvents: 5_000,
      maxQueueDepthPerComponent: 1_000,
      maxTraceEvents: 25_000,
      maxTrackedRequestLatencies: 10_000
    }
  });

  const links = new LinkDirectory();
  const monitor = new RaftInvariantMonitor({
    maxViolationsPerLedger: 100,
    maxHistoryEntries: 10_000
  });
  engine.registerSystemComponent(monitor);

  const nodes: RaftNodeComponent[] = [];
  for (const nodeId of nodeIds) {
    const node = new RaftNodeComponent({
      id: nodeId,
      clusterId: "adv-cluster",
      branchId: "trunk",
      clusterNodeIds: nodeIds,
      storageMode: "DURABLE_ATOMIC_FSYNC",
      readConsistency: "READ_AS_LOG_ENTRY",
      heartbeatIntervalMs: 30,
      electionTimeoutMinMs: 90,
      electionTimeoutMaxMs: 170,
      diskFlushLatencyMs: 1,
      links,
      invariantMonitor: monitor
    });
    nodes.push(node);
    engine.registerComponent(node);
  }

  const peerLinkIds: string[] = [];
  for (let i = 0; i < nodeIds.length; i++) {
    for (let j = i + 1; j < nodeIds.length; j++) {
      const a = nodeIds[i]!;
      const b = nodeIds[j]!;
      const linkId = `link-${a}-${b}`;
      peerLinkIds.push(linkId);
      links.register(linkId, a, b);
      engine.registerComponent(
        new BidirectionalNetworkLinkComponent({
          id: linkId,
          sourceId: a,
          targetId: b,
          forward: {
            baseLatencyMs: 3,
            jitterMs: 1,
            packetLossRate: 0,
            connectivity: "CONNECTED",
            preserveFifoOrder: true
          },
          reverse: {
            baseLatencyMs: 3,
            jitterMs: 1,
            packetLossRate: 0,
            connectivity: "CONNECTED",
            preserveFifoOrder: true
          }
        })
      );
    }
  }

  const { faults, burstTimesMs } = buildAdversarialSeedFaults(seedIdx, nodeIds, peerLinkIds);
  const client = new AdversarialWorkloadComponent("adv-client-1", links, nodeIds, burstTimesMs);
  engine.registerComponent(client);
  for (const nodeId of nodeIds) {
    const cid = `link-client-${nodeId}`;
    links.register(cid, client.id, nodeId);
    engine.registerComponent(
      new BidirectionalNetworkLinkComponent({
        id: cid,
        sourceId: client.id,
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
      })
    );
  }

  engine.registerSystemComponent(new FaultSchedulerComponent(faults));

  const out = engine.runToCompletion();
  if (out.status !== "COMPLETED_BY_CONDITION") {
    throw new Error(`Unexpected termination status ${out.status} on seed ${String(seedIdx)}`);
  }

  const monitorReport = monitor.getReport();

  // Direct cross-node verification of safety properties on final states
  const leadersByTerm = new Map<number, string>();
  let dualLeadersInSameTerm = 0;
  for (const node of nodes) {
    if (node.getRole() === "LEADER") {
      const t = node.getCurrentTerm();
      const prev = leadersByTerm.get(t);
      if (prev !== undefined && prev !== node.id) {
        dualLeadersInSameTerm += 1;
      }
      leadersByTerm.set(t, node.id);
    }
  }

  let logMatchingFailures = 0;
  let stateMachineSafetyFailures = 0;
  for (let i = 0; i < nodes.length; i++) {
    const a = nodes[i]!;
    const logA = a.getDurableLog();
    for (let j = i + 1; j < nodes.length; j++) {
      const b = nodes[j]!;
      const logB = b.getDurableLog();
      const sharedLen = Math.min(logA.length, logB.length);
      for (let idx = sharedLen - 1; idx >= 0; idx--) {
        if (logA[idx]!.term === logB[idx]!.term) {
          for (let prefix = 0; prefix <= idx; prefix++) {
            const pA = logA[prefix]!;
            const pB = logB[prefix]!;
            if (pA.term !== pB.term || pA.entryKind !== pB.entryKind || pA.commandDigest !== pB.commandDigest) {
              logMatchingFailures += 1;
              break;
            }
          }
          break;
        }
      }
      const sharedApplied = Math.min(a.getLastApplied(), b.getLastApplied());
      for (let idx = 0; idx < sharedApplied; idx++) {
        if (logA[idx]?.commandDigest !== logB[idx]?.commandDigest) {
          stateMachineSafetyFailures += 1;
        }
      }
    }
  }

  const healthyLeaders = nodes.filter(
    (n) => n.getRole() === "LEADER" && n.getTelemetry().availability === "HEALTHY"
  );

  return {
    violationsCount: monitorReport.totalViolations,
    dualLeadersInSameTerm,
    logMatchingFailures,
    stateMachineSafetyFailures,
    postRecoveryLeaderCount: healthyLeaders.length,
    postRecoveryMaxTerm: Math.max(...nodes.map((n) => n.getCurrentTerm())),
    postRecoveryCommittedCount: Math.max(...nodes.map((n) => n.getCommitIndex()))
  };
}

describe("@paradox/protocols P5.6 bounded state exploration, counterexample minimization & 100-seed adversarial matrix", () => {
  it("explores genuine RaftNodeComponent protocol transitions under finite bounds without safety violations", () => {
    const report = runBoundedRaftStateExploration({
      bounds: {
        nodeIds: ["r1", "r2", "r3"],
        maxTerm: 3,
        maxClientOps: 2,
        maxCrashEvents: 2,
        maxPartitionSwitches: 3,
        maxDiskFaultEvents: 1,
        maxDepth: 10,
        maxExploredStates: 280,
        stepEpochMs: 90,
        seed: "p56-bfs-explorer-seed-1"
      },
      strategy: "BFS"
    });

    expect(report.exhaustiveVerificationClaimed).toBe(false);
    expect(report.invariantViolations).toEqual([]);
    expect(report.exhaustionReason).not.toBe("COUNTEREXAMPLE_FOUND");
    expect(report.statesVisited).toBeGreaterThanOrEqual(150);
    expect(report.uniqueCanonicalStates).toBeGreaterThanOrEqual(150);
    expect(report.transitionsExercised).toBeGreaterThanOrEqual(250);
    expect(report.distinctProtocolTransitionsObserved).toContain("ROLE:FOLLOWER->CANDIDATE");
    expect(report.distinctProtocolTransitionsObserved).toContain("ROLE:CANDIDATE->LEADER");
    expect(report.distinctProtocolTransitionsObserved).toContain("ENTRY_COMMITTED");
    expect(report.distinctProtocolTransitionsObserved).toContain("ENTRY_APPLIED");
    expect(report.maxTermObserved).toBeGreaterThanOrEqual(1);
    expect(report.maxCommitIndexObserved).toBeGreaterThanOrEqual(1);

    // Deterministic replay of the explorer itself produces identical metrics
    const replayReport = runBoundedRaftStateExploration({
      bounds: {
        nodeIds: ["r1", "r2", "r3"],
        maxTerm: 3,
        maxClientOps: 2,
        maxCrashEvents: 2,
        maxPartitionSwitches: 3,
        maxDiskFaultEvents: 1,
        maxDepth: 10,
        maxExploredStates: 280,
        stepEpochMs: 90,
        seed: "p56-bfs-explorer-seed-1"
      },
      strategy: "BFS"
    });
    expect(replayReport.statesVisited).toBe(report.statesVisited);
    expect(replayReport.uniqueCanonicalStates).toBe(report.uniqueCanonicalStates);
    expect(replayReport.distinctProtocolTransitionsObserved).toEqual(report.distinctProtocolTransitionsObserved);
  }, 15_000);

  it("reports budget exhaustion and unexplored frontier honestly when exploration cap is hit", () => {
    const capped = runBoundedRaftStateExploration({
      bounds: {
        nodeIds: ["r1", "r2", "r3"],
        maxTerm: 3,
        maxClientOps: 2,
        maxDepth: 10,
        maxExploredStates: 40,
        stepEpochMs: 65,
        seed: "p56-capped-frontier-seed"
      },
      strategy: "BFS"
    });

    expect(capped.exhaustiveVerificationClaimed).toBe(false);
    expect(capped.budgetExhausted).toBe(true);
    expect(capped.exhaustionReason).toBe("MAX_EXPLORED_STATES");
    expect(capped.unexploredFrontierCount).toBeGreaterThan(0);
    expect(capped.statesVisited).toBeGreaterThanOrEqual(40);
  });

  it("discovers synthetic counterexamples during bounded search, replays them identically, and minimizes schedules deterministically", () => {
    const syntheticReport = runBoundedRaftStateExploration({
      bounds: {
        nodeIds: ["r1", "r2", "r3"],
        maxTerm: 3,
        maxClientOps: 2,
        maxDepth: 8,
        maxExploredStates: 400,
        stepEpochMs: 65,
        seed: "p56-synthetic-ce-seed"
      },
      adversarialStepHook: ({ actionPath, observation }) => {
        const hasWrite = actionPath.some((a) => a.kind === "CLIENT_WRITE");
        const hasCrash = actionPath.some((a) => a.kind === "CRASH_NODE");
        if (hasWrite && hasCrash) {
          return {
            invariant: "LEADER_COMPLETENESS",
            code: "SYNTHETIC_COUNTEREXAMPLE_TEST_TRIGGER",
            clusterId: "explorer-cluster",
            branchId: "trunk",
            nodeId: "r1",
            term: observation.maxTerm,
            message: "Synthetic test fault triggered after write+crash sequence",
            timestampUs: observation.virtualTimeUs,
            eventSeq: 1
          };
        }
        return null;
      }
    });

    expect(syntheticReport.exhaustionReason).toBe("COUNTEREXAMPLE_FOUND");
    expect(syntheticReport.invariantViolations).toHaveLength(1);
    expect(syntheticReport.counterexampleActions).not.toBeNull();

    const counterexampleActions = syntheticReport.counterexampleActions!;
    const replayed = replayExplorerActions(counterexampleActions, {
      bounds: {
        nodeIds: ["r1", "r2", "r3"],
        maxTerm: 3,
        maxClientOps: 2,
        maxDepth: 8,
        maxExploredStates: 400,
        stepEpochMs: 65,
        seed: "p56-synthetic-ce-seed"
      }
    });
    expect(replayed.observation.canonicalStateHash).toBe(syntheticReport.counterexampleCanonicalHash);

    const minimizedActions = minimizeExplorerActionPath(counterexampleActions, (candidate) => {
      return (
        candidate.some((a) => a.kind === "CLIENT_WRITE") &&
        candidate.some((a) => a.kind === "CRASH_NODE")
      );
    });
    expect(minimizedActions.oneMinimalVerified).toBe(true);
    expect(minimizedActions.minimizedCount).toBe(2);

    // Fault schedule ddmin minimization test across a 12-fault adversarial schedule with a 2-fault minimal trigger
    const paddedSchedule: ScheduledFault[] = Array.from({ length: 12 }, (_, idx) => ({
      id: `f-${String(idx)}`,
      atTimeMs: (idx + 1) * 40,
      type: "LINK_PACKET_LOSS",
      targetId: "link-n1-n2",
      direction: "BOTH",
      packetLossRate: 0.2,
      durationMs: 30
    }));
    const minimizedSchedule = minimizeFaultSchedule(
      paddedSchedule,
      (candidate) =>
        candidate.some((f) => f.id === "f-3") && candidate.some((f) => f.id === "f-9")
    );
    expect(minimizedSchedule.minimized.map((f) => f.id)).toEqual(["f-3", "f-9"]);
    expect(minimizedSchedule.oneMinimalVerified).toBe(true);
  });

  it("enforces all 5 Raft safety properties + PersistenceBoundary across 100 randomized adversarial seeds (N=3,5,7) and measures post-recovery liveness separately", () => {
    const clusterSizes: Array<3 | 5 | 7> = [];
    for (let i = 0; i < 50; i++) clusterSizes.push(3);
    for (let i = 0; i < 30; i++) clusterSizes.push(5);
    for (let i = 0; i < 20; i++) clusterSizes.push(7);

    let totalSafetyViolations = 0;
    let totalDualLeaders = 0;
    let totalLogMatchingFailures = 0;
    let totalStateMachineFailures = 0;
    let convergedLeaderCount = 0;
    const failedLivenessSeeds: number[] = [];

    for (let seedIdx = 0; seedIdx < clusterSizes.length; seedIdx++) {
      const size = clusterSizes[seedIdx]!;
      const outcome = runAdversarialClusterSeed(seedIdx, size);
      totalSafetyViolations += outcome.violationsCount;
      totalDualLeaders += outcome.dualLeadersInSameTerm;
      totalLogMatchingFailures += outcome.logMatchingFailures;
      totalStateMachineFailures += outcome.stateMachineSafetyFailures;
      if (outcome.postRecoveryLeaderCount === 1 && outcome.postRecoveryCommittedCount >= 1) {
        convergedLeaderCount += 1;
      } else {
        failedLivenessSeeds.push(seedIdx);
      }
    }

    // Zero tolerance for any Raft safety violation across all 100 seeds
    expect(totalSafetyViolations).toBe(0);
    expect(totalDualLeaders).toBe(0);
    expect(totalLogMatchingFailures).toBe(0);
    expect(totalStateMachineFailures).toBe(0);

    // Conditional liveness measured honestly and separately over the 1,480ms healed window (~8.7 max election timeouts)
    expect(convergedLeaderCount).toBeGreaterThanOrEqual(95);
    expect(failedLivenessSeeds.length).toBeLessThanOrEqual(5);
  });
});
