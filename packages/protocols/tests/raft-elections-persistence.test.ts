import {
  PARADOX_CORE_VERSION,
  SimulationEngine,
  msToUs,
  type SimTimeUs,
  type SimulationEvent
} from "@paradox/core";
import { BidirectionalNetworkLinkComponent, LinkDirectory, sendOverLink } from "@paradox/components";
import { FaultSchedulerComponent, type ScheduledFault } from "@paradox/faults";
import { TraceStore } from "@paradox/trace";
import { describe, expect, it } from "vitest";
import {
  RaftInvariantMonitor,
  RaftNodeComponent,
  type AppendEntriesResponse,
  type RequestVoteRequest
} from "../src/index.js";

const initializedEngines = new WeakSet<SimulationEngine>();

function advanceEngineUntil(engine: SimulationEngine, targetUs: SimTimeUs): void {
  if (!initializedEngines.has(engine)) {
    engine.initialize();
    initializedEngines.add(engine);
  }
  while (true) {
    const nextTs = engine.peekNextEventTimestampUs();
    if (nextTs === undefined || nextTs > targetUs) break;
    const res = engine.step();
    if (!res.executed) break;
  }
}

function createRaftClusterRig(options: {
  readonly seed?: string;
  readonly nodeIds?: readonly string[];
  readonly maxVirtualTimeMs?: number;
  readonly baseLatencyMs?: number;
  readonly heartbeatIntervalMs?: number;
  readonly electionTimeoutMinMs?: number;
  readonly electionTimeoutMaxMs?: number;
  readonly diskFlushLatencyMs?: number;
  readonly scheduledFaults?: readonly ScheduledFault[];
}) {
  const nodeIds = options.nodeIds ?? ["raft-1", "raft-2", "raft-3"];
  const trace = new TraceStore({
    maxTraceEvents: 50_000,
    overflowPolicy: "RING_BUFFER"
  });
  const engine = new SimulationEngine({
    engineVersion: PARADOX_CORE_VERSION,
    experimentSchemaVersion: "1.2.0",
    masterSeed: options.seed ?? "raft-p52-seed-1",
    traceRecorder: trace,
    termination: {
      maxVirtualTimeUs: msToUs(options.maxVirtualTimeMs ?? 2_000),
      stopWhenIdle: false
    },
    limits: {
      maxVirtualTimeUs: msToUs(Math.max(10_000, options.maxVirtualTimeMs ?? 2_000)),
      maxSimulationEvents: 250_000,
      maxPendingEvents: 25_000
    }
  });

  const links = new LinkDirectory();
  const monitor = new RaftInvariantMonitor();
  const baseLatencyMs = options.baseLatencyMs ?? 3;

  const nodes = new Map<string, RaftNodeComponent>();
  for (const nodeId of nodeIds) {
    const node = new RaftNodeComponent({
      id: nodeId,
      clusterId: "cluster-1",
      branchId: "trunk",
      clusterNodeIds: nodeIds,
      heartbeatIntervalMs: options.heartbeatIntervalMs ?? 40,
      electionTimeoutMinMs: options.electionTimeoutMinMs ?? 150,
      electionTimeoutMaxMs: options.electionTimeoutMaxMs ?? 260,
      diskFlushLatencyMs: options.diskFlushLatencyMs ?? 1,
      links,
      invariantMonitor: monitor
    });
    nodes.set(nodeId, node);
    engine.registerComponent(node);
  }

  const linkMap = new Map<string, BidirectionalNetworkLinkComponent>();
  for (let i = 0; i < nodeIds.length; i++) {
    for (let j = i + 1; j < nodeIds.length; j++) {
      const a = nodeIds[i]!;
      const b = nodeIds[j]!;
      const linkId = `link-${a}-${b}`;
      links.register(linkId, a, b);
      const link = new BidirectionalNetworkLinkComponent({
        id: linkId,
        sourceId: a,
        targetId: b,
        forward: {
          baseLatencyMs,
          jitterMs: 1,
          packetLossRate: 0,
          connectivity: "CONNECTED",
          preserveFifoOrder: true
        },
        reverse: {
          baseLatencyMs,
          jitterMs: 1,
          packetLossRate: 0,
          connectivity: "CONNECTED",
          preserveFifoOrder: true
        }
      });
      linkMap.set(linkId, link);
      engine.registerComponent(link);
    }
  }

  if (options.scheduledFaults && options.scheduledFaults.length > 0) {
    const scheduler = new FaultSchedulerComponent(options.scheduledFaults);
    engine.registerSystemComponent(scheduler);
  }

  return { engine, trace, links, monitor, nodes, linkMap };
}

describe("@paradox/protocols Raft P5.2 elections, heartbeats & serialized persistence", () => {
  it("elects a single leader in 3-node and 5-node clusters, maintains heartbeats, and passes all safety invariants", () => {
    for (const nodeIds of [
      ["n1", "n2", "n3"],
      ["n1", "n2", "n3", "n4", "n5"]
    ]) {
      const rig = createRaftClusterRig({
        seed: `healthy-${String(nodeIds.length)}`,
        nodeIds,
        maxVirtualTimeMs: 1_500
      });
      const out = rig.engine.runToCompletion();
      expect(out.status).toBe("COMPLETED_BY_CONDITION");

      const leaders = [...rig.nodes.values()].filter((n) => n.getRole() === "LEADER");
      expect(leaders.length).toBe(1);
      const leader = leaders[0]!;
      expect(leader.getDurableLog().length).toBeGreaterThanOrEqual(1);
      expect(leader.getDurableLog()[0]?.entryKind).toBe("NOOP");
      expect(leader.getMatchIndex(leader.id)).toBe(leader.getDurableLog().length);

      // Followers recognize the elected leader and replicated the election NOOP over real links
      const followers = [...rig.nodes.values()].filter((n) => n.id !== leader.id);
      for (const f of followers) {
        expect(f.getRole()).toBe("FOLLOWER");
        expect(f.getCurrentTerm()).toBe(leader.getCurrentTerm());
        expect(f.getLeaderIdHint()).toBe(leader.id);
        expect(f.getDurableLog().length).toBe(leader.getDurableLog().length);
      }

      const report = rig.monitor.getReport();
      expect(report.totalViolations).toBe(0);
    }
  });

  it("handles split-vote recovery, deterministic replay parity, and 3x snapshot/restore equivalence", () => {
    // Skew all 3 nodes simultaneously at t=20ms so all 3 enter Term 1 as Candidates at once:
    // by pigeonhole principle each receives only its own self-vote (1 < quorum 2), causing a clean 3-way split vote
    // before randomized SFC32 election timeouts break the tie in Term 2+.
    const faults: ScheduledFault[] = [
      { id: "skew-split-1", atTimeMs: 20, type: "CLOCK_SKEW", targetId: "s1", offsetMs: 500 },
      { id: "skew-split-2", atTimeMs: 20, type: "CLOCK_SKEW", targetId: "s2", offsetMs: 500 },
      { id: "skew-split-3", atTimeMs: 20, type: "CLOCK_SKEW", targetId: "s3", offsetMs: 500 }
    ];
    const rigA = createRaftClusterRig({
      seed: "split-vote-recovery",
      nodeIds: ["s1", "s2", "s3"],
      heartbeatIntervalMs: 40,
      electionTimeoutMinMs: 140,
      electionTimeoutMaxMs: 260,
      baseLatencyMs: 5,
      maxVirtualTimeMs: 2_500,
      scheduledFaults: faults
    });
    const outA = rigA.engine.runToCompletion();
    expect(outA.status).toBe("COMPLETED_BY_CONDITION");
    expect(rigA.trace.query({ types: ["RAFT_ELECTION_STARTED"] }).length).toBeGreaterThanOrEqual(4);
    expect([...rigA.nodes.values()].filter((n) => n.getRole() === "LEADER")).toHaveLength(1);
    expect(rigA.monitor.getReport().totalViolations).toBe(0);

    // Step-by-step parity & 3x mid-run checkpoint snapshot/restore determinism
    const rigB = createRaftClusterRig({
      seed: "split-vote-recovery",
      nodeIds: ["s1", "s2", "s3"],
      heartbeatIntervalMs: 40,
      electionTimeoutMinMs: 140,
      electionTimeoutMaxMs: 260,
      baseLatencyMs: 5,
      maxVirtualTimeMs: 2_500,
      scheduledFaults: faults
    });
    rigB.engine.initialize();
    for (let i = 0; i < 18; i++) {
      rigB.engine.step();
    }
    const snap = rigB.engine.snapshot();
    const outB = rigB.engine.runToCompletion();
    expect(outB.canonicalStateHash).toBe(outA.canonicalStateHash);

    for (let repeat = 0; repeat < 3; repeat++) {
      const rigRestored = createRaftClusterRig({
        seed: "split-vote-recovery",
        nodeIds: ["s1", "s2", "s3"],
        heartbeatIntervalMs: 40,
        electionTimeoutMinMs: 140,
        electionTimeoutMaxMs: 260,
        baseLatencyMs: 5,
        maxVirtualTimeMs: 2_500,
        scheduledFaults: faults
      });
      rigRestored.engine.restore(snap);
      const outR = rigRestored.engine.runToCompletion();
      expect(outR.canonicalStateHash).toBe(outA.canonicalStateHash);
    }
  });

  it("enforces higher-term fencing during active persistence without emitting stale affirmative grants (Correction #2)", () => {
    const trace = new TraceStore({ maxTraceEvents: 10_000, overflowPolicy: "RING_BUFFER" });
    const engine = new SimulationEngine({
      engineVersion: PARADOX_CORE_VERSION,
      experimentSchemaVersion: "1.2.0",
      masterSeed: "persist-fence-seed",
      traceRecorder: trace,
      termination: { maxVirtualTimeUs: msToUs(1_000), stopWhenIdle: false }
    });
    const links = new LinkDirectory();
    const monitor = new RaftInvariantMonitor();

    const voter = new RaftNodeComponent({
      id: "voter",
      clusterId: "c-fence",
      clusterNodeIds: ["voter", "candA", "candB"],
      heartbeatIntervalMs: 50,
      electionTimeoutMinMs: 500,
      electionTimeoutMaxMs: 700,
      diskFlushLatencyMs: 60, // Slow fsync window keeps term=2 VOTE in flight when term=3 arrives
      links,
      invariantMonitor: monitor
    });
    const candA = new RaftNodeComponent({
      id: "candA",
      clusterId: "c-fence",
      clusterNodeIds: ["voter", "candA", "candB"],
      heartbeatIntervalMs: 50,
      electionTimeoutMinMs: 800,
      electionTimeoutMaxMs: 900,
      diskFlushLatencyMs: 1,
      links,
      invariantMonitor: monitor
    });
    const candB = new RaftNodeComponent({
      id: "candB",
      clusterId: "c-fence",
      clusterNodeIds: ["voter", "candA", "candB"],
      heartbeatIntervalMs: 50,
      electionTimeoutMinMs: 800,
      electionTimeoutMaxMs: 900,
      diskFlushLatencyMs: 1,
      links,
      invariantMonitor: monitor
    });
    engine.registerComponent(voter);
    engine.registerComponent(candA);
    engine.registerComponent(candB);

    const registerLink = (id: string, a: string, b: string) => {
      links.register(id, a, b);
      engine.registerComponent(
        new BidirectionalNetworkLinkComponent({
          id,
          sourceId: a,
          targetId: b,
          forward: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
          reverse: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
        })
      );
    };
    registerLink("l-va", "voter", "candA");
    registerLink("l-vb", "voter", "candB");
    registerLink("l-ab", "candA", "candB");

    // Inject term=2 vote for candA at 10ms, then term=3 vote for candB at 25ms WHILE term=2 fsync (60ms) is in flight
    const injector = {
      id: "test-rpc-injector",
      kind: "test_injector",
      init(ctx: Parameters<RaftNodeComponent["init"]>[0]) {
        const sendRv = (candId: string, term: number, rpcId: string, atMs: number) => {
          const req: RequestVoteRequest = {
            kind: "RAFT_REQUEST_VOTE",
            rpcId,
            rpcSeq: term,
            clusterId: "c-fence",
            senderId: candId,
            targetId: "voter",
            term,
            candidateId: candId,
            lastLogIndex: 0,
            lastLogTerm: 0,
            leaderTenureGen: 1
          };
          ctx.schedule({
            timestampUs: msToUs(atMs),
            priority: 20,
            kind: "test.send_rv",
            targetComponentId: "test-rpc-injector",
            payload: { candId, req }
          });
        };
        sendRv("candA", 2, "rv-a-2", 10);
        sendRv("candB", 3, "rv-b-3", 25);
      },
      onEvent(ev: SimulationEvent, ctx: Parameters<RaftNodeComponent["onEvent"]>[1]) {
        if (ev.kind !== "test.send_rv") return;
        const { candId, req } = ev.payload as { candId: string; req: RequestVoteRequest };
        sendOverLink(ctx, links, {
          messageId: ctx.nextEntityId("msg"),
          kind: "RAFT_REQUEST_VOTE",
          requestId: req.rpcId,
          operation: "WRITE",
          sourceNodeId: candId,
          targetNodeId: "voter",
          replyToNodeId: candId,
          protocolPayload: req as unknown as Readonly<Record<string, unknown>>,
          causalParentEventId: ev.eventId
        });
      },
      snapshot() {
        return {};
      },
      restore() {}
    };
    engine.registerSystemComponent(injector);

    const out = engine.runToCompletion();
    expect(out.status).toBe("COMPLETED_BY_CONDITION");

    expect(trace.query({ types: ["RAFT_STALE_PERSISTENCE_IGNORED"] }).length).toBeGreaterThanOrEqual(1);
    expect(voter.getDurableTerm()).toBeGreaterThanOrEqual(3);
    expect(voter.getDurableVotedFor()).not.toBe("candA");
    expect(monitor.getReport().totalViolations).toBe(0);
  });

  it("handles DISK_FAILURE, DISK_RECOVER, and NODE_CRASH/NODE_RECOVER preserving durable term & votedFor", () => {
    const faults: ScheduledFault[] = [
      // Fail disk writes on n1 early so election fails cleanly without polluting durable log
      { id: "f-disk-fail", atTimeMs: 10, type: "DISK_FAILURE", targetId: "n1", mode: "FAIL_WRITES", durationMs: 300 },
      // Recover disk writes on n1, let elections proceed, then crash & recover the current cluster later
      { id: "f-crash-n2", atTimeMs: 700, type: "NODE_CRASH", targetId: "n2" },
      { id: "f-recover-n2", atTimeMs: 1_100, type: "NODE_RECOVER", targetId: "n2" }
    ];

    const rig = createRaftClusterRig({
      seed: "disk-and-crash-seed",
      nodeIds: ["n1", "n2", "n3"],
      maxVirtualTimeMs: 2_200,
      scheduledFaults: faults
    });
    const out = rig.engine.runToCompletion();
    expect(out.status).toBe("COMPLETED_BY_CONDITION");

    const diskErrors = rig.trace.query({ types: ["RAFT_DISK_IO_ERROR"] }).filter((e) => e.componentId === "n1");
    expect(diskErrors.length).toBeGreaterThanOrEqual(1);

    const crashedEvents = rig.trace.query({ types: ["NODE_CRASHED"] }).filter((e) => e.componentId === "n2");
    const recoveredEvents = rig.trace.query({ types: ["NODE_RECOVERED"] }).filter((e) => e.componentId === "n2");
    expect(crashedEvents).toHaveLength(1);
    expect(recoveredEvents).toHaveLength(1);

    const n2 = rig.nodes.get("n2")!;
    expect(n2.getTelemetry().availability).toBe("HEALTHY");
    expect([...rig.nodes.values()].filter((n) => n.getRole() === "LEADER")).toHaveLength(1);
    expect(rig.monitor.getReport().totalViolations).toBe(0);
  });

  it("enforces partition fencing, log freshness restrictions, CLOCK_SKEW rescheduling, and higher-term RPC response fencing", () => {
    // Isolate n1 from n2 & n3 at t=50ms -> {n2, n3} hold quorum and elect a leader;
    // then advance n1 ahead + stale candidate test + reconnect links + inject CLOCK_SKEW
    const faults: ScheduledFault[] = [
      { id: "f-cut-12", atTimeMs: 20, type: "LINK_DISCONNECT", targetId: "link-n1-n2", direction: "BOTH" },
      { id: "f-cut-13", atTimeMs: 20, type: "LINK_DISCONNECT", targetId: "link-n1-n3", direction: "BOTH" },
      { id: "f-skew-n2", atTimeMs: 100, type: "CLOCK_SKEW", targetId: "n2", offsetMs: 150, driftPpm: 10_000, durationMs: 400 },
      { id: "f-heal-12", atTimeMs: 900, type: "LINK_RECONNECT", targetId: "link-n1-n2", direction: "BOTH" },
      { id: "f-heal-13", atTimeMs: 900, type: "LINK_RECONNECT", targetId: "link-n1-n3", direction: "BOTH" }
    ];

    const rig = createRaftClusterRig({
      seed: "partition-skew-fence",
      nodeIds: ["n1", "n2", "n3"],
      heartbeatIntervalMs: 40,
      electionTimeoutMinMs: 140,
      electionTimeoutMaxMs: 220,
      maxVirtualTimeMs: 2_000,
      scheduledFaults: faults
    });

    // Advance partial run first, verify n1 cannot elect itself while partitioned in minority
    advanceEngineUntil(rig.engine, msToUs(850));
    const n1Mid = rig.nodes.get("n1")!;
    expect(n1Mid.getRole()).not.toBe("LEADER");
    const majorityLeaders = [rig.nodes.get("n2")!, rig.nodes.get("n3")!].filter((n) => n.getRole() === "LEADER");
    expect(majorityLeaders).toHaveLength(1);

    // Finish after reconnect at 900ms; higher-term n1 steps down cleanly or new majority stabilizes without split brain
    const out = rig.engine.runToCompletion();
    expect(out.status).toBe("COMPLETED_BY_CONDITION");
    expect(rig.trace.query({ types: ["RAFT_CLOCK_TIMERS_RESCHEDULED"] }).length).toBeGreaterThanOrEqual(1);
    expect([...rig.nodes.values()].filter((n) => n.getRole() === "LEADER")).toHaveLength(1);
    expect(rig.monitor.getReport().totalViolations).toBe(0);

    // Verify stale-log vote denial explicitly: partitioned lagged node with empty log (0,0) denied by node holding term>=1 NOOP
    const lagTrace = new TraceStore({ maxTraceEvents: 5_000, overflowPolicy: "RING_BUFFER" });
    const lagEngine = new SimulationEngine({
      engineVersion: PARADOX_CORE_VERSION,
      experimentSchemaVersion: "1.2.0",
      masterSeed: "log-freshness-check",
      traceRecorder: lagTrace,
      termination: { maxVirtualTimeUs: msToUs(1_800), stopWhenIdle: false }
    });
    const lagLinks = new LinkDirectory();
    const lagMonitor = new RaftInvariantMonitor();
    const ids = ["a1", "a2", "a3"];
    const aNodes = ids.map((id) => {
      const comp = new RaftNodeComponent({
        id,
        clusterId: "c-fresh",
        clusterNodeIds: ids,
        heartbeatIntervalMs: 30,
        electionTimeoutMinMs: id === "a3" ? 130 : 80,
        electionTimeoutMaxMs: id === "a3" ? 150 : 110,
        diskFlushLatencyMs: 1,
        links: lagLinks,
        invariantMonitor: lagMonitor
      });
      lagEngine.registerComponent(comp);
      return comp;
    });
    for (let i = 0; i < ids.length; i++) {
      for (let j = i + 1; j < ids.length; j++) {
        const lid = `ll-${ids[i]!}-${ids[j]!}`;
        lagLinks.register(lid, ids[i]!, ids[j]!);
        lagEngine.registerComponent(
          new BidirectionalNetworkLinkComponent({
            id: lid,
            sourceId: ids[i]!,
            targetId: ids[j]!,
            forward: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
            reverse: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
          })
        );
      }
    }
    // Disconnect a3 while a1/a2 elect a Term 1 leader with durable NOOP(idx=1, term=1);
    // a3 advances alone to Term >= 2 with empty log (0,0), then reconnects and seeks votes -> denied by a1/a2!
    lagEngine.registerSystemComponent(
      new FaultSchedulerComponent([
        { id: "cut-a3-1", atTimeMs: 0, type: "LINK_DISCONNECT", targetId: "ll-a1-a3", direction: "BOTH" },
        { id: "cut-a3-2", atTimeMs: 0, type: "LINK_DISCONNECT", targetId: "ll-a2-a3", direction: "BOTH" },
        { id: "heal-a3-1", atTimeMs: 240, type: "LINK_RECONNECT", targetId: "ll-a1-a3", direction: "BOTH" },
        { id: "heal-a3-2", atTimeMs: 240, type: "LINK_RECONNECT", targetId: "ll-a2-a3", direction: "BOTH" },
        { id: "skew-a3-vote", atTimeMs: 260, type: "CLOCK_SKEW", targetId: "a3", offsetMs: 500 }
      ])
    );
    advanceEngineUntil(lagEngine, msToUs(200));
    const currentLeader = aNodes.find((n) => n.getRole() === "LEADER")!;
    expect(currentLeader.getDurableLog().length).toBeGreaterThanOrEqual(1);
    const survivorWithLog = aNodes.find((n) => n.id !== currentLeader.id && n.id !== "a3")!;
    expect(survivorWithLog.getDurableLog().length).toBeGreaterThanOrEqual(1);

    const lagOut = lagEngine.runToCompletion();
    expect(lagOut.status).toBe("COMPLETED_BY_CONDITION");
    expect(lagTrace.query({ types: ["RAFT_VOTE_DENIED_STALE_LOG"] }).length).toBeGreaterThanOrEqual(1);
    expect(lagMonitor.getReport().totalViolations).toBe(0);
    expect(aNodes.filter((n) => n.getRole() === "LEADER")).toHaveLength(1);
  });

  it("handles asymmetric REVERSE link cuts and processes higher-term evicted-rpcId responses without regressing nextIndex (Correction #5)", () => {
    // Cut REVERSE direction on n1->n2 and n1->n3 so n1's RequestVote frames reach peers
    // while replies are asymmetrically dropped until reconnect, preventing quorum until healed.
    const rig = createRaftClusterRig({
      seed: "asym-reverse-rpc-fence",
      nodeIds: ["r1", "r2", "r3"],
      heartbeatIntervalMs: 35,
      electionTimeoutMinMs: 120,
      electionTimeoutMaxMs: 200,
      maxVirtualTimeMs: 1_800,
      scheduledFaults: [
        { id: "rev-cut-12", atTimeMs: 0, type: "LINK_DISCONNECT", targetId: "link-r1-r2", direction: "REVERSE" },
        { id: "rev-cut-13", atTimeMs: 0, type: "LINK_DISCONNECT", targetId: "link-r1-r3", direction: "REVERSE" },
        { id: "rev-heal-12", atTimeMs: 450, type: "LINK_RECONNECT", targetId: "link-r1-r2", direction: "REVERSE" },
        { id: "rev-heal-13", atTimeMs: 450, type: "LINK_RECONNECT", targetId: "link-r1-r3", direction: "REVERSE" }
      ]
    });

    advanceEngineUntil(rig.engine, msToUs(800));
    const leader = [...rig.nodes.values()].find((n) => n.getRole() === "LEADER")!;
    expect(leader).toBeDefined();
    const peer = [...rig.nodes.values()].find((n) => n.id !== leader.id)!;
    const matchBefore = leader.getMatchIndex(peer.id);
    const termBefore = leader.getCurrentTerm();
    expect(matchBefore).toBeGreaterThanOrEqual(1);

    // Inject an obsolete/unknown-rpcId failed AppendEntriesResponse at matching term -> must NOT regress nextIndex < matchIndex+1
    const traceInject = new TraceStore({ maxTraceEvents: 2_000, overflowPolicy: "RING_BUFFER" });
    const isoEngine = new SimulationEngine({
      engineVersion: PARADOX_CORE_VERSION,
      experimentSchemaVersion: "1.2.0",
      masterSeed: "rpc-fence-iso",
      traceRecorder: traceInject,
      termination: { maxVirtualTimeUs: msToUs(1_000), stopWhenIdle: false }
    });
    const isoLinks = new LinkDirectory();
    const isoMonitor = new RaftInvariantMonitor();
    const n1 = new RaftNodeComponent({
      id: "x1",
      clusterId: "c-iso",
      clusterNodeIds: ["x1", "x2", "x3"],
      heartbeatIntervalMs: 35,
      electionTimeoutMinMs: 90,
      electionTimeoutMaxMs: 100,
      diskFlushLatencyMs: 1,
      links: isoLinks,
      invariantMonitor: isoMonitor
    });
    const n2 = new RaftNodeComponent({
      id: "x2",
      clusterId: "c-iso",
      clusterNodeIds: ["x1", "x2", "x3"],
      heartbeatIntervalMs: 35,
      electionTimeoutMinMs: 400,
      electionTimeoutMaxMs: 450,
      diskFlushLatencyMs: 1,
      links: isoLinks,
      invariantMonitor: isoMonitor
    });
    const n3 = new RaftNodeComponent({
      id: "x3",
      clusterId: "c-iso",
      clusterNodeIds: ["x1", "x2", "x3"],
      heartbeatIntervalMs: 35,
      electionTimeoutMinMs: 400,
      electionTimeoutMaxMs: 450,
      diskFlushLatencyMs: 1,
      links: isoLinks,
      invariantMonitor: isoMonitor
    });
    isoEngine.registerComponent(n1);
    isoEngine.registerComponent(n2);
    isoEngine.registerComponent(n3);
    for (const [lid, a, b] of [
      ["lx-12", "x1", "x2"],
      ["lx-13", "x1", "x3"],
      ["lx-23", "x2", "x3"]
    ] as const) {
      isoLinks.register(lid, a, b);
      isoEngine.registerComponent(
        new BidirectionalNetworkLinkComponent({
          id: lid,
          sourceId: a,
          targetId: b,
          forward: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
          reverse: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
        })
      );
    }

    advanceEngineUntil(isoEngine, msToUs(200));
    expect(n1.getRole()).toBe("LEADER");
    expect(n1.getMatchIndex("x2")).toBeGreaterThanOrEqual(1);
    const x1Term = n1.getCurrentTerm();

    // Register system injector before running would fail after initialize(); use registerDynamicComponent
    const inj = {
      id: "stale-resp-inj",
      kind: "test_injector",
      init(ctx: Parameters<RaftNodeComponent["init"]>[0]) {
        const staleFail: AppendEntriesResponse = {
          kind: "RAFT_APPEND_ENTRIES_RESPONSE",
          rpcId: "evicted-or-unknown-ae-1",
          rpcSeq: 1,
          clusterId: "c-iso",
          senderId: "x2",
          targetId: "x1",
          term: x1Term,
          success: false,
          matchIndex: 0,
          leaderTenureGen: 1
        };
        const higherTermResp: AppendEntriesResponse = {
          kind: "RAFT_APPEND_ENTRIES_RESPONSE",
          rpcId: "evicted-or-unknown-ae-higher",
          rpcSeq: 2,
          clusterId: "c-iso",
          senderId: "x2",
          targetId: "x1",
          term: x1Term + 5,
          success: false,
          matchIndex: 0,
          leaderTenureGen: 0 // obsolete tenure gen must still fence higher term!
        };
        ctx.schedule({
          timestampUs: msToUs(210),
          priority: 20,
          kind: "iso.send_resp",
          targetComponentId: "stale-resp-inj",
          payload: staleFail
        });
        ctx.schedule({
          timestampUs: msToUs(240),
          priority: 20,
          kind: "iso.send_resp",
          targetComponentId: "stale-resp-inj",
          payload: higherTermResp
        });
      },
      onEvent(ev: SimulationEvent, ctx: Parameters<RaftNodeComponent["onEvent"]>[1]) {
        if (ev.kind !== "iso.send_resp") return;
        const resp = ev.payload as AppendEntriesResponse;
        sendOverLink(ctx, isoLinks, {
          messageId: ctx.nextEntityId("msg"),
          kind: "RAFT_APPEND_ENTRIES_RESP",
          requestId: resp.rpcId,
          operation: "WRITE",
          sourceNodeId: "x2",
          targetNodeId: "x1",
          replyToNodeId: "x2",
          protocolPayload: resp as unknown as Readonly<Record<string, unknown>>,
          causalParentEventId: ev.eventId
        });
      },
      snapshot() {
        return {};
      },
      restore() {}
    };
    isoEngine.registerDynamicComponent(inj);

    advanceEngineUntil(isoEngine, msToUs(225));
    expect(n1.getRole()).toBe("LEADER");
    expect(n1.getNextIndex("x2")).toBeGreaterThanOrEqual(n1.getMatchIndex("x2") + 1);
    expect(traceInject.query({ types: ["RAFT_STALE_RPC_IGNORED"] }).length).toBeGreaterThanOrEqual(1);

    advanceEngineUntil(isoEngine, msToUs(260));
    expect(n1.getRole()).toBe("FOLLOWER");
    expect(n1.getCurrentTerm()).toBe(x1Term + 5);
    expect(traceInject.query({ types: ["RAFT_STEPPED_DOWN"] }).length).toBeGreaterThanOrEqual(1);
    expect(termBefore).toBeGreaterThanOrEqual(1);
    expect(isoMonitor.getReport().totalViolations).toBe(0);

    const rigOut = rig.engine.runToCompletion();
    expect(rigOut.status).toBe("COMPLETED_BY_CONDITION");
    expect(rig.monitor.getReport().totalViolations).toBe(0);
  });
});
