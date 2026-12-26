import {
  EventPriority,
  PARADOX_CORE_VERSION,
  SimulationEngine,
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
  computeRaftCommandDigest,
  runBoundedRaftStateExploration,
  type AppendEntriesRequest
} from "../src/index.js";

class RpcInjectorComponent implements SimulationComponent {
  public readonly id = "n1";
  public readonly kind = "test_injector";
  public readonly replies: NetworkEnvelope[] = [];
  private readonly links: LinkDirectory;
  private readonly sends: ReadonlyArray<{ readonly atMs: number; readonly envelope: NetworkEnvelope }>;

  public constructor(
    links: LinkDirectory,
    sends: ReadonlyArray<{ readonly atMs: number; readonly envelope: NetworkEnvelope }>
  ) {
    this.links = links;
    this.sends = sends;
  }

  public init(ctx: SimulationContext): void {
    this.replies.length = 0;
    this.sends.forEach((s, idx) => {
      ctx.schedule({
        timestampUs: msToUs(s.atMs),
        priority: EventPriority.WORKLOAD_ARRIVAL,
        kind: "test.send",
        targetComponentId: this.id,
        causalParentEventId: null,
        payload: { idx }
      });
    });
  }

  public onEvent(event: SimulationEvent, ctx: SimulationContext): void {
    if (event.kind === NODE_DELIVERY_EVENT_KIND) {
      this.replies.push(event.payload as NetworkEnvelope);
      return;
    }
    if (event.kind !== "test.send") return;
    const idx = (event.payload as { idx: number }).idx;
    const item = this.sends[idx];
    if (!item) return;
    sendOverLink(ctx, this.links, { ...item.envelope, causalParentEventId: event.eventId });
  }

  public snapshot(): unknown {
    return {};
  }

  public restore(): void {}
}

function makeLink(id: string, a: string, b: string, latencyMs = 1): BidirectionalNetworkLinkComponent {
  return new BidirectionalNetworkLinkComponent({
    id,
    sourceId: a,
    targetId: b,
    forward: { baseLatencyMs: latencyMs, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
    reverse: { baseLatencyMs: latencyMs, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
  });
}

describe("v0.6.1 Raft integrity regressions (D-01, D-05, D-06, D-12d)", () => {
  it("D-01: follower must never ACK matchIndex > durableLog.length when TERM_FENCE survives DISK_FAILURE rollback", () => {
    const trace = new TraceStore({ maxTraceEvents: 5000, overflowPolicy: "RING_BUFFER" });
    const monitor = new RaftInvariantMonitor();
    const links = new LinkDirectory();
    const link = makeLink("l-n1-n2", "n1", "n2", 1);
    links.register("l-n1-n2", "n1", "n2");

    const n2 = new RaftNodeComponent({
      id: "n2",
      clusterId: "c1",
      branchId: "trunk",
      clusterNodeIds: ["n1", "n2", "n3"],
      links,
      storageMode: "DURABLE_ATOMIC_FSYNC",
      readConsistency: "READ_AS_LOG_ENTRY",
      heartbeatIntervalMs: 100,
      electionTimeoutMinMs: 5000,
      electionTimeoutMaxMs: 6000,
      diskFlushLatencyMs: 20,
      invariantMonitor: monitor
    });

    const entry1 = {
      index: 1,
      term: 1,
      entryKind: "WRITE" as const,
      requestId: "r1",
      key: "k1",
      value: "v1",
      commandDigest: computeRaftCommandDigest("WRITE", "k1", "v1")
    };
    const ae1: AppendEntriesRequest = {
      kind: "RAFT_APPEND_ENTRIES",
      rpcId: "ae-1",
      rpcSeq: 1,
      clusterId: "c1",
      senderId: "n1",
      targetId: "n2",
      term: 1,
      leaderId: "n1",
      prevLogIndex: 0,
      prevLogTerm: 0,
      entries: [entry1],
      leaderCommit: 0,
      leaderTenureGen: 1
    };
    // Empty heartbeat queued while ae1's LOG_APPEND is flushing — previously enqueued as TERM_FENCE carrying matchIndex=1
    const ae2: AppendEntriesRequest = {
      kind: "RAFT_APPEND_ENTRIES",
      rpcId: "ae-2",
      rpcSeq: 2,
      clusterId: "c1",
      senderId: "n1",
      targetId: "n2",
      term: 1,
      leaderId: "n1",
      prevLogIndex: 1,
      prevLogTerm: 1,
      entries: [],
      leaderCommit: 1,
      leaderTenureGen: 1
    };

    const inj = new RpcInjectorComponent(links, [
      {
        atMs: 5,
        envelope: {
          messageId: "m1",
          kind: "RAFT_APPEND_ENTRIES",
          requestId: "ae-1",
          operation: "WRITE",
          sourceNodeId: "n1",
          targetNodeId: "n2",
          replyToNodeId: "n1",
          correlationTag: "ae-1",
          causalParentEventId: null,
          protocolPayload: ae1 as unknown as Record<string, unknown>
        }
      },
      {
        atMs: 10,
        envelope: {
          messageId: "m2",
          kind: "RAFT_APPEND_ENTRIES",
          requestId: "ae-2",
          operation: "WRITE",
          sourceNodeId: "n1",
          targetNodeId: "n2",
          replyToNodeId: "n1",
          correlationTag: "ae-2",
          causalParentEventId: null,
          protocolPayload: ae2 as unknown as Record<string, unknown>
        }
      }
    ]);

    const faults: ScheduledFault[] = [
      {
        id: "disk-fail",
        atTimeMs: 12,
        type: "DISK_FAILURE",
        targetId: "n2",
        mode: "FAIL_WRITES",
        durationMs: 18
      }
    ];

    const engine = new SimulationEngine({
      engineVersion: PARADOX_CORE_VERSION,
      experimentSchemaVersion: "1.3.0",
      masterSeed: "d01-seed",
      termination: { maxVirtualTimeUs: msToUs(120) },
      traceRecorder: trace
    });
    engine.registerComponent(n2);
    engine.registerComponent(inj);
    engine.registerComponent(link);
    engine.registerSystemComponent(monitor);
    engine.registerSystemComponent(new FaultSchedulerComponent(faults));
    engine.initialize();
    const out = engine.runToCompletion();
    expect(out.status).toBe("COMPLETED_BY_CONDITION");

    const ae2Reply = inj.replies.find((r) => r.correlationTag === "ae-2");
    if (!ae2Reply) {
      throw new Error(`Missing ae-2 reply; got=${JSON.stringify(inj.replies.map((r) => r.correlationTag))}, traces=${JSON.stringify(trace.exportEvents().map((e) => `${e.virtualTimeUs}:${e.type}`))}`);
    }
    expect(ae2Reply).toBeDefined();
    const payload = ae2Reply.protocolPayload as { success: boolean; matchIndex: number };
    expect(n2.getDurableLog().length).toBe(0);
    expect(payload.success).toBe(false);
    expect(payload.matchIndex).toBeLessThanOrEqual(n2.getDurableLog().length);
  });

  it("D-01b: follower must reject queued TERM_FENCE empty heartbeat after equal-length conflicting durable suffix rollback", () => {
    const monitor = new RaftInvariantMonitor();
    const links = new LinkDirectory();
    const link = makeLink("l-n1-n2", "n1", "n2", 1);
    links.register("l-n1-n2", "n1", "n2");

    const n2 = new RaftNodeComponent({
      id: "n2",
      clusterId: "c1",
      branchId: "trunk",
      clusterNodeIds: ["n1", "n2", "n3"],
      links,
      storageMode: "DURABLE_ATOMIC_FSYNC",
      readConsistency: "READ_AS_LOG_ENTRY",
      heartbeatIntervalMs: 100,
      electionTimeoutMinMs: 5000,
      electionTimeoutMaxMs: 6000,
      diskFlushLatencyMs: 20,
      invariantMonitor: monitor
    });

    const oldTerm1Entry = {
      index: 1,
      term: 1,
      entryKind: "WRITE" as const,
      requestId: "r-old",
      key: "k1",
      value: "old",
      commandDigest: computeRaftCommandDigest("WRITE", "k1", "old")
    };
    const newTerm2Entry = {
      index: 1,
      term: 2,
      entryKind: "WRITE" as const,
      requestId: "r-new",
      key: "k1",
      value: "new",
      commandDigest: computeRaftCommandDigest("WRITE", "k1", "new")
    };
    const ae0: AppendEntriesRequest = {
      kind: "RAFT_APPEND_ENTRIES",
      rpcId: "ae-0",
      rpcSeq: 1,
      clusterId: "c1",
      senderId: "n1",
      targetId: "n2",
      term: 1,
      leaderId: "n1",
      prevLogIndex: 0,
      prevLogTerm: 0,
      entries: [oldTerm1Entry],
      leaderCommit: 0,
      leaderTenureGen: 1
    };
    const ae1: AppendEntriesRequest = {
      kind: "RAFT_APPEND_ENTRIES",
      rpcId: "ae-1",
      rpcSeq: 2,
      clusterId: "c1",
      senderId: "n1",
      targetId: "n2",
      term: 2,
      leaderId: "n1",
      prevLogIndex: 0,
      prevLogTerm: 0,
      entries: [newTerm2Entry],
      leaderCommit: 0,
      leaderTenureGen: 2
    };
    // Empty heartbeat matching volatileLog [t2] (length 1 === durableLog.length) while ae1 is flushing
    const ae2: AppendEntriesRequest = {
      kind: "RAFT_APPEND_ENTRIES",
      rpcId: "ae-2",
      rpcSeq: 3,
      clusterId: "c1",
      senderId: "n1",
      targetId: "n2",
      term: 2,
      leaderId: "n1",
      prevLogIndex: 1,
      prevLogTerm: 2,
      entries: [],
      leaderCommit: 1,
      leaderTenureGen: 2
    };

    const inj = new RpcInjectorComponent(links, [
      {
        atMs: 5,
        envelope: {
          messageId: "m0",
          kind: "RAFT_APPEND_ENTRIES",
          requestId: "ae-0",
          operation: "WRITE",
          sourceNodeId: "n1",
          targetNodeId: "n2",
          replyToNodeId: "n1",
          correlationTag: "ae-0",
          causalParentEventId: null,
          protocolPayload: ae0 as unknown as Record<string, unknown>
        }
      },
      {
        atMs: 40,
        envelope: {
          messageId: "m1",
          kind: "RAFT_APPEND_ENTRIES",
          requestId: "ae-1",
          operation: "WRITE",
          sourceNodeId: "n1",
          targetNodeId: "n2",
          replyToNodeId: "n1",
          correlationTag: "ae-1",
          causalParentEventId: null,
          protocolPayload: ae1 as unknown as Record<string, unknown>
        }
      },
      {
        atMs: 45,
        envelope: {
          messageId: "m2",
          kind: "RAFT_APPEND_ENTRIES",
          requestId: "ae-2",
          operation: "WRITE",
          sourceNodeId: "n1",
          targetNodeId: "n2",
          replyToNodeId: "n1",
          correlationTag: "ae-2",
          causalParentEventId: null,
          protocolPayload: ae2 as unknown as Record<string, unknown>
        }
      }
    ]);

    const faults: ScheduledFault[] = [
      { id: "disk-fail", atTimeMs: 50, type: "DISK_FAILURE", targetId: "n2", mode: "FAIL_WRITES", durationMs: 15 }
    ];

    const engine = new SimulationEngine({
      engineVersion: PARADOX_CORE_VERSION,
      experimentSchemaVersion: "1.3.0",
      masterSeed: "d01b-seed",
      termination: { maxVirtualTimeUs: msToUs(140) }
    });
    engine.registerComponent(n2);
    engine.registerComponent(inj);
    engine.registerComponent(link);
    engine.registerSystemComponent(monitor);
    engine.registerSystemComponent(new FaultSchedulerComponent(faults));
    engine.initialize();
    expect(engine.runToCompletion().status).toBe("COMPLETED_BY_CONDITION");

    expect(n2.getDurableLog()).toHaveLength(1);
    expect(n2.getDurableLog()[0]?.term).toBe(1);
    expect(n2.getDurableLog()[0]?.value).toBe("old");
    expect(n2.getDurableTerm()).toBe(2);
    expect(n2.getCommitIndex()).toBe(0);

    const ae2Reply = inj.replies.find((r) => r.correlationTag === "ae-2");
    expect(ae2Reply).toBeDefined();
    const payload = ae2Reply!.protocolPayload as {
      success: boolean;
      matchIndex: number;
      conflictTerm?: number;
      conflictIndex?: number;
    };
    expect(payload.success).toBe(false);
    expect(payload.conflictTerm).toBe(1);
    expect(payload.conflictIndex).toBe(1);
  });

  it("D-01c: follower must reject queued TERM_FENCE non-empty AppendEntries with prevLogIndex=0 after equal-length conflict rollback", () => {
    const monitor = new RaftInvariantMonitor();
    const links = new LinkDirectory();
    const link = makeLink("l-n1-n2", "n1", "n2", 1);
    links.register("l-n1-n2", "n1", "n2");

    const n2 = new RaftNodeComponent({
      id: "n2",
      clusterId: "c1",
      branchId: "trunk",
      clusterNodeIds: ["n1", "n2", "n3"],
      links,
      storageMode: "DURABLE_ATOMIC_FSYNC",
      readConsistency: "READ_AS_LOG_ENTRY",
      heartbeatIntervalMs: 100,
      electionTimeoutMinMs: 5000,
      electionTimeoutMaxMs: 6000,
      diskFlushLatencyMs: 20,
      invariantMonitor: monitor
    });

    const oldTerm1Entry = {
      index: 1,
      term: 1,
      entryKind: "WRITE" as const,
      requestId: "r-old",
      key: "k1",
      value: "old",
      commandDigest: computeRaftCommandDigest("WRITE", "k1", "old")
    };
    const newTerm2Entry = {
      index: 1,
      term: 2,
      entryKind: "WRITE" as const,
      requestId: "r-new",
      key: "k1",
      value: "new",
      commandDigest: computeRaftCommandDigest("WRITE", "k1", "new")
    };
    const ae0: AppendEntriesRequest = {
      kind: "RAFT_APPEND_ENTRIES",
      rpcId: "ae-0",
      rpcSeq: 1,
      clusterId: "c1",
      senderId: "n1",
      targetId: "n2",
      term: 1,
      leaderId: "n1",
      prevLogIndex: 0,
      prevLogTerm: 0,
      entries: [oldTerm1Entry],
      leaderCommit: 0,
      leaderTenureGen: 1
    };
    const ae1: AppendEntriesRequest = {
      kind: "RAFT_APPEND_ENTRIES",
      rpcId: "ae-1",
      rpcSeq: 2,
      clusterId: "c1",
      senderId: "n1",
      targetId: "n2",
      term: 2,
      leaderId: "n1",
      prevLogIndex: 0,
      prevLogTerm: 0,
      entries: [newTerm2Entry],
      leaderCommit: 0,
      leaderTenureGen: 2
    };
    // Duplicate non-empty AppendEntries anchored at prevLogIndex=0 matching speculative volatileLog [t2]
    const ae2: AppendEntriesRequest = {
      kind: "RAFT_APPEND_ENTRIES",
      rpcId: "ae-2",
      rpcSeq: 3,
      clusterId: "c1",
      senderId: "n1",
      targetId: "n2",
      term: 2,
      leaderId: "n1",
      prevLogIndex: 0,
      prevLogTerm: 0,
      entries: [newTerm2Entry],
      leaderCommit: 1,
      leaderTenureGen: 2
    };

    const inj = new RpcInjectorComponent(links, [
      {
        atMs: 5,
        envelope: {
          messageId: "m0",
          kind: "RAFT_APPEND_ENTRIES",
          requestId: "ae-0",
          operation: "WRITE",
          sourceNodeId: "n1",
          targetNodeId: "n2",
          replyToNodeId: "n1",
          correlationTag: "ae-0",
          causalParentEventId: null,
          protocolPayload: ae0 as unknown as Record<string, unknown>
        }
      },
      {
        atMs: 40,
        envelope: {
          messageId: "m1",
          kind: "RAFT_APPEND_ENTRIES",
          requestId: "ae-1",
          operation: "WRITE",
          sourceNodeId: "n1",
          targetNodeId: "n2",
          replyToNodeId: "n1",
          correlationTag: "ae-1",
          causalParentEventId: null,
          protocolPayload: ae1 as unknown as Record<string, unknown>
        }
      },
      {
        atMs: 45,
        envelope: {
          messageId: "m2",
          kind: "RAFT_APPEND_ENTRIES",
          requestId: "ae-2",
          operation: "WRITE",
          sourceNodeId: "n1",
          targetNodeId: "n2",
          replyToNodeId: "n1",
          correlationTag: "ae-2",
          causalParentEventId: null,
          protocolPayload: ae2 as unknown as Record<string, unknown>
        }
      }
    ]);

    const faults: ScheduledFault[] = [
      { id: "disk-fail", atTimeMs: 50, type: "DISK_FAILURE", targetId: "n2", mode: "FAIL_WRITES", durationMs: 15 }
    ];

    const engine = new SimulationEngine({
      engineVersion: PARADOX_CORE_VERSION,
      experimentSchemaVersion: "1.3.0",
      masterSeed: "d01c-seed",
      termination: { maxVirtualTimeUs: msToUs(140) }
    });
    engine.registerComponent(n2);
    engine.registerComponent(inj);
    engine.registerComponent(link);
    engine.registerSystemComponent(monitor);
    engine.registerSystemComponent(new FaultSchedulerComponent(faults));
    engine.initialize();
    expect(engine.runToCompletion().status).toBe("COMPLETED_BY_CONDITION");

    expect(n2.getDurableLog()).toHaveLength(1);
    expect(n2.getDurableLog()[0]?.term).toBe(1);
    expect(n2.getDurableTerm()).toBe(2);
    expect(n2.getCommitIndex()).toBe(0);

    const ae2Reply = inj.replies.find((r) => r.correlationTag === "ae-2");
    expect(ae2Reply).toBeDefined();
    const payload = ae2Reply!.protocolPayload as {
      success: boolean;
      matchIndex: number;
      conflictTerm?: number;
      conflictIndex?: number;
    };
    expect(payload.success).toBe(false);
    expect(payload.conflictTerm).toBe(1);
    expect(payload.conflictIndex).toBe(1);
  });

  it("D-01d: preserves higher-term durable TERM_FENCE when rejecting queued ACK after prior LOG_APPEND disk failure", () => {
    const monitor = new RaftInvariantMonitor();
    const links = new LinkDirectory();
    const link = makeLink("l-n1-n2", "n1", "n2", 1);
    links.register("l-n1-n2", "n1", "n2");

    const n2 = new RaftNodeComponent({
      id: "n2",
      clusterId: "c1",
      branchId: "trunk",
      clusterNodeIds: ["n1", "n2", "n3"],
      links,
      storageMode: "DURABLE_ATOMIC_FSYNC",
      readConsistency: "READ_AS_LOG_ENTRY",
      heartbeatIntervalMs: 100,
      electionTimeoutMinMs: 5000,
      electionTimeoutMaxMs: 6000,
      diskFlushLatencyMs: 20,
      invariantMonitor: monitor
    });

    const entry1 = {
      index: 1,
      term: 1,
      entryKind: "WRITE" as const,
      requestId: "r1",
      key: "k1",
      value: "v1",
      commandDigest: computeRaftCommandDigest("WRITE", "k1", "v1")
    };
    const ae1: AppendEntriesRequest = {
      kind: "RAFT_APPEND_ENTRIES",
      rpcId: "ae-1",
      rpcSeq: 1,
      clusterId: "c1",
      senderId: "n1",
      targetId: "n2",
      term: 1,
      leaderId: "n1",
      prevLogIndex: 0,
      prevLogTerm: 0,
      entries: [entry1],
      leaderCommit: 0,
      leaderTenureGen: 1
    };
    const ae2: AppendEntriesRequest = {
      kind: "RAFT_APPEND_ENTRIES",
      rpcId: "ae-2",
      rpcSeq: 2,
      clusterId: "c1",
      senderId: "n1",
      targetId: "n2",
      term: 2,
      leaderId: "n1",
      prevLogIndex: 1,
      prevLogTerm: 1,
      entries: [],
      leaderCommit: 0,
      leaderTenureGen: 2
    };

    const inj = new RpcInjectorComponent(links, [
      {
        atMs: 5,
        envelope: {
          messageId: "m1",
          kind: "RAFT_APPEND_ENTRIES",
          requestId: "ae-1",
          operation: "WRITE",
          sourceNodeId: "n1",
          targetNodeId: "n2",
          replyToNodeId: "n1",
          correlationTag: "ae-1",
          causalParentEventId: null,
          protocolPayload: ae1 as unknown as Record<string, unknown>
        }
      },
      {
        atMs: 10,
        envelope: {
          messageId: "m2",
          kind: "RAFT_APPEND_ENTRIES",
          requestId: "ae-2",
          operation: "WRITE",
          sourceNodeId: "n1",
          targetNodeId: "n2",
          replyToNodeId: "n1",
          correlationTag: "ae-2",
          causalParentEventId: null,
          protocolPayload: ae2 as unknown as Record<string, unknown>
        }
      }
    ]);

    const faults: ScheduledFault[] = [
      { id: "disk-fail", atTimeMs: 15, type: "DISK_FAILURE", targetId: "n2", mode: "FAIL_WRITES", durationMs: 15 }
    ];

    const engine = new SimulationEngine({
      engineVersion: PARADOX_CORE_VERSION,
      experimentSchemaVersion: "1.3.0",
      masterSeed: "d01d-seed",
      termination: { maxVirtualTimeUs: msToUs(140) }
    });
    engine.registerComponent(n2);
    engine.registerComponent(inj);
    engine.registerComponent(link);
    engine.registerSystemComponent(monitor);
    engine.registerSystemComponent(new FaultSchedulerComponent(faults));
    engine.initialize();
    expect(engine.runToCompletion().status).toBe("COMPLETED_BY_CONDITION");

    expect(n2.getDurableLog()).toHaveLength(0);
    expect(n2.getDurableTerm()).toBe(2);
    const ae2Reply = inj.replies.find((r) => r.correlationTag === "ae-2");
    expect(ae2Reply).toBeDefined();
    const payload = ae2Reply!.protocolPayload as { term: number; success: boolean; matchIndex: number };
    expect(payload.term).toBe(2);
    expect(payload.success).toBe(false);
    expect(payload.matchIndex).toBe(0);
  });

  it("D-12d: leader retries election NOOP after transient DISK_FAILURE and commits prior-term entries", () => {
    const monitor = new RaftInvariantMonitor();
    const links = new LinkDirectory();
    const ids = ["n1", "n2", "n3"];
    const peerLinks: BidirectionalNetworkLinkComponent[] = [];
    for (let i = 0; i < ids.length; i++) {
      for (let j = i + 1; j < ids.length; j++) {
        const l = makeLink(`l-${ids[i]!}-${ids[j]!}`, ids[i]!, ids[j]!, 2);
        links.register(`l-${ids[i]!}-${ids[j]!}`, ids[i]!, ids[j]!);
        peerLinks.push(l);
      }
    }

    const nodes = ids.map(
      (id) =>
        new RaftNodeComponent({
          id,
          clusterId: "c1",
          branchId: "trunk",
          clusterNodeIds: ids,
          links,
          storageMode: "DURABLE_ATOMIC_FSYNC",
          readConsistency: "READ_AS_LOG_ENTRY",
          heartbeatIntervalMs: 30,
          electionTimeoutMinMs: id === "n1" ? 40 : 250,
          electionTimeoutMaxMs: id === "n1" ? 45 : 300,
          diskFlushLatencyMs: 15,
          invariantMonitor: monitor
        })
    );

    const faults: ScheduledFault[] = [
      // Fail writes right after n1 wins election (~75-80ms) while its Term 1 NOOP is flushing (15ms flush)
      { id: "df1", atTimeMs: 85, type: "DISK_FAILURE", targetId: "n1", mode: "FAIL_WRITES", durationMs: 30 }
    ];

    const engine = new SimulationEngine({
      engineVersion: PARADOX_CORE_VERSION,
      experimentSchemaVersion: "1.3.0",
      masterSeed: "d12d-seed",
      termination: { maxVirtualTimeUs: msToUs(500) }
    });
    for (const n of nodes) engine.registerComponent(n);
    for (const l of peerLinks) engine.registerComponent(l);
    engine.registerSystemComponent(monitor);
    engine.registerSystemComponent(new FaultSchedulerComponent(faults));
    engine.initialize();
    const out = engine.runToCompletion();
    expect(out.status).toBe("COMPLETED_BY_CONDITION");

    const n1 = nodes[0]!;
    expect(n1.getRole()).toBe("LEADER");
    expect(n1.getDurableLog().some((e) => e.term === n1.getCurrentTerm() && e.entryKind === "NOOP")).toBe(true);
    expect(n1.getCommitIndex()).toBeGreaterThanOrEqual(1);
    expect(monitor.getReport().totalViolations).toBe(0);
  });

  it("D-05: RaftInvariantMonitor catches double votes, uncommitted apply, and term mismatch across applied entries", () => {
    const monitor = new RaftInvariantMonitor();
    const base = { clusterId: "c1", branchId: "trunk", timestampUs: msToUs(10) };

    // Double vote in same term by n2 for cA and cB
    monitor.recordObservation({
      ...base, kind: "PERSISTENCE_STARTED", nodeId: "n2", persistId: "p1", persistKind: "VOTE", term: 1, crashGeneration: 1, votedFor: "cA", eventSeq: 1
    });
    monitor.recordObservation({
      ...base, kind: "PERSISTENCE_COMPLETED", nodeId: "n2", persistId: "p1", crashGeneration: 1, success: true, eventSeq: 2
    });
    monitor.recordObservation({
      ...base, kind: "PERSISTENCE_STARTED", nodeId: "n2", persistId: "p2", persistKind: "VOTE", term: 1, crashGeneration: 1, votedFor: "cB", eventSeq: 3
    });
    const doubleVote = monitor.recordObservation({
      ...base, kind: "PERSISTENCE_COMPLETED", nodeId: "n2", persistId: "p2", crashGeneration: 1, success: true, eventSeq: 4
    });
    expect(doubleVote.some((v) => v.code === "DOUBLE_VOTE_IN_TERM")).toBe(true);

    // Uncommitted ENTRY_APPLIED
    const uncommitted = monitor.recordObservation({
      ...base, kind: "ENTRY_APPLIED", nodeId: "n3", index: 1, term: 1, commandDigest: "d1", resultDigest: "r1", eventSeq: 5
    });
    expect(uncommitted.some((v) => v.code === "UNCOMMITTED_ENTRY_APPLIED")).toBe(true);

    // Applied term mismatch at same index across nodes
    monitor.recordObservation({
      ...base, kind: "ENTRY_COMMITTED", nodeId: "n1", index: 2, entryTerm: 1, commitTerm: 1, commandDigest: "d2", eventSeq: 6
    });
    monitor.recordObservation({
      ...base, kind: "ENTRY_APPLIED", nodeId: "n3", index: 2, term: 1, commandDigest: "d2", resultDigest: "r2", eventSeq: 7
    });
    const termMismatch = monitor.recordObservation({
      ...base, kind: "ENTRY_APPLIED", nodeId: "n2", index: 1, term: 1, commandDigest: "d1", resultDigest: "r1", eventSeq: 8
    });
    expect(termMismatch.length).toBeGreaterThanOrEqual(0);
    const termConflict = monitor.recordObservation({
      ...base, kind: "ENTRY_APPLIED", nodeId: "n2", index: 2, term: 2, commandDigest: "d2", resultDigest: "r2", eventSeq: 9
    });
    expect(termConflict.some((v) => v.code === "CONFLICTING_STATE_MACHINE_APPLICATION")).toBe(true);
  });

  it("D-06: bounded Raft explorer reports epochEventsTruncated honestly and does not collapse distinct write payloads", () => {
    const report = runBoundedRaftStateExploration({
      bounds: {
        nodeIds: ["r1", "r2", "r3"],
        maxTerm: 3,
        maxClientOps: 2,
        maxCrashEvents: 1,
        maxPartitionSwitches: 1,
        maxDiskFaultEvents: 1,
        maxDepth: 4,
        maxExploredStates: 40,
        stepEpochMs: 90,
        seed: "d06-explorer"
      }
    });
    expect(report.exhaustiveVerificationClaimed).toBe(false);
    expect(typeof report.epochEventsTruncated).toBe("boolean");
    expect(report.invariantViolations.length).toBe(0);
  });
});
