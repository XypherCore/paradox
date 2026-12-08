import { describe, expect, it } from "vitest";
import {
  EventPriority,
  PARADOX_CORE_VERSION,
  ParadoxError,
  SimulationEngine,
  asSimTimeUs,
  msToUs,
  type SimulationComponent,
  type SimulationContext,
  type SimulationEvent
} from "@paradox/core";
import { FaultSchedulerComponent, type ScheduledFault } from "@paradox/faults";
import { MetricsCollector } from "@paradox/metrics";
import { TraceStore } from "@paradox/trace";
import {
  ApplicationServerComponent,
  BidirectionalNetworkLinkComponent,
  ClientWorkloadComponent,
  LinkDirectory,
  sendOverLink,
  type NetworkEnvelope
} from "@paradox/components";
import {
  ReplicatedPrimaryComponent,
  ReplicatedReplicaComponent,
  ReplicationConsistencyMonitor,
  validateReplicationPolicyConfig,
  type ConsistencyViolationBehavior,
  type CrashDurabilityMode,
  type ReplicaCrashPersistence,
  type ReplicationMode,
  type ReplicationPolicyValidationInput,
  type StandbyAckStage,
  type WriteAckPolicy
} from "../src/index.js";

interface ProtocolHarnessOptions {
  readonly seed?: string;
  readonly replicationMode?: ReplicationMode;
  readonly writeAckPolicy?: WriteAckPolicy;
  readonly requiredSyncReplicas?: number;
  readonly standbyAckStage?: StandbyAckStage;
  readonly writeAckTimeoutMs?: number;
  readonly crashDurabilityMode?: CrashDurabilityMode;
  readonly walFlushIntervalMs?: number;
  readonly replicaCount?: number;
  readonly replicaCrashPersistence?: ReplicaCrashPersistence;
  readonly replicaApplyLatencyMs?: number;
  readonly maxOutOfOrderBuffer?: number;
  readonly maxLogEntries?: number;
  readonly replicationBatchSize?: number;
  readonly replicationDelayMs?: number;
  readonly catchupIntervalMs?: number;
  readonly replLinkLatencyMs?: number;
  readonly replLinkJitterMs?: number;
  readonly replPacketLossRate?: number;
  readonly replPreserveFifo?: boolean;
  readonly replicaConsistencyBehavior?: ConsistencyViolationBehavior;
  readonly clientMaxRequests?: number;
  readonly clientRateRps?: number;
  readonly clientReadRatio?: number;
  readonly clientTimeoutMs?: number;
  readonly appServiceTimeMs?: number;
  readonly faults?: readonly ScheduledFault[];
  readonly maxVirtualTimeMs?: number;
  readonly stopWhenIdle?: boolean;
}

class ScheduledEnvelopeInjector implements SimulationComponent {
  public readonly id: string;
  public readonly kind = "test_injector";
  private readonly links: LinkDirectory;
  private readonly items: Array<{ atMs: number; envelope: NetworkEnvelope }>;

  public constructor(
    id: string,
    links: LinkDirectory,
    items: Array<{ atMs: number; envelope: NetworkEnvelope }>
  ) {
    this.id = id;
    this.links = links;
    this.items = items;
  }

  public init(ctx: SimulationContext): void {
    for (let i = 0; i < this.items.length; i += 1) {
      const item = this.items[i]!;
      ctx.schedule({
        timestampUs: msToUs(item.atMs),
        priority: EventPriority.COMPONENT_WORK,
        kind: "TEST_INJECT_ENVELOPE",
        targetComponentId: this.id,
        payload: i
      });
    }
  }

  public onEvent(event: SimulationEvent, ctx: SimulationContext): void {
    if (event.kind !== "TEST_INJECT_ENVELOPE") return;
    const idx = event.payload as number;
    const item = this.items[idx];
    if (!item) return;
    sendOverLink(ctx, this.links, item.envelope);
  }

  public snapshot(): unknown {
    return { count: this.items.length };
  }

  public restore(): void {
    // Immutable schedule in tests
  }
}

function buildReplicationHarness(opts: ProtocolHarnessOptions = {}) {
  const traceStore = new TraceStore();
  const metrics = new MetricsCollector({ windowUs: asSimTimeUs(10_000) });
  const monitor = new ReplicationConsistencyMonitor();
  const links = new LinkDirectory();

  const replicaCount = opts.replicaCount ?? 2;
  const replicaIds = Array.from({ length: replicaCount }, (_, idx) => `replica-${String(idx + 1)}`);

  links.register("link-client-app", "client-1", "app-1");
  links.register("link-app-primary", "app-1", "primary-1");
  for (const rId of replicaIds) {
    links.register(`link-app-${rId}`, "app-1", rId);
    links.register(`link-primary-${rId}`, "primary-1", rId);
  }

  const client = new ClientWorkloadComponent({
    id: "client-1",
    targetId: "app-1",
    arrivalPattern: "finite_batch",
    rateRps: opts.clientRateRps ?? 50,
    maxRequests: opts.clientMaxRequests ?? 4,
    requestTimeoutMs: opts.clientTimeoutMs ?? 500,
    readRatio: opts.clientReadRatio ?? 0,
    keySpaceSize: 2,
    sessionCount: 1,
    operationConsistency: "EVENTUAL",
    links,
    metricsSink: metrics,
    replicationSink: monitor
  });

  const app = new ApplicationServerComponent({
    id: "app-1",
    serviceTimeMs: opts.appServiceTimeMs ?? 1,
    maxConcurrency: 32,
    maxQueueDepth: 64,
    downstreamTargetId: "primary-1",
    downstreamTimeoutMs: (opts.clientTimeoutMs ?? 500) + 100,
    downstreamWriteTargetId: "primary-1",
    downstreamReadTargets: replicaIds,
    readRoutingPolicy: "REPLICAS_ROUND_ROBIN",
    links,
    metricsSink: metrics
  });

  const primary = new ReplicatedPrimaryComponent({
    id: "primary-1",
    replicaIds,
    replicationMode: opts.replicationMode ?? "ASYNC",
    writeAckPolicy: opts.writeAckPolicy ?? "LEADER_ONLY",
    ...(opts.requiredSyncReplicas !== undefined ? { requiredSyncReplicas: opts.requiredSyncReplicas } : {}),
    standbyAckStage: opts.standbyAckStage ?? "APPLIED",
    ...(opts.writeAckTimeoutMs !== undefined ? { writeAckTimeoutMs: opts.writeAckTimeoutMs } : {}),
    writeTimeoutBehavior: "RETURN_TIMEOUT_KEEP_LOCAL",
    crashDurabilityMode: opts.crashDurabilityMode ?? "DURABLE_WAL",
    recoveryPolicy: "FIXED_LEADER_LOG_RECONCILE",
    readLatencyMs: 2,
    writeLatencyMs: 2,
    maxConnections: 32,
    maxQueueDepth: 64,
    ...(opts.replicationDelayMs !== undefined ? { replicationDelayMs: opts.replicationDelayMs } : {}),
    replicationBatchSize: opts.replicationBatchSize ?? 8,
    catchupIntervalMs: opts.catchupIntervalMs ?? 25,
    ...(opts.maxLogEntries !== undefined ? { maxLogEntries: opts.maxLogEntries } : {}),
    ...(opts.walFlushIntervalMs !== undefined ? { walFlushIntervalMs: opts.walFlushIntervalMs } : {}),
    links,
    metricsSink: metrics,
    monitor
  });

  const replicas = replicaIds.map(
    (rId) =>
      new ReplicatedReplicaComponent({
        id: rId,
        primaryId: "primary-1",
        applyLatencyMs: opts.replicaApplyLatencyMs ?? 3,
        readLatencyMs: 2,
        maxConnections: 32,
        maxQueueDepth: 64,
        ...(opts.maxOutOfOrderBuffer !== undefined ? { maxOutOfOrderBuffer: opts.maxOutOfOrderBuffer } : {}),
        crashPersistence: opts.replicaCrashPersistence ?? "PERSISTENT_KV",
        defaultReadConsistency: "EVENTUAL",
        consistencyViolationBehavior: opts.replicaConsistencyBehavior ?? "SERVE_ANYWAY",
        waitForLsnTimeoutMs: 150,
        links,
        metricsSink: metrics,
        monitor
      })
  );

  const linkDir = (baseLatencyMs: number, jitterMs = 0, packetLossRate = 0, preserveFifoOrder = true) => ({
    baseLatencyMs,
    jitterMs,
    packetLossRate,
    connectivity: "CONNECTED" as const,
    preserveFifoOrder
  });

  const networkLinks: BidirectionalNetworkLinkComponent[] = [
    new BidirectionalNetworkLinkComponent({
      id: "link-client-app",
      sourceId: "client-1",
      targetId: "app-1",
      forward: linkDir(1),
      reverse: linkDir(1)
    }),
    new BidirectionalNetworkLinkComponent({
      id: "link-app-primary",
      sourceId: "app-1",
      targetId: "primary-1",
      forward: linkDir(2),
      reverse: linkDir(2)
    })
  ];

  for (const rId of replicaIds) {
    networkLinks.push(
      new BidirectionalNetworkLinkComponent({
        id: `link-app-${rId}`,
        sourceId: "app-1",
        targetId: rId,
        forward: linkDir(2),
        reverse: linkDir(2)
      }),
      new BidirectionalNetworkLinkComponent({
        id: `link-primary-${rId}`,
        sourceId: "primary-1",
        targetId: rId,
        forward: linkDir(
          opts.replLinkLatencyMs ?? 5,
          opts.replLinkJitterMs ?? 0,
          opts.replPacketLossRate ?? 0,
          opts.replPreserveFifo ?? true
        ),
        reverse: linkDir(opts.replLinkLatencyMs ?? 5)
      })
    );
  }

  const engine = new SimulationEngine({
    engineVersion: PARADOX_CORE_VERSION,
    experimentSchemaVersion: "1.1.0",
    masterSeed: opts.seed ?? "protocols-core-test",
    termination: {
      maxVirtualTimeUs: msToUs(opts.maxVirtualTimeMs ?? 500),
      ...(opts.stopWhenIdle !== undefined ? { stopWhenIdle: opts.stopWhenIdle } : {})
    },
    traceRecorder: traceStore,
    metricsHook: metrics
  });

  engine.registerComponent(monitor);
  engine.registerComponent(client);
  engine.registerComponent(app);
  engine.registerComponent(primary);
  for (const r of replicas) engine.registerComponent(r);
  for (const l of networkLinks) engine.registerComponent(l);
  if (opts.faults && opts.faults.length > 0) {
    engine.registerComponent(new FaultSchedulerComponent(opts.faults));
  }

  return { engine, traceStore, metrics, monitor, links, client, app, primary, replicas };
}

describe("@paradox/protocols replication policy validation & state machines", () => {
  it("enforces coherent mode/ack/timeout/recovery combinations and rejects consensus-dependent policies", () => {
    const base: ReplicationPolicyValidationInput = {
      replicaIds: ["replica-1", "replica-2"],
      replicationMode: "ASYNC",
      writeAckPolicy: "LEADER_ONLY",
      standbyAckStage: "APPLIED",
      crashDurabilityMode: "DURABLE_WAL",
      recoveryPolicy: "FIXED_LEADER_LOG_RECONCILE",
      writeTimeoutBehavior: "RETURN_TIMEOUT_KEEP_LOCAL"
    };

    expect(validateReplicationPolicyConfig(base)).toBe(0);
    expect(
      validateReplicationPolicyConfig({
        ...base,
        replicationMode: "SEMI_SYNC",
        writeAckPolicy: "SYNC_QUORUM",
        requiredSyncReplicas: 1
      })
    ).toBe(1);
    expect(
      validateReplicationPolicyConfig({
        ...base,
        replicationMode: "SYNC_ALL",
        writeAckPolicy: "SYNC_ALL"
      })
    ).toBe(2);

    // Reject duplicate replicaIds
    expect(() =>
      validateReplicationPolicyConfig({ ...base, replicaIds: ["replica-1", "replica-1"] })
    ).toThrow(ParadoxError);

    // Reject consensus-dependent recovery strategies
    try {
      validateReplicationPolicyConfig({ ...base, recoveryPolicy: "PROMOTE_REPLICA" });
      expect.fail("Expected consensus rejection for PROMOTE_REPLICA");
    } catch (err) {
      expect(err).toBeInstanceOf(ParadoxError);
      expect((err as ParadoxError).code).toBe("INVALID_EXPERIMENT_SCHEMA");
      expect((err as ParadoxError).details?.reasonCode).toBe("CONSENSUS_REQUIRED_FOR_RECOVERY");
    }

    // Reject unsupported timeout rollback model
    expect(() =>
      validateReplicationPolicyConfig({ ...base, writeTimeoutBehavior: "ABORT_UNAPPLIED" })
    ).toThrow(ParadoxError);

    // Reject contradictory mode + ack pairings
    expect(() =>
      validateReplicationPolicyConfig({ ...base, replicationMode: "ASYNC", writeAckPolicy: "SYNC_QUORUM" })
    ).toThrow(ParadoxError);
    expect(() =>
      validateReplicationPolicyConfig({ ...base, replicationMode: "ASYNC", requiredSyncReplicas: 1 })
    ).toThrow(ParadoxError);
    expect(() =>
      validateReplicationPolicyConfig({ ...base, replicationMode: "SEMI_SYNC", writeAckPolicy: "LEADER_ONLY" })
    ).toThrow(ParadoxError);
    expect(() =>
      validateReplicationPolicyConfig({
        ...base,
        replicationMode: "SEMI_SYNC",
        writeAckPolicy: "SYNC_QUORUM",
        requiredSyncReplicas: 3
      })
    ).toThrow(ParadoxError);
    expect(() =>
      validateReplicationPolicyConfig({ ...base, replicationMode: "SYNC_ALL", writeAckPolicy: "SYNC_QUORUM" })
    ).toThrow(ParadoxError);

    // Reject synchronous ack modes paired with VOLATILE_TAIL_LOSS (cannot preserve commit guarantee on fixed-primary crash without consensus)
    try {
      validateReplicationPolicyConfig({
        ...base,
        replicationMode: "SEMI_SYNC",
        writeAckPolicy: "SYNC_QUORUM",
        crashDurabilityMode: "VOLATILE_TAIL_LOSS"
      });
      expect.fail("Expected CONSENSUS_REQUIRED_FOR_RECOVERY");
    } catch (err) {
      expect((err as ParadoxError).details?.reasonCode).toBe("CONSENSUS_REQUIRED_FOR_RECOVERY");
    }
  });

  it("distinguishes LOG_RECEIVED vs APPLIED standby ack stages and survives partial partition under SEMI_SYNC", () => {
    const recvHarness = buildReplicationHarness({
      replicationMode: "SYNC_ALL",
      writeAckPolicy: "SYNC_ALL",
      standbyAckStage: "LOG_RECEIVED",
      replicaApplyLatencyMs: 60,
      clientMaxRequests: 1,
      stopWhenIdle: true
    });
    expect(recvHarness.engine.runToCompletion().status).toBe("COMPLETED_BY_CONDITION");

    const recvAckEvent = recvHarness.traceStore.getAll().find((e) => e.type === "REPL_WRITE_ACKED");
    const recvAppliedEvent = recvHarness.traceStore
      .getAll()
      .find((e) => e.type === "REPL_ENTRY_APPLIED" && e.componentId === "replica-1");
    expect(recvAckEvent).toBeDefined();
    expect(recvAppliedEvent).toBeDefined();
    // LOG_RECEIVED acknowledges BEFORE standby finished slow 60ms KV apply
    expect(recvAckEvent!.virtualTimeUs).toBeLessThan(recvAppliedEvent!.virtualTimeUs);

    const appliedHarness = buildReplicationHarness({
      replicationMode: "SYNC_ALL",
      writeAckPolicy: "SYNC_ALL",
      standbyAckStage: "APPLIED",
      replicaApplyLatencyMs: 60,
      clientMaxRequests: 1,
      stopWhenIdle: true
    });
    expect(appliedHarness.engine.runToCompletion().status).toBe("COMPLETED_BY_CONDITION");

    const appliedAckEvent = appliedHarness.traceStore.getAll().find((e) => e.type === "REPL_WRITE_ACKED");
    const standbyAppliedEvent = appliedHarness.traceStore
      .getAll()
      .find((e) => e.type === "REPL_ENTRY_APPLIED" && e.componentId === "replica-1");
    expect(appliedAckEvent).toBeDefined();
    expect(standbyAppliedEvent).toBeDefined();
    // APPLIED ack waits for standby apply + return ACK delivery
    expect(appliedAckEvent!.virtualTimeUs).toBeGreaterThan(standbyAppliedEvent!.virtualTimeUs);

    // SEMI_SYNC (required=1 of 2) succeeds when replica-2 is partitioned, then catchup heals replica-2 on reconnect
    const semiHarness = buildReplicationHarness({
      replicationMode: "SEMI_SYNC",
      writeAckPolicy: "SYNC_QUORUM",
      requiredSyncReplicas: 1,
      replicaCount: 2,
      clientMaxRequests: 3,
      clientRateRps: 40,
      catchupIntervalMs: 30,
      maxVirtualTimeMs: 450,
      faults: [
        {
          id: "cut-r2",
          atTimeMs: 0,
          type: "LINK_DISCONNECT",
          targetId: "link-primary-replica-2",
          direction: "FORWARD"
        },
        {
          id: "heal-r2",
          atTimeMs: 200,
          type: "LINK_RECONNECT",
          targetId: "link-primary-replica-2",
          direction: "FORWARD"
        }
      ]
    });
    semiHarness.engine.runToCompletion();

    expect(semiHarness.monitor.getSummary().writesCommitted).toBe(3);
    expect(semiHarness.monitor.getSummary().writesAcknowledged).toBe(3);
    expect(semiHarness.replicas[0]!.getAppliedLsn()).toBe(3);
    expect(semiHarness.replicas[1]!.getAppliedLsn()).toBe(3);
    expect(semiHarness.primary.getReplicaProgress().every((p) => p.lagEntries === 0)).toBe(true);
  });

  it("handles Option A write ack timeout (RETURN_TIMEOUT_KEEP_LOCAL) without synthetic rollback and syncs upon reconnect", () => {
    const harness = buildReplicationHarness({
      replicaCount: 1,
      replicationMode: "SYNC_ALL",
      writeAckPolicy: "SYNC_ALL",
      writeAckTimeoutMs: 40,
      clientTimeoutMs: 500,
      clientMaxRequests: 1,
      catchupIntervalMs: 25,
      maxVirtualTimeMs: 400,
      faults: [
        {
          id: "partition-forward",
          atTimeMs: 0,
          type: "LINK_DISCONNECT",
          targetId: "link-primary-replica-1",
          direction: "FORWARD"
        },
        {
          id: "reconnect-forward",
          atTimeMs: 200,
          type: "LINK_RECONNECT",
          targetId: "link-primary-replica-1",
          direction: "FORWARD"
        }
      ]
    });
    harness.engine.runToCompletion();

    const summary = harness.monitor.getSummary();
    expect(summary.writesCommitted).toBe(1);
    expect(summary.writeAckTimeouts).toBe(1);
    expect(summary.uncertainTimeoutsTotal).toBe(1);
    expect(summary.writesAcknowledged).toBe(0);

    // Primary kept local state (no rollback)
    expect(harness.primary.getHeadLsn()).toBe(1);
    const writtenEntry = harness.primary.getLogEntries()[0]!;
    const primaryKv = harness.primary.getKvEntry(writtenEntry.key);
    expect(primaryKv).toBeDefined();
    expect(primaryKv!.lsn).toBe(1);

    // Client saw failed/uncertain write timeout
    const failedTrace = harness.traceStore
      .getAll()
      .find((e) => e.type === "REQUEST_FAILED" && e.componentId === "client-1");
    expect(failedTrace?.failureReason).toBe("REPL_WRITE_ACK_TIMEOUT");

    // After partition healed at t=200ms, periodic catch-up propagated kept write to replica-1
    expect(harness.replicas[0]!.getAppliedLsn()).toBe(1);
    expect(harness.replicas[0]!.getKvEntry(writtenEntry.key)?.value).toBe(primaryKv!.value);
  });

  it("recovers cleanly from packet loss and non-FIFO out-of-order batches with bounded buffers and duplicate idempotency", () => {
    const lossHarness = buildReplicationHarness({
      seed: "ooo-loss-matrix",
      replicaCount: 1,
      replicationMode: "ASYNC",
      writeAckPolicy: "LEADER_ONLY",
      replicationBatchSize: 1,
      catchupIntervalMs: 30,
      replLinkLatencyMs: 8,
      replLinkJitterMs: 20,
      replPacketLossRate: 0.25,
      replPreserveFifo: false,
      clientMaxRequests: 10,
      clientRateRps: 200,
      maxVirtualTimeMs: 1200
    });
    lossHarness.engine.runToCompletion();

    const primary = lossHarness.primary;
    const replica = lossHarness.replicas[0]!;
    expect(primary.getHeadLsn()).toBe(10);
    expect(replica.getAppliedLsn()).toBe(10);
    expect(replica.getOutOfOrderBufferSize()).toBe(0);
    expect(lossHarness.monitor.getSummary().enforcedViolations.consistentPrefix).toBe(0);
    expect(replica.getKvEntry("k1")).toEqual(primary.getKvEntry("k1"));
    expect(replica.getKvEntry("k2")).toEqual(primary.getKvEntry("k2"));

    // Verify bounded maxOutOfOrderBuffer & duplicate ignoring deterministically via direct adversary frames
    const edgeHarness = buildReplicationHarness({
      replicaCount: 1,
      replicationMode: "ASYNC",
      writeAckPolicy: "LEADER_ONLY",
      maxOutOfOrderBuffer: 2,
      clientMaxRequests: 0,
      maxVirtualTimeMs: 300
    });

    const injector = new ScheduledEnvelopeInjector("adv-1", edgeHarness.links, [
      // Missing lsn=1 -> lsn=2,3 buffer up; lsn=4 overflows maxOutOfOrderBuffer=2; lsn=2 duplicate is ignored
      {
        atMs: 5,
        envelope: {
          messageId: "m-gap-2",
          kind: "REPL_APPEND_REQ",
          requestId: "r-2",
          operation: "WRITE",
          sourceNodeId: "primary-1",
          targetNodeId: "replica-1",
          replyToNodeId: "primary-1",
          meta: {
            epoch: 1,
            prevLsn: 1,
            prevEpoch: 1,
            expectedLsn: 2,
            entries: [{ epoch: 1, lsn: 2, key: "k1", value: "v2", writtenAtUs: asSimTimeUs(1000) }]
          },
          causalParentEventId: null
        }
      },
      {
        atMs: 6,
        envelope: {
          messageId: "m-gap-2-dup",
          kind: "REPL_APPEND_REQ",
          requestId: "r-2-dup",
          operation: "WRITE",
          sourceNodeId: "primary-1",
          targetNodeId: "replica-1",
          replyToNodeId: "primary-1",
          meta: {
            epoch: 1,
            prevLsn: 1,
            prevEpoch: 1,
            expectedLsn: 2,
            entries: [{ epoch: 1, lsn: 2, key: "k1", value: "v2", writtenAtUs: asSimTimeUs(1000) }]
          },
          causalParentEventId: null
        }
      },
      {
        atMs: 7,
        envelope: {
          messageId: "m-gap-3",
          kind: "REPL_APPEND_REQ",
          requestId: "r-3",
          operation: "WRITE",
          sourceNodeId: "primary-1",
          targetNodeId: "replica-1",
          replyToNodeId: "primary-1",
          meta: {
            epoch: 1,
            prevLsn: 2,
            prevEpoch: 1,
            expectedLsn: 3,
            entries: [{ epoch: 1, lsn: 3, key: "k1", value: "v3", writtenAtUs: asSimTimeUs(2000) }]
          },
          causalParentEventId: null
        }
      },
      {
        atMs: 8,
        envelope: {
          messageId: "m-gap-4-overflow",
          kind: "REPL_APPEND_REQ",
          requestId: "r-4",
          operation: "WRITE",
          sourceNodeId: "primary-1",
          targetNodeId: "replica-1",
          replyToNodeId: "primary-1",
          meta: {
            epoch: 1,
            prevLsn: 3,
            prevEpoch: 1,
            expectedLsn: 4,
            entries: [{ epoch: 1, lsn: 4, key: "k1", value: "v4", writtenAtUs: asSimTimeUs(3000) }]
          },
          causalParentEventId: null
        }
      }
    ]);
    edgeHarness.engine.registerComponent(injector);
    edgeHarness.engine.runToCompletion();

    const r1 = edgeHarness.replicas[0]!;
    expect(r1.getDuplicateEntriesIgnored()).toBeGreaterThanOrEqual(1);
    expect(r1.getOutOfOrderBufferSize()).toBe(2);
    expect(r1.getAppliedLsn()).toBe(0);
    expect(
      edgeHarness.traceStore.getAll().some((e) => e.type === "REPL_OOO_BUFFER_FULL")
    ).toBe(true);
  });

  it("enforces maxLogEntries resource cap deterministically", () => {
    const capHarness = buildReplicationHarness({
      replicaCount: 1,
      replicationMode: "ASYNC",
      writeAckPolicy: "LEADER_ONLY",
      maxLogEntries: 2,
      clientMaxRequests: 4,
      clientRateRps: 50,
      maxVirtualTimeMs: 300
    });
    capHarness.engine.runToCompletion();

    expect(capHarness.primary.getHeadLsn()).toBe(2);
    expect(
      capHarness.traceStore.getAll().filter((e) => e.type === "REPL_LOG_LIMIT_EXCEEDED").length
    ).toBe(2);
  });

  it("handles VOLATILE_TAIL_LOSS vs DURABLE_WAL crashes, epoch non-reuse, divergent replica truncation, stale epoch rejection, and replica crash persistence", () => {
    // 1. Primary VOLATILE_TAIL_LOSS drops un-flushed tail, bumps epoch, loses acked writes, reconciles divergent replica with ZERO post-crash writes
    const volatileHarness = buildReplicationHarness({
      replicaCount: 1,
      replicationMode: "ASYNC",
      writeAckPolicy: "LEADER_ONLY",
      crashDurabilityMode: "VOLATILE_TAIL_LOSS",
      walFlushIntervalMs: 500,
      clientMaxRequests: 2,
      clientRateRps: 50,
      catchupIntervalMs: 30,
      maxVirtualTimeMs: 350,
      faults: [
        { id: "crash-p", atTimeMs: 120, type: "NODE_CRASH", targetId: "primary-1" },
        { id: "recover-p", atTimeMs: 180, type: "NODE_RECOVER", targetId: "primary-1" }
      ]
    });
    volatileHarness.engine.runToCompletion();

    expect(volatileHarness.primary.getEpoch()).toBe(2);
    expect(volatileHarness.primary.getHeadLsn()).toBe(0);
    expect(volatileHarness.monitor.getSummary().ackedWritesLost).toBe(2);
    expect(
      volatileHarness.traceStore.getAll().filter((e) => e.type === "ACKED_WRITE_LOST").length
    ).toBe(2);
    // Replica truncated divergent uncommitted suffix (2 -> 0) even with zero new epoch-2 writes
    expect(volatileHarness.replicas[0]!.getDivergentTailsTruncated()).toBeGreaterThanOrEqual(1);
    expect(volatileHarness.replicas[0]!.getReceivedLsn()).toBe(0);
    expect(volatileHarness.replicas[0]!.getAppliedLsn()).toBe(0);
    expect(volatileHarness.monitor.getSummary().divergentTailsReconciled).toBeGreaterThanOrEqual(1);

    // 1b. Post-recovery write in epoch=2 gets fresh (epoch=2, lsn=1) identity (never reuses (1,1)) and replicates cleanly
    const epochNonReuseHarness = buildReplicationHarness({
      replicaCount: 1,
      replicationMode: "ASYNC",
      writeAckPolicy: "LEADER_ONLY",
      crashDurabilityMode: "VOLATILE_TAIL_LOSS",
      walFlushIntervalMs: 500,
      clientMaxRequests: 2,
      clientRateRps: 50,
      catchupIntervalMs: 25,
      maxVirtualTimeMs: 420,
      faults: [
        { id: "crash-p", atTimeMs: 120, type: "NODE_CRASH", targetId: "primary-1" },
        { id: "recover-p", atTimeMs: 180, type: "NODE_RECOVER", targetId: "primary-1" }
      ]
    });
    epochNonReuseHarness.engine.registerComponent(
      new ScheduledEnvelopeInjector("post-crash-writer", epochNonReuseHarness.links, [
        {
          atMs: 250,
          envelope: {
            messageId: "post-crash-w1",
            kind: "DB_REQUEST",
            requestId: "req-post-e2",
            operation: "WRITE",
            sourceNodeId: "app-1",
            targetNodeId: "primary-1",
            replyToNodeId: "app-1",
            meta: { key: "k1", value: "epoch2-fresh" },
            causalParentEventId: null
          }
        }
      ])
    );
    epochNonReuseHarness.engine.runToCompletion();
    expect(epochNonReuseHarness.primary.getEpoch()).toBe(2);
    expect(epochNonReuseHarness.primary.getLogEntries()).toHaveLength(1);
    expect(epochNonReuseHarness.primary.getLogEntries()[0]!.epoch).toBe(2);
    expect(epochNonReuseHarness.primary.getLogEntries()[0]!.lsn).toBe(1);
    expect(epochNonReuseHarness.replicas[0]!.getAppliedLsn()).toBe(1);
    expect(epochNonReuseHarness.replicas[0]!.getKvEntry("k1")).toMatchObject({
      epoch: 2,
      lsn: 1,
      value: "epoch2-fresh"
    });

    // 2. Epoch non-reuse + stale pre-crash epoch packet rejection + DURABLE_WAL retention
    const durableHarness = buildReplicationHarness({
      replicaCount: 1,
      replicationMode: "SEMI_SYNC",
      writeAckPolicy: "SYNC_QUORUM",
      requiredSyncReplicas: 1,
      crashDurabilityMode: "DURABLE_WAL",
      clientMaxRequests: 2,
      clientRateRps: 50,
      catchupIntervalMs: 25,
      maxVirtualTimeMs: 400,
      faults: [
        { id: "crash-p", atTimeMs: 120, type: "NODE_CRASH", targetId: "primary-1" },
        { id: "recover-p", atTimeMs: 160, type: "NODE_RECOVER", targetId: "primary-1" }
      ]
    });

    // Inject stale epoch=1 REPL_APPEND_REQ (to replica) and stale epoch=1 REPL_APPEND_ACK (to primary) after t=200ms (epoch=2)
    durableHarness.engine.registerComponent(
      new ScheduledEnvelopeInjector("stale-injector", durableHarness.links, [
        {
          atMs: 220,
          envelope: {
            messageId: "stale-append-e1",
            kind: "REPL_APPEND_REQ",
            requestId: "stale-r1",
            operation: "WRITE",
            sourceNodeId: "primary-1",
            targetNodeId: "replica-1",
            replyToNodeId: "primary-1",
            meta: {
              epoch: 1,
              prevLsn: 2,
              prevEpoch: 1,
              expectedLsn: 3,
              entries: [{ epoch: 1, lsn: 3, key: "k1", value: "stale-val", writtenAtUs: asSimTimeUs(10) }]
            },
            causalParentEventId: null
          }
        },
        {
          atMs: 225,
          envelope: {
            messageId: "stale-ack-e1",
            kind: "REPL_APPEND_ACK",
            requestId: "stale-ack1",
            operation: "WRITE",
            sourceNodeId: "replica-1",
            targetNodeId: "primary-1",
            replyToNodeId: "replica-1",
            meta: {
              epoch: 1,
              replicaId: "replica-1",
              receivedEpoch: 1,
              receivedLsn: 99,
              appliedEpoch: 1,
              appliedLsn: 99,
              ackStage: "APPLIED"
            },
            causalParentEventId: null
          }
        }
      ])
    );

    durableHarness.engine.runToCompletion();

    expect(durableHarness.primary.getEpoch()).toBe(2);
    expect(durableHarness.primary.getHeadLsn()).toBe(2);
    expect(durableHarness.monitor.getSummary().ackedWritesLost).toBe(0);
    expect(durableHarness.replicas[0]!.getAppliedLsn()).toBe(2);
    expect(durableHarness.replicas[0]!.getStaleMessagesRejected()).toBeGreaterThanOrEqual(1);
    expect(durableHarness.monitor.getSummary().staleMessagesRejected).toBeGreaterThanOrEqual(2);

    // 3. Replica VOLATILE_RESET vs PERSISTENT_KV crash recovery
    const replicaVolatileHarness = buildReplicationHarness({
      replicaCount: 1,
      replicationMode: "ASYNC",
      writeAckPolicy: "LEADER_ONLY",
      replicaCrashPersistence: "VOLATILE_RESET",
      clientMaxRequests: 3,
      clientRateRps: 50,
      catchupIntervalMs: 25,
      maxVirtualTimeMs: 400,
      faults: [
        { id: "crash-r1", atTimeMs: 140, type: "NODE_CRASH", targetId: "replica-1" },
        { id: "recover-r1", atTimeMs: 200, type: "NODE_RECOVER", targetId: "replica-1" }
      ]
    });
    replicaVolatileHarness.engine.runToCompletion();
    expect(replicaVolatileHarness.replicas[0]!.getAppliedLsn()).toBe(3);
    expect(replicaVolatileHarness.replicas[0]!.getKvEntry("k1")).toEqual(
      replicaVolatileHarness.primary.getKvEntry("k1")
    );
  });
});
