import { describe, expect, it } from "vitest";
import { ParadoxError, SimulationEngine, asSimTimeUs, type StepBatchOptions } from "@paradox/core";
import {
  externalCommandToFaultPayload,
  type FaultSchedulerComponent,
  type FaultSchedulerSnapshot
} from "@paradox/faults";
import type { MetricsCollector, CollectorSerializedState } from "@paradox/metrics";
import type { CircuitBreaker, ValidatedCircuitBreakerConfig } from "@paradox/resilience";
import {
  LinkDirectory,
  selectConsensusRedirectPeer,
  sendOverLink,
  type ApplicationServerComponent,
  type AppServerSerializedSnapshot,
  type BidirectionalNetworkLinkComponent,
  type ClientSerializedSnapshot,
  type ClientWorkloadComponent,
  type DatabaseComponent,
  type DatabaseSerializedSnapshot,
  type LinkSerializedSnapshot,
  type LoadBalancerComponent,
  type LoadBalancerSerializedSnapshot,
  type MessageQueueComponent,
  type MessageQueueSerializedSnapshot,
  type QueueInspectionView
} from "@paradox/components";
import {
  RaftInvariantMonitor,
  RaftNodeComponent,
  computeRaftCommandDigest,
  extractConsensusSummaryView,
  type MonitorSerializedSnapshot,
  type PrimarySerializedSnapshot,
  type RaftNodeSerializedSnapshot,
  type ReplicaSerializedSnapshot,
  type ReplicatedPrimaryComponent,
  type ReplicatedReplicaComponent,
  type ReplicationConsistencyMonitor
} from "../src/index.js";

describe("@paradox/protocols P6.0 baseline remediation regressions", () => {
  it("scopes extractConsensusSummaryView strictly to queried cluster nodes and clones returned violations (B3-3a / B4-1e)", () => {
    const monitor = new RaftInvariantMonitor();
    const noopLog = [
      {
        index: 1,
        term: 1,
        entryKind: "NOOP" as const,
        commandDigest: computeRaftCommandDigest("NOOP")
      }
    ];
    monitor.recordObservation({
      kind: "LEADERSHIP_ACQUIRED",
      clusterId: "cluster-a",
      branchId: "trunk",
      leaderId: "a1",
      term: 1,
      log: noopLog,
      voterIds: ["a1", "a2"],
      quorumSize: 2,
      timestampUs: asSimTimeUs(10_000),
      eventSeq: 1
    });
    // Record dual-leader ElectionSafety violation in cluster-b on the same monitor
    monitor.recordObservation({
      kind: "LEADERSHIP_ACQUIRED",
      clusterId: "cluster-b",
      branchId: "trunk",
      leaderId: "b1",
      term: 1,
      log: noopLog,
      voterIds: ["b1", "b2"],
      quorumSize: 2,
      timestampUs: asSimTimeUs(10_000),
      eventSeq: 2
    });
    monitor.recordObservation({
      kind: "LEADERSHIP_ACQUIRED",
      clusterId: "cluster-b",
      branchId: "trunk",
      leaderId: "b3",
      term: 1,
      log: noopLog,
      voterIds: ["b2", "b3"],
      quorumSize: 2,
      timestampUs: asSimTimeUs(11_000),
      eventSeq: 3
    });

    const linksA = new LinkDirectory();
    const nodeA1 = new RaftNodeComponent({
      id: "a1",
      clusterId: "cluster-a",
      branchId: "trunk",
      clusterNodeIds: ["a1", "a2", "a3"],
      heartbeatIntervalMs: 50,
      electionTimeoutMinMs: 150,
      electionTimeoutMaxMs: 300,
      links: linksA,
      invariantMonitor: monitor
    });

    const summaryA = extractConsensusSummaryView([nodeA1], monitor);
    expect(summaryA.clusterCount).toBe(1);
    expect(summaryA.invariantViolationsTotal).toBe(0);

    // Mutating returned violations from report must not mutate monitor ledger entries
    const fullBefore = monitor.getReport();
    const clusterBReport = fullBefore.clusters.find((c) => c.clusterId === "cluster-b")!;
    expect(clusterBReport.violations).toHaveLength(1);
    (clusterBReport.violations[0] as { message: string }).message = "tampered";
    const fullAfter = monitor.getReport();
    expect(fullAfter.clusters.find((c) => c.clusterId === "cluster-b")!.violations[0]!.message).not.toBe("tampered");
  });

  it("rejects mismatched clusterId in RaftNodeComponent.restore() (B3-3b)", () => {
    const links = new LinkDirectory();
    const nodeA = new RaftNodeComponent({
      id: "n1",
      clusterId: "cluster-a",
      branchId: "trunk",
      clusterNodeIds: ["n1", "n2", "n3"],
      heartbeatIntervalMs: 50,
      electionTimeoutMinMs: 150,
      electionTimeoutMaxMs: 300,
      links
    });
    const nodeB = new RaftNodeComponent({
      id: "n1",
      clusterId: "cluster-b",
      branchId: "trunk",
      clusterNodeIds: ["n1", "n2", "n3"],
      heartbeatIntervalMs: 50,
      electionTimeoutMinMs: 150,
      electionTimeoutMaxMs: 300,
      links
    });

    const snapB = nodeB.snapshot();
    expect(() => nodeA.restore(snapB)).toThrowError(ParadoxError);
  });

  it("throws structured ParadoxError on missing links/unsupported fault commands and exports public helpers & .d.ts types (B4-2)", () => {
    expect(() =>
      externalCommandToFaultPayload({
        commandSeq: 1,
        atTimeUs: asSimTimeUs(100),
        afterSeq: 0,
        action: { kind: "UNSUPPORTED_KIND", targetId: "n1", params: {} }
      })
    ).toThrowError(ParadoxError);

    const links = new LinkDirectory();
    const engine = new SimulationEngine({
      engineVersion: "0.5.0",
      experimentSchemaVersion: "1.0.0",
      masterSeed: "send-link-err"
    });
    let threwParadox = false;
    engine.registerComponent({
      id: "src-1",
      kind: "probe",
      init: (ctx) => {
        try {
          sendOverLink(ctx, links, {
            messageId: "m1",
            kind: "CLIENT_REQUEST",
            requestId: "r1",
            operation: "READ",
            sourceNodeId: "src-1",
            targetNodeId: "missing-dst",
            replyToNodeId: "src-1",
            causalParentEventId: null
          });
        } catch (err) {
          threwParadox = err instanceof ParadoxError && err.code === "UNKNOWN_LINK";
        }
      },
      onEvent: () => {},
      snapshot: () => ({}),
      restore: () => {}
    });
    // Also attach missing-dst so branch skips missing-target drop guard and hits unregistered link error
    engine.registerComponent({
      id: "missing-dst",
      kind: "probe",
      init: () => {},
      onEvent: () => {},
      snapshot: () => ({}),
      restore: () => {}
    });
    engine.initialize();
    expect(threwParadox).toBe(true);
    expect(typeof selectConsensusRedirectPeer).toBe("function");

    // Compile-time verification that all snapshot/config/inspection return types are publicly named & exported
    const checkMetrics = (m: MetricsCollector): CollectorSerializedState => m.snapshot();
    const checkFaults = (f: FaultSchedulerComponent): FaultSchedulerSnapshot => f.snapshot();
    const checkBreaker = (b: CircuitBreaker): Readonly<ValidatedCircuitBreakerConfig> => b.getConfig();
    const checkClient = (c: ClientWorkloadComponent): ClientSerializedSnapshot => c.snapshot();
    const checkLb = (l: LoadBalancerComponent): LoadBalancerSerializedSnapshot => l.snapshot();
    const checkApp = (a: ApplicationServerComponent): AppServerSerializedSnapshot => a.snapshot();
    const checkDb = (d: DatabaseComponent): DatabaseSerializedSnapshot => d.snapshot();
    const checkMq = (mq: MessageQueueComponent): MessageQueueSerializedSnapshot => mq.snapshot();
    const checkMqInsp = (mq: MessageQueueComponent): QueueInspectionView => mq.getQueueInspection();
    const checkLink = (k: BidirectionalNetworkLinkComponent): LinkSerializedSnapshot => k.snapshot();
    const checkReplMon = (r: ReplicationConsistencyMonitor): MonitorSerializedSnapshot => r.snapshot();
    const checkPrimary = (p: ReplicatedPrimaryComponent): PrimarySerializedSnapshot => p.snapshot();
    const checkReplica = (r: ReplicatedReplicaComponent): ReplicaSerializedSnapshot => r.snapshot();
    const checkRaft = (n: RaftNodeComponent): RaftNodeSerializedSnapshot => n.snapshot();
    const batchOpts: StepBatchOptions = { maxEvents: 10 };
    expect([
      checkMetrics,
      checkFaults,
      checkBreaker,
      checkClient,
      checkLb,
      checkApp,
      checkDb,
      checkMq,
      checkMqInsp,
      checkLink,
      checkReplMon,
      checkPrimary,
      checkReplica,
      checkRaft,
      batchOpts
    ]).toHaveLength(15);
  });
});
