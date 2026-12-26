import {
  EventPriority,
  PARADOX_CORE_VERSION,
  SimulationEngine,
  deepCloneJson,
  msToUs,
  type SimTimeUs,
  type SimulationComponent,
  type SimulationContext,
  type SimulationEvent
} from "@paradox/core";
import {
  BidirectionalNetworkLinkComponent,
  ClientWorkloadComponent,
  LinkDirectory,
  NODE_DELIVERY_EVENT_KIND,
  sendOverLink,
  type NetworkEnvelope,
  type ReplicationEnvelopeMeta
} from "@paradox/components";
import { FaultSchedulerComponent, type ScheduledFault } from "@paradox/faults";
import { ResilienceMonitor } from "@paradox/resilience";
import { TraceStore } from "@paradox/trace";
import { describe, expect, it } from "vitest";
import {
  RaftInvariantMonitor,
  RaftNodeComponent,
  computeRaftCommandDigest,
  type AppendEntriesRequest,
  type AppendEntriesResponse,
  type RaftLogEntry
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

interface TriggerRule {
  readonly id: string;
  readonly atMs: number;
  readonly run: (ctx: SimulationContext, driver: ScriptedTestDriver) => void;
}

class ScriptedTestDriver implements SimulationComponent {
  public readonly id: string;
  public readonly kind = "test_driver";
  public readonly replies: NetworkEnvelope[] = [];
  private readonly links: LinkDirectory;
  private readonly triggers: readonly TriggerRule[];
  private readonly triggerMap: Map<string, TriggerRule>;

  public constructor(id: string, links: LinkDirectory, triggers: readonly TriggerRule[]) {
    this.id = id;
    this.links = links;
    this.triggers = triggers;
    this.triggerMap = new Map(triggers.map((t) => [t.id, t]));
  }

  public init(ctx: SimulationContext): void {
    for (const t of this.triggers) {
      ctx.schedule({
        timestampUs: msToUs(t.atMs),
        priority: EventPriority.WORKLOAD_ARRIVAL,
        kind: "test.trigger",
        targetComponentId: this.id,
        causalParentEventId: null,
        payload: { triggerId: t.id }
      });
    }
  }

  public onEvent(event: SimulationEvent, ctx: SimulationContext): void {
    if (event.kind === "test.trigger") {
      const triggerId = (event.payload as { readonly triggerId: string } | undefined)?.triggerId;
      if (triggerId !== undefined) {
        this.triggerMap.get(triggerId)?.run(ctx, this);
      }
      return;
    }
    if (event.kind === NODE_DELIVERY_EVENT_KIND) {
      this.replies.push(event.payload as NetworkEnvelope);
    }
  }

  public sendClientOp(
    ctx: SimulationContext,
    opts: {
      readonly requestId: string;
      readonly operation: "READ" | "WRITE";
      readonly targetNodeId: string;
      readonly kind?: "CLIENT_REQUEST" | "DB_REQUEST";
      readonly meta?: ReplicationEnvelopeMeta;
      readonly readConsistency?: string;
    }
  ): void {
    sendOverLink(ctx, this.links, {
      messageId: ctx.nextEntityId("msg"),
      kind: opts.kind ?? "CLIENT_REQUEST",
      requestId: opts.requestId,
      operation: opts.operation,
      sourceNodeId: this.id,
      targetNodeId: opts.targetNodeId,
      replyToNodeId: this.id,
      correlationTag: opts.requestId,
      ...(opts.meta !== undefined ? { meta: opts.meta } : {}),
      ...(opts.readConsistency !== undefined
        ? { protocolPayload: { readConsistency: opts.readConsistency } }
        : {}),
      causalParentEventId: ctx.currentEventId
    });
  }

  public snapshot(): Record<string, unknown> {
    return {
      replies: deepCloneJson(this.replies)
    };
  }

  public restore(raw: unknown): void {
    const data = raw as { readonly replies?: NetworkEnvelope[] };
    this.replies.length = 0;
    if (Array.isArray(data.replies)) {
      this.replies.push(...deepCloneJson(data.replies));
    }
  }
}

function buildRaftReplicationRig(options: {
  readonly seed?: string;
  readonly nodeIds?: readonly string[];
  readonly maxVirtualTimeMs?: number;
  readonly baseLatencyMs?: number;
  readonly jitterMs?: number;
  readonly heartbeatIntervalMs?: number;
  readonly electionTimeoutMinMs?: number;
  readonly electionTimeoutMaxMs?: number;
  readonly diskFlushLatencyMs?: number;
  readonly timeoutByNode?: Readonly<Record<string, readonly [number, number]>>;
  readonly scheduledFaults?: readonly ScheduledFault[];
  readonly triggers?: readonly TriggerRule[];
  readonly withDriverLinks?: boolean;
}) {
  const nodeIds = options.nodeIds ?? ["n1", "n2", "n3"];
  const trace = new TraceStore({
    maxTraceEvents: 100_000,
    overflowPolicy: "RING_BUFFER"
  });
  const engine = new SimulationEngine({
    engineVersion: PARADOX_CORE_VERSION,
    experimentSchemaVersion: "1.2.0",
    masterSeed: options.seed ?? "raft-p53-seed-1",
    traceRecorder: trace,
    termination: {
      maxVirtualTimeUs: msToUs(options.maxVirtualTimeMs ?? 2_000),
      stopWhenIdle: false
    },
    limits: {
      maxVirtualTimeUs: msToUs(Math.max(15_000, options.maxVirtualTimeMs ?? 2_000)),
      maxSimulationEvents: 500_000,
      maxPendingEvents: 50_000
    }
  });

  const links = new LinkDirectory();
  const monitor = new RaftInvariantMonitor();
  const baseLatencyMs = options.baseLatencyMs ?? 2;
  const jitterMs = options.jitterMs ?? 0;

  const nodes = new Map<string, RaftNodeComponent>();
  for (const nodeId of nodeIds) {
    const customRange = options.timeoutByNode?.[nodeId];
    const node = new RaftNodeComponent({
      id: nodeId,
      clusterId: "cluster-p53",
      branchId: "trunk",
      clusterNodeIds: nodeIds,
      heartbeatIntervalMs: options.heartbeatIntervalMs ?? 35,
      electionTimeoutMinMs: customRange ? customRange[0] : (options.electionTimeoutMinMs ?? 120),
      electionTimeoutMaxMs: customRange ? customRange[1] : (options.electionTimeoutMaxMs ?? 210),
      diskFlushLatencyMs: options.diskFlushLatencyMs ?? 1,
      links,
      invariantMonitor: monitor
    });
    nodes.set(nodeId, node);
    engine.registerComponent(node);
  }

  for (let i = 0; i < nodeIds.length; i++) {
    for (let j = i + 1; j < nodeIds.length; j++) {
      const a = nodeIds[i]!;
      const b = nodeIds[j]!;
      const linkId = `link-${a}-${b}`;
      links.register(linkId, a, b);
      engine.registerComponent(
        new BidirectionalNetworkLinkComponent({
          id: linkId,
          sourceId: a,
          targetId: b,
          forward: {
            baseLatencyMs,
            jitterMs,
            packetLossRate: 0,
            connectivity: "CONNECTED",
            preserveFifoOrder: true
          },
          reverse: {
            baseLatencyMs,
            jitterMs,
            packetLossRate: 0,
            connectivity: "CONNECTED",
            preserveFifoOrder: true
          }
        })
      );
    }
  }

  let driver: ScriptedTestDriver | undefined;
  if (options.withDriverLinks !== false) {
    for (const nodeId of nodeIds) {
      const linkId = `link-driver-${nodeId}`;
      links.register(linkId, "driver", nodeId);
      engine.registerComponent(
        new BidirectionalNetworkLinkComponent({
          id: linkId,
          sourceId: "driver",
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
    driver = new ScriptedTestDriver("driver", links, options.triggers ?? []);
    engine.registerComponent(driver);
  }

  if (options.scheduledFaults && options.scheduledFaults.length > 0) {
    engine.registerSystemComponent(new FaultSchedulerComponent(options.scheduledFaults));
  }

  return { engine, trace, links, monitor, nodes, driver };
}

describe("@paradox/protocols Raft P5.3 AppendEntries, Figure 8 commitment & ordered KV state machine", () => {
  it("handles non-leader rejections, ordered WRITEs, READ_AS_LOG_ENTRY, STALE_LOCAL_READ, payload validation & step-down withholding (UQ-018)", () => {
    let leaderAt400 = "";
    let followerAt400 = "";
    let isolatedFollower = "";
    let survivingFollower = "";

    const rigNodesRef = { map: new Map<string, RaftNodeComponent>() };
    const findLeaderAndFollower = () => {
      const all = [...rigNodesRef.map.values()];
      const leader = all.find((n) => n.getRole() === "LEADER" && n.getTelemetry().availability === "HEALTHY");
      const followers = all.filter((n) => n.getRole() === "FOLLOWER" && n.getTelemetry().availability === "HEALTHY");
      return { leader, followers };
    };

    const triggers: TriggerRule[] = [
      {
        id: "t-initial-checks",
        atMs: 400,
        run: (ctx, drv) => {
          const { leader, followers } = findLeaderAndFollower();
          expect(leader).toBeDefined();
          expect(followers.length).toBe(2);
          leaderAt400 = leader!.id;
          followerAt400 = followers[0]!.id;
          isolatedFollower = followers[0]!.id;
          survivingFollower = followers[1]!.id;

          // Non-leader rejection with leaderIdHint
          drv.sendClientOp(ctx, {
            requestId: "req-not-leader",
            operation: "WRITE",
            targetNodeId: followerAt400,
            meta: { key: "k1", value: "rejected" }
          });

          // Valid write to leader
          drv.sendClientOp(ctx, {
            requestId: "req-w1",
            operation: "WRITE",
            targetNodeId: leaderAt400,
            meta: { key: "k1", value: "alpha" }
          });

          // Payload > 256 bytes rejected cleanly
          drv.sendClientOp(ctx, {
            requestId: "req-oversized",
            operation: "WRITE",
            targetNodeId: leaderAt400,
            meta: { key: "k1", value: "x".repeat(300) }
          });

          // Excluded UQ-018 policies rejected cleanly
          drv.sendClientOp(ctx, {
            requestId: "req-read-index",
            operation: "READ",
            targetNodeId: leaderAt400,
            meta: { key: "k1" },
            readConsistency: "READ_INDEX"
          });
          drv.sendClientOp(ctx, {
            requestId: "req-lease-read",
            operation: "READ",
            targetNodeId: leaderAt400,
            meta: { key: "k1" },
            readConsistency: "LEASE_READ"
          });
        }
      },
      {
        id: "t-ordered-write-then-read",
        atMs: 480,
        run: (ctx, drv) => {
          drv.sendClientOp(ctx, {
            requestId: "req-w2",
            operation: "WRITE",
            targetNodeId: leaderAt400,
            meta: { key: "k1", value: "beta" }
          });
        }
      },
      {
        id: "t-logged-read-after-w2",
        atMs: 484,
        run: (ctx, drv) => {
          drv.sendClientOp(ctx, {
            requestId: "req-logged-read",
            operation: "READ",
            targetNodeId: leaderAt400,
            meta: { key: "k1" },
            readConsistency: "READ_AS_LOG_ENTRY"
          });
        }
      },
      {
        id: "t-write-while-follower-isolated",
        atMs: 600,
        run: (ctx, drv) => {
          drv.sendClientOp(ctx, {
            requestId: "req-w3",
            operation: "WRITE",
            targetNodeId: leaderAt400,
            meta: { key: "k1", value: "gamma" }
          });
        }
      },
      {
        id: "t-stale-vs-logged-read",
        atMs: 680,
        run: (ctx, drv) => {
          drv.sendClientOp(ctx, {
            requestId: "req-stale-read",
            operation: "READ",
            targetNodeId: isolatedFollower,
            meta: { key: "k1" },
            readConsistency: "STALE_LOCAL_READ"
          });
          drv.sendClientOp(ctx, {
            requestId: "req-linear-read-gamma",
            operation: "READ",
            targetNodeId: leaderAt400,
            meta: { key: "k1" },
            readConsistency: "READ_AS_LOG_ENTRY"
          });
        }
      },
      {
        id: "t-withheld-on-minority-leader",
        atMs: 760,
        run: (ctx, drv) => {
          // Old leader is now isolated from both peers; logged read cannot commit and must be withheld on step-down
          drv.sendClientOp(ctx, {
            requestId: "req-withheld",
            operation: "READ",
            targetNodeId: leaderAt400,
            kind: "DB_REQUEST",
            meta: { key: "k1" },
            readConsistency: "READ_AS_LOG_ENTRY"
          });
        }
      }
    ];

    // Seed determinism: r1 wins Term 1 cleanly with shorter initial timeout range [50, 70] vs peers [220, 290]
    const scheduledFaults: ScheduledFault[] = [
      // Isolate r2 (follower when r1 leads) at 560ms -> r1+r3 form quorum for req-w3 while r2 stays at "beta"
      { id: "iso-r2-1", atTimeMs: 560, type: "LINK_DISCONNECT", targetId: "link-r1-r2", direction: "BOTH" },
      { id: "iso-r2-2", atTimeMs: 560, type: "LINK_DISCONNECT", targetId: "link-r2-r3", direction: "BOTH" },
      // At 740ms isolate r1 from r3 and heal r2<->r3 so {r2, r3} win Term 2 while r1 still hasn't stepped down yet at 760ms
      { id: "cut-r1-r3", atTimeMs: 740, type: "LINK_DISCONNECT", targetId: "link-r1-r3", direction: "BOTH" },
      { id: "heal-r2-r3", atTimeMs: 740, type: "LINK_RECONNECT", targetId: "link-r2-r3", direction: "BOTH" },
      // Heal full cluster at 1150ms so old leader r1 receives higher-term AppendEntries, steps down, and converges
      { id: "heal-r1-r2", atTimeMs: 1150, type: "LINK_RECONNECT", targetId: "link-r1-r2", direction: "BOTH" },
      { id: "heal-r1-r3", atTimeMs: 1150, type: "LINK_RECONNECT", targetId: "link-r1-r3", direction: "BOTH" }
    ];

    const rig = buildRaftReplicationRig({
      seed: "p53-uq018-ordered-ops",
      nodeIds: ["r1", "r2", "r3"],
      timeoutByNode: {
        r1: [50, 70],
        r2: [220, 270],
        r3: [240, 290]
      },
      heartbeatIntervalMs: 30,
      maxVirtualTimeMs: 1_550,
      scheduledFaults,
      triggers
    });
    rigNodesRef.map = rig.nodes;

    const out = rig.engine.runToCompletion();
    expect(out.status).toBe("COMPLETED_BY_CONDITION");
    expect(leaderAt400).toBe("r1");
    expect(isolatedFollower).toBe("r2");
    expect(survivingFollower).toBe("r3");

    const byReq = new Map(rig.driver!.replies.map((r) => [r.requestId, r]));

    expect(byReq.get("req-not-leader")?.ok).toBe(false);
    expect(byReq.get("req-not-leader")?.failureReason).toBe("REJECTED_NOT_LEADER");
    expect(byReq.get("req-not-leader")?.protocolPayload?.leaderIdHint).toBe("r1");

    expect(byReq.get("req-oversized")?.ok).toBe(false);
    expect(byReq.get("req-oversized")?.failureReason).toBe("INVALID_COMMAND_PAYLOAD");

    expect(byReq.get("req-read-index")?.ok).toBe(false);
    expect(byReq.get("req-read-index")?.failureReason).toBe("UNSUPPORTED_CONSENSUS_READ_POLICY");

    expect(byReq.get("req-lease-read")?.ok).toBe(false);
    expect(byReq.get("req-lease-read")?.failureReason).toBe("UNSUPPORTED_CONSENSUS_READ_POLICY");

    const w1 = byReq.get("req-w1");
    const w2 = byReq.get("req-w2");
    const w3 = byReq.get("req-w3");
    const loggedRead = byReq.get("req-logged-read");
    const staleRead = byReq.get("req-stale-read");
    const gammaRead = byReq.get("req-linear-read-gamma");

    expect(w1?.ok).toBe(true);
    expect(w1?.protocolPayload?.outcome).toBe("APPLIED");
    expect(w2?.ok).toBe(true);
    expect(w3?.ok).toBe(true);

    expect(loggedRead?.ok).toBe(true);
    expect(loggedRead?.meta?.value).toBe("beta");
    expect(loggedRead?.protocolPayload?.outcome).toBe("APPLIED");
    expect((loggedRead?.meta?.lsn ?? 0)).toBeGreaterThan(w2?.meta?.lsn ?? 0);

    // UQ-018 explicit non-linearizable stale local read on lagged partitioned follower
    expect(staleRead?.ok).toBe(true);
    expect(staleRead?.meta?.value).toBe("beta");
    expect(staleRead?.protocolPayload?.outcome).toBe("STALE_LOCAL_READ");
    expect(staleRead?.protocolPayload?.staleLocalRead).toBe(true);
    expect(rig.trace.query({ types: ["RAFT_STALE_LOCAL_READ_SERVED"] }).length).toBeGreaterThanOrEqual(1);

    expect(gammaRead?.ok).toBe(true);
    expect(gammaRead?.meta?.value).toBe("gamma");

    // Minority-leader uncommitted op was overwritten when r1 stepped down and must never reply APPLIED
    expect(byReq.has("req-withheld")).toBe(false);

    // Full convergence after heal
    for (const node of rig.nodes.values()) {
      expect(node.getKvEntry("k1")?.value).toBe("gamma");
      expect(node.getLastApplied()).toBe(node.getCommitIndex());
    }
    expect(rig.monitor.getReport().totalViolations).toBe(0);

    // Also verify 5-node cluster write + KV convergence
    const rig5 = buildRaftReplicationRig({
      seed: "p53-5node-kv",
      nodeIds: ["q1", "q2", "q3", "q4", "q5"],
      timeoutByNode: {
        q1: [45, 65],
        q2: [210, 260],
        q3: [230, 280],
        q4: [250, 300],
        q5: [270, 320]
      },
      maxVirtualTimeMs: 900,
      triggers: [
        {
          id: "w5-1",
          atMs: 320,
          run: (ctx, drv) => {
            drv.sendClientOp(ctx, {
              requestId: "req-5n-1",
              operation: "WRITE",
              targetNodeId: "q1",
              meta: { key: "fiveKey", value: "quorum-3" }
            });
          }
        }
      ]
    });
    expect(rig5.engine.runToCompletion().status).toBe("COMPLETED_BY_CONDITION");
    expect(rig5.driver!.replies.find((r) => r.requestId === "req-5n-1")?.ok).toBe(true);
    for (const node of rig5.nodes.values()) {
      expect(node.getKvEntry("fiveKey")?.value).toBe("quorum-3");
      expect(node.getLastApplied()).toBe(node.getCommitIndex());
    }
    expect(rig5.monitor.getReport().totalViolations).toBe(0);
  });

  it("enforces follower matchedThrough commit safety across partial batches, empty heartbeats, suffix conflicts & reordered duplicates (Correction #1)", () => {
    const trace = new TraceStore({ maxTraceEvents: 20_000, overflowPolicy: "RING_BUFFER" });
    const engine = new SimulationEngine({
      engineVersion: PARADOX_CORE_VERSION,
      experimentSchemaVersion: "1.2.0",
      masterSeed: "p53-corr1-matched-through",
      traceRecorder: trace,
      termination: { maxVirtualTimeUs: msToUs(1_000), stopWhenIdle: false }
    });
    const links = new LinkDirectory();
    const monitor = new RaftInvariantMonitor();

    const target = new RaftNodeComponent({
      id: "follower-t",
      clusterId: "c-corr1",
      clusterNodeIds: ["leader-s", "follower-t", "witness-s"],
      heartbeatIntervalMs: 50,
      electionTimeoutMinMs: 2_000, // Keep follower role stable throughout controlled RPC test
      electionTimeoutMaxMs: 2_500,
      diskFlushLatencyMs: 2,
      links,
      invariantMonitor: monitor
    });
    engine.registerComponent(target);

    links.register("l-st", "leader-s", "follower-t");
    engine.registerComponent(
      new BidirectionalNetworkLinkComponent({
        id: "l-st",
        sourceId: "leader-s",
        targetId: "follower-t",
        forward: { baseLatencyMs: 1, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
        reverse: { baseLatencyMs: 1, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
      })
    );

    const makeEntry = (index: number, term: number, key: string, value: string, reqId: string): RaftLogEntry => ({
      index,
      term,
      entryKind: "WRITE",
      commandDigest: computeRaftCommandDigest("WRITE", key, value, reqId),
      requestId: reqId,
      key,
      value
    });

    const aeResponses: AppendEntriesResponse[] = [];
    const sendAe = (
      ctx: SimulationContext,
      rpcId: string,
      term: number,
      prevLogIndex: number,
      prevLogTerm: number,
      entries: readonly RaftLogEntry[],
      leaderCommit: number
    ) => {
      const req: AppendEntriesRequest = {
        kind: "RAFT_APPEND_ENTRIES",
        rpcId,
        rpcSeq: Number(rpcId.replace(/\D/g, "")) || 1,
        clusterId: "c-corr1",
        senderId: "leader-s",
        targetId: "follower-t",
        term,
        leaderId: "leader-s",
        prevLogIndex,
        prevLogTerm,
        entries,
        leaderCommit,
        leaderTenureGen: 1
      };
      sendOverLink(ctx, links, {
        messageId: ctx.nextEntityId("msg"),
        kind: "RAFT_APPEND_ENTRIES",
        requestId: rpcId,
        operation: "WRITE",
        sourceNodeId: "leader-s",
        targetNodeId: "follower-t",
        replyToNodeId: "leader-s",
        correlationTag: rpcId,
        protocolPayload: req as unknown as Readonly<Record<string, unknown>>,
        causalParentEventId: ctx.currentEventId
      });
    };

    const e1 = makeEntry(1, 1, "k1", "base-1", "r-e1");
    const e2Match = makeEntry(2, 2, "k2", "match-2", "r-e2");
    const e3Stale = makeEntry(3, 2, "k3", "stale-suffix-3", "r-e3-stale");
    const e3New = makeEntry(3, 3, "k3", "authoritative-3", "r-e3-new");
    const e4New = makeEntry(4, 3, "k4", "authoritative-4", "r-e4-new");

    const script: TriggerRule[] = [
      {
        // Step 1: Populate follower with [1:T1, 2:T2, 3:T2(stale)] uncommitted
        id: "ae-1-seed-suffix",
        atMs: 10,
        run: (ctx) => sendAe(ctx, "ae-1", 2, 0, 0, [e1, e2Match, e3Stale], 0)
      },
      {
        // Step 2: New Term 3 leader sends PARTIAL batch [2:T2(match)] with leaderCommit=3
        // Follower's log length stays 3 (because idx 2 matches T2!), leaving idx 3 (stale T2) unverified!
        // Unsafe Math.min(3, newLastLogIndex=3) would wrongly commit idx 3; matchedThrough = 1+1 = 2 stops safely at 2!
        id: "ae-2-partial-batch",
        atMs: 40,
        run: (ctx) => {
          monitor.recordObservation({
            kind: "ENTRY_COMMITTED", clusterId: "c-corr1", branchId: "trunk", nodeId: "leader-s",
            index: 1, entryTerm: 1, commitTerm: 3, commandDigest: e1.commandDigest, timestampUs: ctx.virtualTimeUs, eventSeq: ctx.currentSeq
          });
          monitor.recordObservation({
            kind: "ENTRY_COMMITTED", clusterId: "c-corr1", branchId: "trunk", nodeId: "leader-s",
            index: 2, entryTerm: 2, commitTerm: 3, commandDigest: e2Match.commandDigest, timestampUs: ctx.virtualTimeUs, eventSeq: ctx.currentSeq
          });
          sendAe(ctx, "ae-2", 3, 1, 1, [e2Match], 3);
        }
      },
      {
        // Step 3: Empty heartbeat carrying higher leaderCommit=4 before conflicting idx 3 is overwritten
        id: "ae-3-empty-heartbeat",
        atMs: 70,
        run: (ctx) => sendAe(ctx, "ae-3", 3, 2, 2, [], 4)
      },
      {
        // Step 4: Full authoritative replacement of conflicting idx 3 + idx 4 with leaderCommit=4
        id: "ae-4-reconcile-suffix",
        atMs: 100,
        run: (ctx) => {
          monitor.recordObservation({
            kind: "ENTRY_COMMITTED", clusterId: "c-corr1", branchId: "trunk", nodeId: "leader-s",
            index: 4, entryTerm: 3, commitTerm: 3, commandDigest: e4New.commandDigest, timestampUs: ctx.virtualTimeUs, eventSeq: ctx.currentSeq
          });
          monitor.recordObservation({
            kind: "ENTRY_COMMITTED", clusterId: "c-corr1", branchId: "trunk", nodeId: "leader-s",
            index: 3, entryTerm: 3, commitTerm: 3, commandDigest: e3New.commandDigest, indirectViaIndex: 4, timestampUs: ctx.virtualTimeUs, eventSeq: ctx.currentSeq
          });
          sendAe(ctx, "ae-4", 3, 2, 2, [e3New, e4New], 4);
        }
      },
      {
        // Step 5: Late/reordered duplicate covering prefix [1:T1] with smaller leaderCommit=1
        id: "ae-5-reordered-earlier",
        atMs: 130,
        run: (ctx) => sendAe(ctx, "ae-5", 3, 0, 0, [e1], 1)
      }
    ];

    const senderPeer: SimulationComponent = {
      id: "leader-s",
      kind: "test_scripted_leader",
      init(ctx) {
        for (const s of script) {
          ctx.schedule({
            timestampUs: msToUs(s.atMs),
            priority: EventPriority.WORKLOAD_ARRIVAL,
            kind: "test.ae_step",
            targetComponentId: "leader-s",
            causalParentEventId: null,
            payload: { id: s.id }
          });
        }
      },
      onEvent(ev, ctx) {
        if (ev.kind === "test.ae_step") {
          const id = (ev.payload as { readonly id: string }).id;
          script.find((s) => s.id === id)?.run(ctx, undefined as unknown as ScriptedTestDriver);
        } else if (ev.kind === NODE_DELIVERY_EVENT_KIND) {
          const env = ev.payload as NetworkEnvelope;
          if (env.kind === "RAFT_APPEND_ENTRIES_RESP" && env.protocolPayload) {
            aeResponses.push(env.protocolPayload as unknown as AppendEntriesResponse);
          }
        }
      },
      snapshot() {
        return {};
      },
      restore() {
        // Test scripted peer holds no serialized state
      }
    };
    engine.registerComponent(senderPeer);

    // Check state after each stage deterministically
    advanceEngineUntil(engine, msToUs(30));
    expect(target.getDurableLog().map((e) => e.index)).toEqual([1, 2, 3]);
    expect(target.getCommitIndex()).toBe(0);

    // After partial batch (ae-2): commitIndex MUST advance ONLY to matchedThrough=2, leaving idx 3 uncommitted
    advanceEngineUntil(engine, msToUs(60));
    expect(target.getDurableLog()).toHaveLength(3);
    expect(target.getCommitIndex()).toBe(2);
    expect(target.getLastApplied()).toBe(2);
    expect(target.getKvEntry("k2")?.value).toBe("match-2");
    expect(target.getKvEntry("k3")).toBeUndefined();
    expect(aeResponses.find((r) => r.rpcId === "ae-2")?.matchIndex).toBe(2);

    // After empty heartbeat at prevLogIndex=2 (ae-3): matchedThrough=2, commitIndex STILL must not advance to 3!
    advanceEngineUntil(engine, msToUs(90));
    expect(target.getCommitIndex()).toBe(2);
    expect(target.getKvEntry("k3")).toBeUndefined();
    expect(aeResponses.find((r) => r.rpcId === "ae-3")?.matchIndex).toBe(2);

    // After authoritative reconciliation (ae-4): truncates stale T2 idx 3, commits 3 & 4 cleanly
    advanceEngineUntil(engine, msToUs(120));
    expect(target.getDurableLog().map((e) => [e.index, e.term, e.value])).toEqual([
      [1, 1, "base-1"],
      [2, 2, "match-2"],
      [3, 3, "authoritative-3"],
      [4, 3, "authoritative-4"]
    ]);
    expect(target.getCommitIndex()).toBe(4);
    expect(target.getLastApplied()).toBe(4);
    expect(target.getKvEntry("k3")?.value).toBe("authoritative-3");
    expect(target.getKvEntry("k4")?.value).toBe("authoritative-4");

    // After reordered earlier prefix (ae-5): commitIndex never regresses & matchIndex stays honest (1)
    advanceEngineUntil(engine, msToUs(160));
    expect(target.getCommitIndex()).toBe(4);
    expect(aeResponses.find((r) => r.rpcId === "ae-5")?.matchIndex).toBe(1);
    expect(monitor.getReport().totalViolations).toBe(0);
  });

  it("enforces Ongaro Figure 8 current-term commitment rule (§5.4.2) across 64-entry batch boundaries and 5-node conflicting suffix overwrite", () => {
    // Part A: Leader holds 65 entries from prior Term 1 (uncommitted during partition), steps down cleanly via Term 2 probe,
    // re-wins Term 3 appending NOOP at index 66. Because maxEntriesPerAppendRpc=64, batch 1 replicates indices 2..65
    // (ALL prior Term 1!) to 100% of nodes BEFORE index 66 (Term 3) replicates. commitIndex MUST wait for Term 3 anchor 66!
    const writeTriggers: TriggerRule[] = [];
    for (let i = 1; i <= 64; i++) {
      writeTriggers.push({
        id: `fig8-w-${String(i)}`,
        atMs: 80 + i * 2, // t = 82ms .. 208ms while peers disconnected
        run: (ctx, drv) => {
          drv.sendClientOp(ctx, {
            requestId: `f8-req-${String(i)}`,
            operation: "WRITE",
            targetNodeId: "f1",
            meta: { key: `k${String(i)}`, value: `t1-${String(i)}` }
          });
        }
      });
    }

    const rigA = buildRaftReplicationRig({
      seed: "p53-figure8-64batch",
      nodeIds: ["f1", "f2", "f3"],
      timeoutByNode: {
        f1: [40, 50],
        f2: [110, 125], // Fires Term 2 election around ~175ms while partitioned (70ms..240ms)
        f3: [800, 900]
      },
      heartbeatIntervalMs: 35,
      diskFlushLatencyMs: 0, // Immediate serialized fsync microstep so 64 sequential writes fit crisply inside partition window
      maxVirtualTimeMs: 1_400,
      scheduledFaults: [
        // Disconnect f1 from peers at 70ms (after NOOP@1 committed at ~50ms) and f2 from f3 so f2 bumps Term 2 alone
        { id: "cut-12", atTimeMs: 70, type: "LINK_DISCONNECT", targetId: "link-f1-f2", direction: "BOTH" },
        { id: "cut-13", atTimeMs: 70, type: "LINK_DISCONNECT", targetId: "link-f1-f3", direction: "BOTH" },
        { id: "cut-23", atTimeMs: 70, type: "LINK_DISCONNECT", targetId: "link-f2-f3", direction: "BOTH" },
        // Reconnect f1<->f2 at 240ms AFTER f2 entered Term 2 -> f1's Term 1 heartbeat sees term=2 rejection & steps down cleanly
        { id: "heal-12-probe", atTimeMs: 240, type: "LINK_RECONNECT", targetId: "link-f1-f2", direction: "BOTH" },
        // Reconnect f1<->f3 at 275ms (keep f2<->f3 cut until 360ms so f2 cannot win Term 2/3 over f1 with stale log=1).
        // f1 (timeout [40,50]) starts Term 3 election ~290ms and wins with all 65 prior-term entries + Term-3 NOOP@66!
        { id: "heal-13", atTimeMs: 275, type: "LINK_RECONNECT", targetId: "link-f1-f3", direction: "BOTH" },
        { id: "heal-23", atTimeMs: 360, type: "LINK_RECONNECT", targetId: "link-f2-f3", direction: "BOTH" }
      ],
      triggers: writeTriggers
    });

    const f1 = rigA.nodes.get("f1")!;
    const f2 = rigA.nodes.get("f2")!;
    const f3 = rigA.nodes.get("f3")!;

    rigA.engine.initialize();
    initializedEngines.add(rigA.engine);

    let observedPriorTermMajorityBeforeAnchor = false;
    while (true) {
      const nextTs = rigA.engine.peekNextEventTimestampUs();
      if (nextTs === undefined) break;
      const stepRes = rigA.engine.step();
      if (!stepRes.executed) break;

      // Crucial Figure 8 observation: Term 3 leader has replicated 2..65 (all prior Term 1!) to majority BEFORE Term 3 anchor 66
      if (
        f1.getRole() === "LEADER" &&
        f1.getCurrentTerm() >= 3 &&
        f1.getMatchIndex("f2") >= 65 &&
        f1.getMatchIndex("f2") < 66 &&
        f1.getMatchIndex("f3") < 66
      ) {
        observedPriorTermMajorityBeforeAnchor = true;
        // MUST NOT commit indices 2..65 merely by count while index 66 is below quorum!
        expect(f1.getCommitIndex()).toBeLessThan(65);
        expect(f1.getCommitIndex()).toBe(1);
      }
    }

    expect(observedPriorTermMajorityBeforeAnchor).toBe(true);
    expect(f1.getCommitIndex()).toBe(66);
    expect(f2.getCommitIndex()).toBe(66);
    expect(f3.getCommitIndex()).toBe(66);
    expect(f1.getLastApplied()).toBe(66);
    expect(f2.getKvEntry("k64")?.value).toBe("t1-64");
    expect(f3.getKvEntry("k64")?.value).toBe("t1-64");

    // Verify monitor recorded indirectViaIndex: 66 for prior-term entries 2..65
    const indirectEvents = rigA.trace.query({ types: ["RAFT_ENTRY_COMMITTED"] }).filter(
      (ev) => typeof ev.details?.indirectViaIndex === "number" && ev.details.indirectViaIndex === 66
    );
    expect(indirectEvents.length).toBeGreaterThanOrEqual(64);
    expect(rigA.monitor.getReport().totalViolations).toBe(0);

    // Part B: 5-node divergent Term 1 minority vs Term 2 majority overwrite & convergence
    const faults5: ScheduledFault[] = [
      // After m1 wins Term 1 (~55ms), partition {m1, m2} from {m3, m4, m5} at 70ms
      { id: "p-13", atTimeMs: 70, type: "LINK_DISCONNECT", targetId: "link-m1-m3", direction: "BOTH" },
      { id: "p-14", atTimeMs: 70, type: "LINK_DISCONNECT", targetId: "link-m1-m4", direction: "BOTH" },
      { id: "p-15", atTimeMs: 70, type: "LINK_DISCONNECT", targetId: "link-m1-m5", direction: "BOTH" },
      { id: "p-23", atTimeMs: 70, type: "LINK_DISCONNECT", targetId: "link-m2-m3", direction: "BOTH" },
      { id: "p-24", atTimeMs: 70, type: "LINK_DISCONNECT", targetId: "link-m2-m4", direction: "BOTH" },
      { id: "p-25", atTimeMs: 70, type: "LINK_DISCONNECT", targetId: "link-m2-m5", direction: "BOTH" },
      // Heal full 5-node cluster at 480ms
      { id: "h-13", atTimeMs: 480, type: "LINK_RECONNECT", targetId: "link-m1-m3", direction: "BOTH" },
      { id: "h-14", atTimeMs: 480, type: "LINK_RECONNECT", targetId: "link-m1-m4", direction: "BOTH" },
      { id: "h-15", atTimeMs: 480, type: "LINK_RECONNECT", targetId: "link-m1-m5", direction: "BOTH" },
      { id: "h-23", atTimeMs: 480, type: "LINK_RECONNECT", targetId: "link-m2-m3", direction: "BOTH" },
      { id: "h-24", atTimeMs: 480, type: "LINK_RECONNECT", targetId: "link-m2-m4", direction: "BOTH" },
      { id: "h-25", atTimeMs: 480, type: "LINK_RECONNECT", targetId: "link-m2-m5", direction: "BOTH" }
    ];

    const rig5 = buildRaftReplicationRig({
      seed: "p53-5node-conflict-overwrite",
      nodeIds: ["m1", "m2", "m3", "m4", "m5"],
      timeoutByNode: {
        m1: [40, 55],
        m2: [260, 320],
        m3: [120, 140], // m3 wins Term 2 on {m3, m4, m5} quickly after partition!
        m4: [250, 300],
        m5: [270, 320]
      },
      maxVirtualTimeMs: 950,
      scheduledFaults: faults5,
      triggers: [
        {
          // Stale minority write to m1 while partitioned on {m1, m2} -> uncommitted!
          id: "minority-stale-write",
          atMs: 110,
          run: (ctx, drv) => {
            drv.sendClientOp(ctx, {
              requestId: "req-stale-min",
              operation: "WRITE",
              targetNodeId: "m1",
              meta: { key: "kconflict", value: "stale-minority" }
            });
          }
        },
        {
          // Majority write to m3 while {m3, m4, m5} hold quorum -> committed & applied!
          id: "majority-winner-write",
          atMs: 360,
          run: (ctx, drv) => {
            expect(rig5.nodes.get("m3")!.getRole()).toBe("LEADER");
            drv.sendClientOp(ctx, {
              requestId: "req-win-maj",
              operation: "WRITE",
              targetNodeId: "m3",
              meta: { key: "kconflict", value: "winner-majority" }
            });
          }
        }
      ]
    });

    expect(rig5.engine.runToCompletion().status).toBe("COMPLETED_BY_CONDITION");
    // Uncommitted stale minority op must never report APPLIED and must be overwritten by Term 2+ majority
    expect(rig5.driver!.replies.some((r) => r.requestId === "req-stale-min" && r.ok)).toBe(false);
    expect(rig5.driver!.replies.find((r) => r.requestId === "req-win-maj")?.ok).toBe(true);
    for (const node of rig5.nodes.values()) {
      expect(node.getKvEntry("kconflict")?.value).toBe("winner-majority");
      expect(node.getLastApplied()).toBe(node.getCommitIndex());
    }
    expect(rig5.monitor.getReport().totalViolations).toBe(0);
  });

  it("separates client timeout from cluster commitment without unsafe retry and aborts cleanly under DISK_FAILURE (Correction #3)", () => {
    // Part A: Slow reverse link triggers FAILED_TIMEOUT on ClientWorkloadComponent while Raft leader commits WRITE;
    // ClientWorkloadComponent suppresses unsafe retry of non-idempotent WRITE while all Raft nodes retain committed KV!
    const trace = new TraceStore({ maxTraceEvents: 30_000, overflowPolicy: "RING_BUFFER" });
    const engine = new SimulationEngine({
      engineVersion: PARADOX_CORE_VERSION,
      experimentSchemaVersion: "1.2.0",
      masterSeed: "p53-corr3-timeout-separation",
      traceRecorder: trace,
      termination: { maxVirtualTimeUs: msToUs(1_800), stopWhenIdle: false }
    });
    const links = new LinkDirectory();
    const monitor = new RaftInvariantMonitor();
    const resMonitor = new ResilienceMonitor();

    const makeNode = (id: string, minMs: number, maxMs: number) =>
      new RaftNodeComponent({
        id,
        clusterId: "c-client",
        clusterNodeIds: ["c1", "c2", "c3"],
        heartbeatIntervalMs: 35,
        electionTimeoutMinMs: minMs,
        electionTimeoutMaxMs: maxMs,
        diskFlushLatencyMs: 1,
        links,
        invariantMonitor: monitor
      });

    const c1 = makeNode("c1", 40, 55);
    const c2 = makeNode("c2", 260, 320);
    const c3 = makeNode("c3", 280, 340);
    engine.registerComponent(c1);
    engine.registerComponent(c2);
    engine.registerComponent(c3);

    for (const [id, a, b] of [
      ["l-c12", "c1", "c2"],
      ["l-c13", "c1", "c3"],
      ["l-c23", "c2", "c3"]
    ] as const) {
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
    }

    // Client arrives at t=0 -> 100ms forward delay delivers WRITE after c1 wins Term 1 (~45ms); 400ms reverse triggers ATTEMPT_TIMEOUT at 180ms!
    links.register("l-cli-c1", "cli-1", "c1");
    engine.registerComponent(
      new BidirectionalNetworkLinkComponent({
        id: "l-cli-c1",
        sourceId: "cli-1",
        targetId: "c1",
        forward: { baseLatencyMs: 100, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
        reverse: { baseLatencyMs: 400, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
      })
    );

    const client = new ClientWorkloadComponent({
      id: "cli-1",
      targetId: "c1",
      arrivalPattern: "finite_batch",
      rateRps: 2,
      maxRequests: 1,
      requestTimeoutMs: 350,
      readRatio: 0, // Deterministic WRITE
      keySpaceSize: 1,
      links,
      resilienceMonitor: resMonitor,
      retryPolicy: {
        maxAttempts: 3,
        perAttemptTimeoutMs: 180,
        backoffStrategy: "EXPONENTIAL",
        baseBackoffMs: 10,
        maxBackoffMs: 40,
        jitterMode: "NONE",
        allowNonIdempotentWriteRetries: false,
        retryOnUncertainTimeout: false,
        retryableFailureReasons: ["ATTEMPT_TIMEOUT", "FAILED_TIMEOUT"]
      }
    });
    engine.registerComponent(client);

    expect(engine.runToCompletion().status).toBe("COMPLETED_BY_CONDITION");
    const cliExtra = client.getTelemetry().extra as { generated: number; completed: number; failed: number };
    expect(cliExtra.generated).toBe(1);
    expect(cliExtra.failed).toBe(1);
    expect(cliExtra.completed).toBe(0);
    // Unsafe non-idempotent WRITE retry must be suppressed
    expect(trace.query({ types: ["RETRY_SUPPRESSED_SAFETY"] }).length).toBe(1);
    // Yet the cluster STILL committed and applied the client write deterministically across all 3 nodes!
    for (const node of [c1, c2, c3]) {
      expect(node.getCommitIndex()).toBeGreaterThanOrEqual(2);
      expect(node.getLastApplied()).toBe(node.getCommitIndex());
      expect(Object.keys(node.getAllKvEntries()).length).toBeGreaterThanOrEqual(1);
    }
    expect(monitor.getReport().totalViolations).toBe(0);

    // Part B: DISK_FAILURE (FAIL_WRITES) on leader during client WRITE -> DISK_ABORTED & clean rollback, zero phantom KV
    const rigB = buildRaftReplicationRig({
      seed: "p53-corr3-disk-abort",
      nodeIds: ["d1", "d2", "d3"],
      timeoutByNode: { d1: [40, 55], d2: [220, 280], d3: [240, 300] },
      heartbeatIntervalMs: 35,
      maxVirtualTimeMs: 900,
      scheduledFaults: [
        { id: "df-d1", atTimeMs: 250, type: "DISK_FAILURE", targetId: "d1", mode: "FAIL_WRITES", durationMs: 120 }
      ],
      triggers: [
        {
          id: "write-during-disk-fail",
          atMs: 280,
          run: (ctx, drv) => {
            drv.sendClientOp(ctx, {
              requestId: "req-disk-abort",
              operation: "WRITE",
              targetNodeId: "d1",
              meta: { key: "kabort", value: "never-committed" }
            });
          }
        },
        {
          id: "write-after-disk-restore",
          atMs: 420,
          run: (ctx, drv) => {
            drv.sendClientOp(ctx, {
              requestId: "req-after-disk-ok",
              operation: "WRITE",
              targetNodeId: "d1",
              meta: { key: "kok", value: "durably-applied" }
            });
          }
        }
      ]
    });

    expect(rigB.engine.runToCompletion().status).toBe("COMPLETED_BY_CONDITION");
    const aborted = rigB.driver!.replies.find((r) => r.requestId === "req-disk-abort");
    const recovered = rigB.driver!.replies.find((r) => r.requestId === "req-after-disk-ok");
    expect(aborted?.ok).toBe(false);
    expect(aborted?.failureReason).toBe("DISK_ABORTED");
    expect(rigB.trace.query({ types: ["RAFT_DISK_IO_ERROR"] }).length).toBeGreaterThanOrEqual(1);
    expect(recovered?.ok).toBe(true);
    for (const node of rigB.nodes.values()) {
      expect(node.getKvEntry("kabort")).toBeUndefined();
      expect(node.getKvEntry("kok")?.value).toBe("durably-applied");
    }
    expect(rigB.monitor.getReport().totalViolations).toBe(0);
  });

  it("protects nextIndex on stale failed AppendEntriesResponses, fences on stale higher term, and rebuilds KV across NODE_CRASH / NODE_RECOVER & 3x snapshots (Correction #5)", () => {
    // Part A: Conflict backtrack (10 missed writes), NODE_CRASH/RECOVER KV rebuild, and 3x snapshot/restore parity
    const makeMixedTriggers = (): TriggerRule[] => {
      const rules: TriggerRule[] = [];
      for (let i = 0; i < 10; i++) {
        rules.push({
          id: `w-batch-${String(i)}`,
          atMs: 200 + i * 15,
          run: (ctx, drv) => {
            drv.sendClientOp(ctx, {
              requestId: `rw-${String(i)}`,
              operation: "WRITE",
              targetNodeId: "k1",
              meta: { key: `key-${String(i)}`, value: `val-${String(i)}` }
            });
          }
        });
      }
      rules.push({
        id: "w-post-crash",
        atMs: 650,
        run: (ctx, drv) => {
          drv.sendClientOp(ctx, {
            requestId: "rw-10",
            operation: "WRITE",
            targetNodeId: "k1",
            meta: { key: "key-10", value: "after-follower-crash" }
          });
        }
      });
      return rules;
    };

    const faultsA: ScheduledFault[] = [
      // Isolate follower k3 during k0..k9 writes -> heal at 460ms so fast conflictIndex/conflictTerm catches k3 up
      { id: "iso-k3-1", atTimeMs: 180, type: "LINK_DISCONNECT", targetId: "link-k1-k3", direction: "BOTH" },
      { id: "iso-k3-2", atTimeMs: 180, type: "LINK_DISCONNECT", targetId: "link-k2-k3", direction: "BOTH" },
      { id: "heal-k3-1", atTimeMs: 460, type: "LINK_RECONNECT", targetId: "link-k1-k3", direction: "BOTH" },
      { id: "heal-k3-2", atTimeMs: 460, type: "LINK_RECONNECT", targetId: "link-k2-k3", direction: "BOTH" },
      // Crash k2 at 600ms (wipes volatile KV & commitIndex=0), write key-10 at 650ms, recover k2 at 740ms
      { id: "crash-k2", atTimeMs: 600, type: "NODE_CRASH", targetId: "k2" },
      { id: "recover-k2", atTimeMs: 740, type: "NODE_RECOVER", targetId: "k2" }
    ];

    const buildMixedRig = () =>
      buildRaftReplicationRig({
        seed: "p53-crash-snapshot-parity",
        nodeIds: ["k1", "k2", "k3"],
        timeoutByNode: { k1: [40, 55], k2: [220, 270], k3: [240, 290] },
        heartbeatIntervalMs: 35,
        maxVirtualTimeMs: 1_100,
        scheduledFaults: faultsA,
        triggers: makeMixedTriggers()
      });

    const rigA = buildMixedRig();
    expect(rigA.engine.runToCompletion().status).toBe("COMPLETED_BY_CONDITION");
    const hashA = rigA.engine.getCanonicalStateHash();

    // Verify all 3 nodes converged on logical KV state (key, value, epoch, lsn, version) after k3 catch-up & k2 crash/recover rebuild
    const normalizeKv = (entries: ReturnType<RaftNodeComponent["getAllKvEntries"]>) =>
      Object.fromEntries(
        Object.entries(entries).map(([k, v]) => [k, { key: v.key, value: v.value, epoch: v.epoch, lsn: v.lsn, version: v.version }])
      );
    const kvA = rigA.nodes.get("k1")!.getAllKvEntries();
    const logicalKvA = normalizeKv(kvA);
    expect(Object.keys(kvA)).toHaveLength(11);
    for (const node of rigA.nodes.values()) {
      expect(normalizeKv(node.getAllKvEntries())).toEqual(logicalKvA);
      expect(node.getLastApplied()).toBe(node.getCommitIndex());
      expect(node.getKvEntry("key-10")?.value).toBe("after-follower-crash");
    }
    expect(rigA.monitor.getReport().totalViolations).toBe(0);

    // 3x mid-run snapshot & restore parity on rigB at 260ms (mid-write), 490ms (catch-up), 760ms (recovery)
    let curRig = buildMixedRig();
    for (const checkpointMs of [260, 490, 760]) {
      advanceEngineUntil(curRig.engine, msToUs(checkpointMs));
      const engSnap = curRig.engine.snapshot();
      const monSnap = curRig.monitor.snapshot();

      const freshRig = buildMixedRig();
      freshRig.engine.restore(engSnap);
      freshRig.monitor.restore(monSnap);
      initializedEngines.add(freshRig.engine);
      curRig = freshRig;
    }
    expect(curRig.engine.runToCompletion().status).toBe("COMPLETED_BY_CONDITION");
    expect(curRig.engine.getCanonicalStateHash()).toBe(hashA);
    expect(curRig.nodes.get("k1")!.getAllKvEntries()).toEqual(kvA);
    expect(curRig.nodes.get("k2")!.getAllKvEntries()).toEqual(rigA.nodes.get("k2")!.getAllKvEntries());
    expect(curRig.monitor.getReport().totalViolations).toBe(0);

    // Part B: Correction #5 stale failed AppendEntriesResponse must NEVER regress nextIndex < matchIndex+1,
    // while stale/unknown rpcId with HIGHER term MUST still fence the leader down to Follower
    const traceIso = new TraceStore({ maxTraceEvents: 5_000, overflowPolicy: "RING_BUFFER" });
    const isoEngine = new SimulationEngine({
      engineVersion: PARADOX_CORE_VERSION,
      experimentSchemaVersion: "1.2.0",
      masterSeed: "p53-corr5-stale-ae-resp",
      traceRecorder: traceIso,
      termination: { maxVirtualTimeUs: msToUs(900), stopWhenIdle: false }
    });
    const isoLinks = new LinkDirectory();
    const isoMonitor = new RaftInvariantMonitor();
    const s1 = new RaftNodeComponent({
      id: "s1",
      clusterId: "c-corr5",
      clusterNodeIds: ["s1", "s2", "s3"],
      heartbeatIntervalMs: 35,
      electionTimeoutMinMs: 40,
      electionTimeoutMaxMs: 50,
      diskFlushLatencyMs: 1,
      links: isoLinks,
      invariantMonitor: isoMonitor
    });
    const s2 = new RaftNodeComponent({
      id: "s2",
      clusterId: "c-corr5",
      clusterNodeIds: ["s1", "s2", "s3"],
      heartbeatIntervalMs: 35,
      electionTimeoutMinMs: 600,
      electionTimeoutMaxMs: 700,
      diskFlushLatencyMs: 1,
      links: isoLinks,
      invariantMonitor: isoMonitor
    });
    const s3 = new RaftNodeComponent({
      id: "s3",
      clusterId: "c-corr5",
      clusterNodeIds: ["s1", "s2", "s3"],
      heartbeatIntervalMs: 35,
      electionTimeoutMinMs: 600,
      electionTimeoutMaxMs: 700,
      diskFlushLatencyMs: 1,
      links: isoLinks,
      invariantMonitor: isoMonitor
    });
    isoEngine.registerComponent(s1);
    isoEngine.registerComponent(s2);
    isoEngine.registerComponent(s3);
    for (const [id, a, b] of [
      ["ls-12", "s1", "s2"],
      ["ls-13", "s1", "s3"],
      ["ls-23", "s2", "s3"]
    ] as const) {
      isoLinks.register(id, a, b);
      isoEngine.registerComponent(
        new BidirectionalNetworkLinkComponent({
          id,
          sourceId: a,
          targetId: b,
          forward: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
          reverse: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
        })
      );
    }

    let capturedMatch = 0;
    let capturedNext = 0;
    const injector: SimulationComponent = {
      id: "ae-resp-injector",
      kind: "test_injector",
      init(ctx) {
        ctx.schedule({
          timestampUs: msToUs(260),
          priority: EventPriority.WORKLOAD_ARRIVAL,
          kind: "test.send_stale_same_term_fail",
          targetComponentId: "ae-resp-injector",
          causalParentEventId: null
        });
        ctx.schedule({
          timestampUs: msToUs(360),
          priority: EventPriority.WORKLOAD_ARRIVAL,
          kind: "test.send_stale_higher_term_fail",
          targetComponentId: "ae-resp-injector",
          causalParentEventId: null
        });
      },
      onEvent(ev, ctx) {
        if (ev.kind === "test.send_stale_same_term_fail") {
          capturedMatch = s1.getMatchIndex("s2");
          capturedNext = s1.getNextIndex("s2");
          expect(capturedMatch).toBeGreaterThanOrEqual(2);
          const staleFail: AppendEntriesResponse = {
            kind: "RAFT_APPEND_ENTRIES_RESPONSE",
            rpcId: "unknown-evicted-ae-id",
            rpcSeq: 1,
            clusterId: "c-corr5",
            senderId: "s2",
            targetId: "s1",
            term: s1.getCurrentTerm(),
            success: false,
            matchIndex: 0,
            conflictIndex: 1,
            leaderTenureGen: 1
          };
          sendOverLink(ctx, isoLinks, {
            messageId: ctx.nextEntityId("msg"),
            kind: "RAFT_APPEND_ENTRIES_RESP",
            requestId: "unknown-evicted-ae-id",
            operation: "WRITE",
            sourceNodeId: "s2",
            targetNodeId: "s1",
            replyToNodeId: "s2",
            correlationTag: "unknown-evicted-ae-id",
            ok: false,
            protocolPayload: staleFail as unknown as Readonly<Record<string, unknown>>,
            causalParentEventId: ev.eventId
          });
        } else if (ev.kind === "test.send_stale_higher_term_fail") {
          const higherTermResp: AppendEntriesResponse = {
            kind: "RAFT_APPEND_ENTRIES_RESPONSE",
            rpcId: "unknown-higher-term-ae",
            rpcSeq: 2,
            clusterId: "c-corr5",
            senderId: "s2",
            targetId: "s1",
            term: s1.getCurrentTerm() + 4,
            success: false,
            matchIndex: 0,
            leaderTenureGen: 1
          };
          sendOverLink(ctx, isoLinks, {
            messageId: ctx.nextEntityId("msg"),
            kind: "RAFT_APPEND_ENTRIES_RESP",
            requestId: "unknown-higher-term-ae",
            operation: "WRITE",
            sourceNodeId: "s2",
            targetNodeId: "s1",
            replyToNodeId: "s2",
            correlationTag: "unknown-higher-term-ae",
            ok: false,
            protocolPayload: higherTermResp as unknown as Readonly<Record<string, unknown>>,
            causalParentEventId: ev.eventId
          });
        }
      },
      snapshot() {
        return {};
      },
      restore() {
        // Test injector holds no serialized state
      }
    };
    // Add client writes to bump matchIndex >= 2 on s1 -> s2 before t=260ms
    isoLinks.register("ls-drv-1", "drv-iso", "s1");
    isoEngine.registerComponent(
      new BidirectionalNetworkLinkComponent({
        id: "ls-drv-1",
        sourceId: "drv-iso",
        targetId: "s1",
        forward: { baseLatencyMs: 1, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
        reverse: { baseLatencyMs: 1, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
      })
    );
    isoEngine.registerComponent(
      new ScriptedTestDriver("drv-iso", isoLinks, [
        {
          id: "w-iso-1",
          atMs: 150,
          run: (ctx, drv) =>
            drv.sendClientOp(ctx, {
              requestId: "iso-w1",
              operation: "WRITE",
              targetNodeId: "s1",
              meta: { key: "ki", value: "vi1" }
            })
        },
        {
          id: "w-iso-2",
          atMs: 165,
          run: (ctx, drv) =>
            drv.sendClientOp(ctx, {
              requestId: "iso-w2",
              operation: "WRITE",
              targetNodeId: "s1",
              meta: { key: "ki2", value: "vi2" }
            })
        }
      ])
    );
    isoEngine.registerComponent(injector);

    advanceEngineUntil(isoEngine, msToUs(300));
    expect(s1.getRole()).toBe("LEADER");
    expect(s1.getMatchIndex("s2")).toBe(capturedMatch);
    expect(s1.getNextIndex("s2")).toBe(capturedNext);
    expect(s1.getNextIndex("s2")).toBeGreaterThanOrEqual(capturedMatch + 1);
    expect((s1.getTelemetry().extra as { staleRpcsIgnored: number }).staleRpcsIgnored).toBeGreaterThanOrEqual(1);

    // Higher-term stale response MUST still fence leader down to Follower at the new higher term!
    advanceEngineUntil(isoEngine, msToUs(390));
    expect(s1.getRole()).toBe("FOLLOWER");
    expect(s1.getCurrentTerm()).toBeGreaterThanOrEqual(5);
    expect(isoMonitor.getReport().totalViolations).toBe(0);
  });
});
