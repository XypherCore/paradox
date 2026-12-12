import { describe, expect, it } from "vitest";
import {
  EventPriority,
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
import { ResilienceMonitor } from "@paradox/resilience";
import { TraceStore } from "@paradox/trace";
import {
  ReplicatedPrimaryComponent,
  ReplicatedReplicaComponent,
  ReplicationConsistencyMonitor,
  type CrashDurabilityMode,
  type ReplicaCrashPersistence,
  type WriteAckPolicy
} from "../src/index.js";

type DriverEnvelopeInput = Omit<NetworkEnvelope, "causalParentEventId">;

function makeLink(id: string, sourceId: string, targetId: string, latencyMs = 5): BidirectionalNetworkLinkComponent {
  return new BidirectionalNetworkLinkComponent({
    id,
    sourceId,
    targetId,
    forward: {
      baseLatencyMs: latencyMs,
      jitterMs: 0,
      packetLossRate: 0,
      connectivity: "CONNECTED",
      preserveFifoOrder: true
    },
    reverse: {
      baseLatencyMs: latencyMs,
      jitterMs: 0,
      packetLossRate: 0,
      connectivity: "CONNECTED",
      preserveFifoOrder: true
    }
  });
}

class ProtocolWorkloadDriver implements SimulationComponent {
  public readonly id: string;
  public readonly kind = "test_driver";
  public readonly responses: NetworkEnvelope[] = [];
  private readonly links: LinkDirectory;
  private readonly ops: Array<{ readonly atMs: number; readonly envelope: DriverEnvelopeInput }>;

  public constructor(
    id: string,
    links: LinkDirectory,
    ops: Array<{ readonly atMs: number; readonly envelope: DriverEnvelopeInput }>
  ) {
    this.id = id;
    this.links = links;
    this.ops = ops;
  }

  public init(ctx: SimulationContext): void {
    for (let i = 0; i < this.ops.length; i += 1) {
      ctx.schedule({
        timestampUs: msToUs(this.ops[i]!.atMs),
        priority: EventPriority.WORKLOAD_ARRIVAL,
        kind: "DRIVER_SEND",
        targetComponentId: this.id,
        payload: i
      });
    }
  }

  public onEvent(event: SimulationEvent, ctx: SimulationContext): void {
    if (event.kind === "DRIVER_SEND") {
      const idx = event.payload as number;
      sendOverLink(ctx, this.links, {
        ...this.ops[idx]!.envelope,
        causalParentEventId: event.eventId
      });
    } else if (event.kind === NODE_DELIVERY_EVENT_KIND) {
      this.responses.push(event.payload as NetworkEnvelope);
    }
  }

  public snapshot(): unknown {
    return { responses: this.responses };
  }

  public restore(state: unknown): void {
    const s = state as { responses: NetworkEnvelope[] };
    this.responses.length = 0;
    this.responses.push(...s.responses);
  }
}

function buildReplicationScenario(opts: {
  readonly crashDurabilityMode: CrashDurabilityMode;
  readonly replicaCrashPersistence?: ReplicaCrashPersistence;
  readonly writeAckPolicy?: WriteAckPolicy;
  readonly faults: readonly ScheduledFault[];
  readonly ops: Array<{ readonly atMs: number; readonly envelope: DriverEnvelopeInput }>;
}) {
  const links = new LinkDirectory();
  links.register("l-drv-pri", "drv", "primary");
  links.register("l-pri-rep1", "primary", "replica-1");
  const trace = new TraceStore();
  const replMonitor = new ReplicationConsistencyMonitor();
  const resMonitor = new ResilienceMonitor();

  const driver = new ProtocolWorkloadDriver("drv", links, opts.ops);
  const ackPolicy = opts.writeAckPolicy ?? "LEADER_ONLY";
  const primary = new ReplicatedPrimaryComponent({
    id: "primary",
    replicaIds: ["replica-1"],
    replicationMode:
      ackPolicy === "LEADER_ONLY" ? "ASYNC" : ackPolicy === "SYNC_QUORUM" ? "SEMI_SYNC" : "SYNC_ALL",
    writeAckPolicy: ackPolicy,
    requiredSyncReplicas: ackPolicy === "LEADER_ONLY" ? 0 : 1,
    writeAckTimeoutMs: 400,
    crashDurabilityMode: opts.crashDurabilityMode,
    walFlushIntervalMs: 50,
    readLatencyMs: 2,
    writeLatencyMs: 5,
    maxConnections: 4,
    maxQueueDepth: 8,
    idempotency: {
      enabled: true,
      ttlMs: 10_000,
      maxEntries: 64,
      inFlightPolicy: "COALESCE_WAITERS",
      durability: "PERSISTENT"
    },
    links,
    monitor: replMonitor,
    resilienceMonitor: resMonitor
  });
  const replica = new ReplicatedReplicaComponent({
    id: "replica-1",
    primaryId: "primary",
    applyLatencyMs: 5,
    readLatencyMs: 2,
    maxConnections: 4,
    maxQueueDepth: 8,
    crashPersistence: opts.replicaCrashPersistence ?? "PERSISTENT_KV",
    links,
    monitor: replMonitor,
    resilienceMonitor: resMonitor
  });

  const engine = new SimulationEngine({
    engineVersion: "0.4.0",
    experimentSchemaVersion: "1.1.0",
    masterSeed: "repl-disk-resilience",
    termination: { maxVirtualTimeUs: msToUs(1200), stopWhenIdle: false },
    traceRecorder: trace
  });
  engine.registerComponent(makeLink("l-drv-pri", "drv", "primary", 2));
  engine.registerComponent(makeLink("l-pri-rep1", "primary", "replica-1", 5));
  engine.registerComponent(driver);
  engine.registerComponent(primary);
  engine.registerComponent(replica);
  engine.registerComponent(new FaultSchedulerComponent(opts.faults));
  return { engine, driver, primary, replica, replMonitor, resMonitor, trace };
}

describe("v0.4.0 @paradox/protocols resilience & durability integration", () => {
  it("aborts writes atomically on DISK_FAILURE under DURABLE_WAL without corrupting log/KV and retries cleanly after DISK_RECOVER", () => {
    const sim = buildReplicationScenario({
      crashDurabilityMode: "DURABLE_WAL",
      faults: [
        { id: "df-1", atTimeMs: 10, type: "DISK_FAILURE", targetId: "primary", mode: "FAIL_WRITES", durationMs: 100 }
      ],
      ops: [
        {
          atMs: 0,
          envelope: {
            messageId: "m1",
            kind: "DB_REQUEST",
            requestId: "w-before",
            operation: "WRITE",
            sourceNodeId: "drv",
            targetNodeId: "primary",
            replyToNodeId: "drv",
            meta: { key: "k1", value: "v1", idempotencyKey: "ik-1" }
          }
        },
        {
          atMs: 30,
          envelope: {
            messageId: "m2",
            kind: "DB_REQUEST",
            requestId: "w-during-fail",
            operation: "WRITE",
            sourceNodeId: "drv",
            targetNodeId: "primary",
            replyToNodeId: "drv",
            meta: { key: "k1", value: "v2", idempotencyKey: "ik-2" }
          }
        },
        {
          atMs: 150,
          envelope: {
            messageId: "m3",
            kind: "DB_REQUEST",
            requestId: "w-after-recover",
            operation: "WRITE",
            sourceNodeId: "drv",
            targetNodeId: "primary",
            replyToNodeId: "drv",
            meta: { key: "k1", value: "v2", idempotencyKey: "ik-2" }
          }
        }
      ]
    });

    sim.engine.runToCompletion();
    const byReq = new Map(sim.driver.responses.map((r) => [r.requestId, r]));
    expect(byReq.get("w-before")?.ok).toBe(true);
    expect(byReq.get("w-during-fail")?.ok).toBe(false);
    expect(byReq.get("w-during-fail")?.failureReason).toBe("DISK_IO_ERROR");
    expect(byReq.get("w-after-recover")?.ok).toBe(true);
    expect(sim.primary.getLogEntries().map((e) => e.lsn)).toEqual([1, 2]);
    expect(sim.primary.getKvEntry("k1")?.value).toBe("v2");
    expect(sim.resMonitor.getSummary().diskIoErrors).toBe(1);
    expect(sim.resMonitor.getSummary().duplicateMutationsExecuted).toBe(0);
  });

  it("causes WAL flush failure + real ackedWritesLost on subsequent NODE_CRASH under VOLATILE_TAIL_LOSS", () => {
    const sim = buildReplicationScenario({
      crashDurabilityMode: "VOLATILE_TAIL_LOSS",
      faults: [
        { id: "df-wal", atTimeMs: 5, type: "DISK_FAILURE", targetId: "primary", mode: "FAIL_WRITES", durationMs: 100 },
        { id: "crash-pri", atTimeMs: 80, type: "NODE_CRASH", targetId: "primary" },
        { id: "rec-pri", atTimeMs: 150, type: "NODE_RECOVER", targetId: "primary" }
      ],
      ops: [
        {
          atMs: 20,
          envelope: {
            messageId: "mw1",
            kind: "DB_REQUEST",
            requestId: "w-vol-1",
            operation: "WRITE",
            sourceNodeId: "drv",
            targetNodeId: "primary",
            replyToNodeId: "drv",
            meta: { key: "k1", value: "volatile-acked" }
          }
        }
      ]
    });

    sim.engine.runToCompletion();
    const reply = sim.driver.responses.find((r) => r.requestId === "w-vol-1");
    expect(reply?.ok).toBe(true);
    expect(reply?.meta?.durable).toBe(false);
    expect(sim.resMonitor.getSummary().diskWalFlushFailures).toBeGreaterThanOrEqual(1);
    expect(sim.replMonitor.getSummary().ackedWritesLost).toBeGreaterThanOrEqual(1);
    expect(sim.primary.getLogEntries()).toHaveLength(0);
  });

  it("blocks PERSISTENT_KV replica appends during DISK_FAILURE, slows I/O, detects clock skew anomalies, and restores snapshots identically", () => {
    const buildComplex = () =>
      buildReplicationScenario({
        crashDurabilityMode: "DURABLE_WAL",
        replicaCrashPersistence: "PERSISTENT_KV",
        writeAckPolicy: "SYNC_QUORUM",
        faults: [
          { id: "rep-df", atTimeMs: 5, type: "DISK_FAILURE", targetId: "replica-1", mode: "FAIL_WRITES", durationMs: 115 },
          { id: "pri-skew-1", atTimeMs: 10, type: "CLOCK_SKEW", targetId: "primary", offsetMs: 300 },
          { id: "pri-skew-2", atTimeMs: 180, type: "CLOCK_SKEW_RESET", targetId: "primary" },
          { id: "rep-slow", atTimeMs: 140, type: "DISK_SLOW_IO", targetId: "replica-1", addedLatencyMs: 20, durationMs: 200 }
        ],
        ops: [
          {
            atMs: 20,
            envelope: {
              messageId: "m-s1",
              kind: "DB_REQUEST",
              requestId: "w-sync-1",
              operation: "WRITE",
              sourceNodeId: "drv",
              targetNodeId: "primary",
              replyToNodeId: "drv",
              meta: { key: "k1", value: "before-skew-reset" }
            }
          },
          {
            atMs: 200,
            envelope: {
              messageId: "m-s2",
              kind: "DB_REQUEST",
              requestId: "w-sync-2",
              operation: "WRITE",
              sourceNodeId: "drv",
              targetNodeId: "primary",
              replyToNodeId: "drv",
              meta: { key: "k1", value: "after-skew-reset" }
            }
          }
        ]
      });

    const sim = buildComplex();
    sim.engine.initialize();
    for (let i = 0; i < 6; i += 1) {
      sim.engine.step();
    }
    const checkpoint = sim.engine.snapshot();
    const replMonSnap = sim.replMonitor.snapshot();
    const resMonSnap = sim.resMonitor.snapshot();
    sim.engine.runToCompletion();

    const targetHash = sim.engine.getCanonicalStateHash();
    expect(sim.driver.responses.filter((r) => r.ok)).toHaveLength(2);
    expect(sim.resMonitor.getSummary().diskIoErrors).toBeGreaterThanOrEqual(1);
    expect(sim.resMonitor.getSummary().diskSlowIoOps).toBeGreaterThanOrEqual(1);
    expect(sim.resMonitor.getSummary().clockSkewAnomalies).toBeGreaterThanOrEqual(1);
    expect(sim.primary.getLogEntries().map((e) => e.lsn)).toEqual([1, 2]);
    expect(sim.replica.getAppliedLsn()).toBe(2);

    const restoredSim = buildComplex();
    restoredSim.engine.restore(checkpoint);
    restoredSim.replMonitor.restore(replMonSnap);
    restoredSim.resMonitor.restore(resMonSnap);
    restoredSim.engine.runToCompletion();
    expect(restoredSim.engine.getCanonicalStateHash()).toBe(targetHash);
    expect(restoredSim.resMonitor.getSummary()).toEqual(sim.resMonitor.getSummary());
  });

  it("drains ReplicatedReplica readQueue after DISK_IO_ERROR recovery, avoids double disk error counting, and times out forwardedReads cleanly", () => {
    const l = new LinkDirectory();
    l.register("d-rep", "d", "rep");
    l.register("rep-pri", "pri", "rep");
    const resMon = new ResilienceMonitor();
    const replMon = new ReplicationConsistencyMonitor();
    const responses: NetworkEnvelope[] = [];
    const drv: SimulationComponent = {
      id: "d",
      kind: "drv",
      init(ctx) {
        for (const reqId of ["r1", "r2"]) {
          sendOverLink(ctx, l, {
            messageId: `m-${reqId}`,
            kind: "DB_REQUEST",
            requestId: reqId,
            operation: "READ",
            sourceNodeId: "d",
            targetNodeId: "rep",
            replyToNodeId: "d",
            causalParentEventId: null
          });
        }
      },
      onEvent(ev) {
        if (ev.kind === NODE_DELIVERY_EVENT_KIND) {
          responses.push(ev.payload as NetworkEnvelope);
        }
      },
      snapshot() {
        return { count: responses.length };
      },
      restore() {}
    };
    const pri = new ReplicatedPrimaryComponent({
      id: "pri",
      replicaIds: ["rep"],
      replicationMode: "ASYNC",
      writeAckPolicy: "LEADER_ONLY",
      readLatencyMs: 5,
      writeLatencyMs: 10,
      maxConnections: 2,
      maxQueueDepth: 8,
      replicationDelayMs: 5,
      links: l,
      monitor: replMon,
      resilienceMonitor: resMon
    });
    const rep = new ReplicatedReplicaComponent({
      id: "rep",
      primaryId: "pri",
      applyLatencyMs: 2,
      readLatencyMs: 20,
      maxConnections: 1,
      maxQueueDepth: 8,
      waitForLsnTimeoutMs: 40,
      links: l,
      monitor: replMon,
      resilienceMonitor: resMon
    });
    const eng = new SimulationEngine({
      engineVersion: "0.4.0",
      experimentSchemaVersion: "1.2.0",
      masterSeed: "rep-disk-queue",
      termination: { maxVirtualTimeUs: msToUs(300), stopWhenIdle: true }
    });
    eng.registerComponent(makeLink("d-rep", "d", "rep", 1));
    eng.registerComponent(makeLink("rep-pri", "pri", "rep", 5));
    eng.registerComponent(drv);
    eng.registerComponent(pri);
    eng.registerComponent(rep);
    eng.registerSystemComponent(replMon);
    eng.registerSystemComponent(resMon);
    eng.registerSystemComponent(
      new FaultSchedulerComponent([
        { id: "df", atTimeMs: 0, type: "DISK_FAILURE", targetId: "rep", mode: "FAIL_ALL_IO", durationMs: 30 }
      ])
    );

    eng.runToCompletion();
    const byReq = new Map(responses.map((r) => [r.requestId, r]));
    expect(byReq.get("r1")?.ok).toBe(false);
    expect(byReq.get("r1")?.failureReason).toBe("DISK_IO_ERROR");
    expect(byReq.get("r2")?.ok).toBe(true);
    expect(rep.isIdle()).toBe(true);
    expect((rep.snapshot() as { diskModel?: { diskErrorsCount: number } }).diskModel?.diskErrorsCount).toBe(1);
    expect(resMon.getSummary().diskIoErrors).toBe(1);

    // Forwarded PRIMARY_LOCAL_READ times out cleanly if Primary is partitioned instead of wedging replica.isIdle()
    const fwdResps: NetworkEnvelope[] = [];
    const l2 = new LinkDirectory();
    l2.register("d2-rep", "d2", "rep2");
    l2.register("rep2-pri2", "pri2", "rep2");
    const drv2: SimulationComponent = {
      id: "d2",
      kind: "drv",
      init(ctx) {
        sendOverLink(ctx, l2, {
          messageId: "m-fwd",
          kind: "DB_REQUEST",
          requestId: "r-fwd-timeout",
          operation: "READ",
          sourceNodeId: "d2",
          targetNodeId: "rep2",
          replyToNodeId: "d2",
          meta: { consistency: "PRIMARY_LOCAL_READ" },
          causalParentEventId: null
        });
      },
      onEvent(ev) {
        if (ev.kind === NODE_DELIVERY_EVENT_KIND) {
          fwdResps.push(ev.payload as NetworkEnvelope);
        }
      },
      snapshot() {
        return {};
      },
      restore() {}
    };
    const rm2 = new ReplicationConsistencyMonitor();
    const pri2 = new ReplicatedPrimaryComponent({
      id: "pri2",
      replicaIds: ["rep2"],
      replicationMode: "ASYNC",
      writeAckPolicy: "LEADER_ONLY",
      readLatencyMs: 5,
      writeLatencyMs: 10,
      maxConnections: 2,
      maxQueueDepth: 8,
      replicationDelayMs: 5,
      links: l2,
      monitor: rm2
    });
    const rep2 = new ReplicatedReplicaComponent({
      id: "rep2",
      primaryId: "pri2",
      applyLatencyMs: 2,
      readLatencyMs: 5,
      maxConnections: 2,
      maxQueueDepth: 8,
      consistencyViolationBehavior: "FORWARD_TO_PRIMARY",
      waitForLsnTimeoutMs: 40,
      links: l2,
      monitor: rm2
    });
    const eng2 = new SimulationEngine({
      engineVersion: "0.4.0",
      experimentSchemaVersion: "1.2.0",
      masterSeed: "rep-fwd-timeout",
      termination: { maxVirtualTimeUs: msToUs(300), stopWhenIdle: true }
    });
    eng2.registerComponent(makeLink("d2-rep", "d2", "rep2", 1));
    eng2.registerComponent(makeLink("rep2-pri2", "pri2", "rep2", 5));
    eng2.registerComponent(drv2);
    eng2.registerComponent(pri2);
    eng2.registerComponent(rep2);
    eng2.registerSystemComponent(rm2);
    eng2.registerSystemComponent(
      new FaultSchedulerComponent([
        { id: "cut", atTimeMs: 0, type: "LINK_DISCONNECT", targetId: "rep2-pri2", direction: "BOTH" }
      ])
    );
    eng2.runToCompletion();
    expect(fwdResps).toHaveLength(1);
    expect(fwdResps[0]?.ok).toBe(false);
    expect(fwdResps[0]?.failureReason).toBe("FORWARD_READ_TIMEOUT_504");
    expect(rep2.isIdle()).toBe(true);
  });
});
