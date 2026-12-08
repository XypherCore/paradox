import { describe, expect, it } from "vitest";
import {
  PARADOX_CORE_VERSION,
  ParadoxError,
  SimulationEngine,
  asSimTimeUs,
  deepCloneJson,
  msToUs,
  type RecordedCommand
} from "@paradox/core";
import { FaultSchedulerComponent, faultInputToExternalCommand, type ScheduledFault } from "@paradox/faults";
import { MetricsCollector } from "@paradox/metrics";
import { TraceStore, computeTraceDigest } from "@paradox/trace";
import {
  ApplicationServerComponent,
  BidirectionalNetworkLinkComponent,
  ClientWorkloadComponent,
  LinkDirectory,
  LoadBalancerComponent,
  type AppReadRoutingPolicy,
  type ReplicationConsistencyMode
} from "@paradox/components";
import {
  ReplicatedPrimaryComponent,
  ReplicatedReplicaComponent,
  ReplicationConsistencyMonitor,
  type ConsistencyViolationBehavior,
  type ReplicationMode,
  type StandbyAckStage,
  type WriteAckPolicy
} from "../src/index.js";

interface TopologyConfig {
  readonly seed?: string;
  readonly arrivalPattern?: "finite_batch" | "poisson";
  readonly replicationMode?: ReplicationMode;
  readonly writeAckPolicy?: WriteAckPolicy;
  readonly standbyAckStage?: StandbyAckStage;
  readonly writeAckTimeoutMs?: number;
  readonly clientConsistency?: ReplicationConsistencyMode;
  readonly violationBehavior?: ConsistencyViolationBehavior;
  readonly replicaApplyLatenciesMs?: readonly [number, number];
  readonly replForwardLatenciesMs?: readonly [number, number];
  readonly replJitterMs?: number;
  readonly replPacketLossRate?: number;
  readonly replPreserveFifo?: boolean;
  readonly waitForLsnTimeoutMs?: number;
  readonly clientMaxRequests?: number;
  readonly clientRateRps?: number;
  readonly clientReadRatio?: number;
  readonly clientTimeoutMs?: number;
  readonly sessionCount?: number;
  readonly keySpaceSize?: number;
  readonly useLoadBalancerAndMultiApp?: boolean;
  readonly readRoutingPolicy?: AppReadRoutingPolicy;
  readonly faults?: readonly ScheduledFault[];
  readonly recordedCommands?: readonly RecordedCommand[];
  readonly maxVirtualTimeMs?: number;
  readonly walFlushIntervalMs?: number;
}

function createConsistencyTopology(cfg: TopologyConfig = {}) {
  const traceStore = new TraceStore();
  const metrics = new MetricsCollector({ windowUs: asSimTimeUs(10_000) });
  const monitor = new ReplicationConsistencyMonitor();
  const links = new LinkDirectory();

  const replicaIds = ["replica-1", "replica-2"] as const;
  const appIds = cfg.useLoadBalancerAndMultiApp ? ["app-1", "app-2"] : ["app-1"];

  if (cfg.useLoadBalancerAndMultiApp) {
    links.register("link-client-lb", "client-1", "lb-1");
    for (const aId of appIds) {
      links.register(`link-lb-${aId}`, "lb-1", aId);
    }
  } else {
    links.register("link-client-app-1", "client-1", "app-1");
  }

  for (const aId of appIds) {
    links.register(`link-${aId}-primary`, aId, "primary-1");
    for (const rId of replicaIds) {
      links.register(`link-${aId}-${rId}`, aId, rId);
    }
  }
  for (const rId of replicaIds) {
    links.register(`link-primary-${rId}`, "primary-1", rId);
  }

  const client = new ClientWorkloadComponent({
    id: "client-1",
    targetId: cfg.useLoadBalancerAndMultiApp ? "lb-1" : "app-1",
    arrivalPattern: cfg.arrivalPattern ?? "finite_batch",
    rateRps: cfg.clientRateRps ?? 200,
    maxRequests: cfg.clientMaxRequests ?? 16,
    requestTimeoutMs: cfg.clientTimeoutMs ?? 500,
    readRatio: cfg.clientReadRatio ?? 0.65,
    keySpaceSize: cfg.keySpaceSize ?? 1,
    sessionCount: cfg.sessionCount ?? 1,
    operationConsistency: cfg.clientConsistency ?? "EVENTUAL",
    links,
    metricsSink: metrics,
    replicationSink: monitor
  });

  const lb = cfg.useLoadBalancerAndMultiApp
    ? new LoadBalancerComponent({
        id: "lb-1",
        targets: appIds,
        routingPolicy: "round_robin",
        healthCheck: {
          enabled: false,
          intervalMs: 100,
          timeoutMs: 50,
          unhealthyThreshold: 3,
          healthyThreshold: 2
        },
        noHealthyBackendPolicy: "FAIL_FAST_503",
        links,
        metricsSink: metrics
      })
    : undefined;

  const apps = appIds.map(
    (aId) =>
      new ApplicationServerComponent({
        id: aId,
        serviceTimeMs: 1,
        maxConcurrency: 32,
        maxQueueDepth: 64,
        downstreamTargetId: "primary-1",
        downstreamTimeoutMs: (cfg.clientTimeoutMs ?? 500) + 100,
        downstreamWriteTargetId: "primary-1",
        downstreamReadTargets: replicaIds,
        readRoutingPolicy: cfg.readRoutingPolicy ?? "REPLICAS_ROUND_ROBIN",
        links,
        metricsSink: metrics
      })
  );

  const primary = new ReplicatedPrimaryComponent({
    id: "primary-1",
    replicaIds,
    replicationMode: cfg.replicationMode ?? "ASYNC",
    writeAckPolicy: cfg.writeAckPolicy ?? "LEADER_ONLY",
    standbyAckStage: cfg.standbyAckStage ?? "APPLIED",
    ...(cfg.writeAckTimeoutMs !== undefined ? { writeAckTimeoutMs: cfg.writeAckTimeoutMs } : {}),
    writeTimeoutBehavior: "RETURN_TIMEOUT_KEEP_LOCAL",
    crashDurabilityMode: "DURABLE_WAL",
    recoveryPolicy: "FIXED_LEADER_LOG_RECONCILE",
    readLatencyMs: 2,
    writeLatencyMs: 2,
    maxConnections: 32,
    maxQueueDepth: 64,
    replicationBatchSize: 4,
    catchupIntervalMs: 30,
    ...(cfg.walFlushIntervalMs !== undefined ? { walFlushIntervalMs: cfg.walFlushIntervalMs } : {}),
    links,
    metricsSink: metrics,
    monitor
  });

  const applyLatencies = cfg.replicaApplyLatenciesMs ?? [2, 50];
  const replicas = replicaIds.map(
    (rId, i) =>
      new ReplicatedReplicaComponent({
        id: rId,
        primaryId: "primary-1",
        applyLatencyMs: applyLatencies[i]!,
        readLatencyMs: 2,
        maxConnections: 32,
        maxQueueDepth: 64,
        crashPersistence: "PERSISTENT_KV",
        defaultReadConsistency: cfg.clientConsistency ?? "EVENTUAL",
        consistencyViolationBehavior: cfg.violationBehavior ?? "SERVE_ANYWAY",
        waitForLsnTimeoutMs: cfg.waitForLsnTimeoutMs ?? 250,
        links,
        metricsSink: metrics,
        monitor
      })
  );

  const dir = (baseLatencyMs: number, jitterMs = 0, loss = 0, fifo = true) => ({
    baseLatencyMs,
    jitterMs,
    packetLossRate: loss,
    connectivity: "CONNECTED" as const,
    preserveFifoOrder: fifo
  });

  const netLinks: BidirectionalNetworkLinkComponent[] = [];
  if (cfg.useLoadBalancerAndMultiApp) {
    netLinks.push(
      new BidirectionalNetworkLinkComponent({
        id: "link-client-lb",
        sourceId: "client-1",
        targetId: "lb-1",
        forward: dir(1),
        reverse: dir(1)
      })
    );
    for (const aId of appIds) {
      netLinks.push(
        new BidirectionalNetworkLinkComponent({
          id: `link-lb-${aId}`,
          sourceId: "lb-1",
          targetId: aId,
          forward: dir(1),
          reverse: dir(1)
        })
      );
    }
  } else {
    netLinks.push(
      new BidirectionalNetworkLinkComponent({
        id: "link-client-app-1",
        sourceId: "client-1",
        targetId: "app-1",
        forward: dir(1),
        reverse: dir(1)
      })
    );
  }

  for (const aId of appIds) {
    netLinks.push(
      new BidirectionalNetworkLinkComponent({
        id: `link-${aId}-primary`,
        sourceId: aId,
        targetId: "primary-1",
        forward: dir(2),
        reverse: dir(2)
      })
    );
    for (const rId of replicaIds) {
      netLinks.push(
        new BidirectionalNetworkLinkComponent({
          id: `link-${aId}-${rId}`,
          sourceId: aId,
          targetId: rId,
          forward: dir(2),
          reverse: dir(2)
        })
      );
    }
  }

  const replLats = cfg.replForwardLatenciesMs ?? [2, 95];
  replicaIds.forEach((rId, idx) => {
    netLinks.push(
      new BidirectionalNetworkLinkComponent({
        id: `link-primary-${rId}`,
        sourceId: "primary-1",
        targetId: rId,
        forward: dir(
          replLats[idx]!,
          cfg.replJitterMs ?? 0,
          cfg.replPacketLossRate ?? 0,
          cfg.replPreserveFifo ?? true
        ),
        reverse: dir(replLats[idx]!)
      })
    );
  });

  const engine = new SimulationEngine({
    engineVersion: PARADOX_CORE_VERSION,
    experimentSchemaVersion: "1.1.0",
    masterSeed: cfg.seed ?? "consistency-seed",
    termination: {
      maxVirtualTimeUs: msToUs(cfg.maxVirtualTimeMs ?? 800)
    },
    ...(cfg.recordedCommands !== undefined ? { recordedCommands: cfg.recordedCommands } : {}),
    traceRecorder: traceStore,
    metricsHook: metrics
  });

  engine.registerComponent(monitor);
  engine.registerComponent(client);
  if (lb) engine.registerComponent(lb);
  for (const a of apps) engine.registerComponent(a);
  engine.registerComponent(primary);
  for (const r of replicas) engine.registerComponent(r);
  for (const l of netLinks) engine.registerComponent(l);
  if (cfg.faults && cfg.faults.length > 0) {
    engine.registerComponent(new FaultSchedulerComponent(cfg.faults));
  }

  return { engine, traceStore, monitor, client, apps, primary, replicas };
}

describe("@paradox/protocols consistency models, counterexamples & deterministic replay", () => {
  it("separates expected stale reads and weak-mode session anomalies from hard enforced guarantee violations", () => {
    // 1. EVENTUAL under asymmetric lag observes expected stale reads & weak anomalies, ZERO hard violations
    const eventual = createConsistencyTopology({
      seed: "asym-lag-1",
      clientConsistency: "EVENTUAL",
      violationBehavior: "SERVE_ANYWAY",
      clientMaxRequests: 18,
      clientRateRps: 180,
      clientReadRatio: 0.65
    });
    eventual.engine.runToCompletion();

    const evSum = eventual.monitor.getSummary();
    expect(evSum.writesCommitted).toBeGreaterThanOrEqual(2);
    expect(evSum.readsCompleted).toBeGreaterThanOrEqual(4);
    expect(evSum.expectedStaleReads).toBeGreaterThan(0);
    expect(evSum.observedSessionAnomalies.readYourWrites + evSum.observedSessionAnomalies.monotonicReads).toBeGreaterThan(0);
    expect(evSum.enforcedViolations).toEqual({
      readYourWrites: 0,
      monotonicReads: 0,
      primaryLocalRead: 0,
      consistentPrefix: 0
    });

    // 2. READ_YOUR_WRITES + SERVE_ANYWAY exposes enforced RYW violations cleanly
    const rywServe = createConsistencyTopology({
      seed: "asym-lag-1",
      clientConsistency: "READ_YOUR_WRITES",
      violationBehavior: "SERVE_ANYWAY",
      clientMaxRequests: 18,
      clientRateRps: 180,
      clientReadRatio: 0.65
    });
    rywServe.engine.runToCompletion();
    expect(rywServe.monitor.getSummary().enforcedViolations.readYourWrites).toBeGreaterThan(0);

    // 3. MONOTONIC_READS + SERVE_ANYWAY exposes enforced Monotonic Read violations cleanly
    const mrServe = createConsistencyTopology({
      seed: "asym-lag-mr",
      clientConsistency: "MONOTONIC_READS",
      violationBehavior: "SERVE_ANYWAY",
      clientMaxRequests: 24,
      clientRateRps: 180,
      clientReadRatio: 0.7
    });
    mrServe.engine.runToCompletion();
    expect(mrServe.monitor.getSummary().enforcedViolations.monotonicReads).toBeGreaterThan(0);

    // 4. FAIL_UNMET_503 rejects lagging reads cleanly with 0 enforced violations
    const fail503 = createConsistencyTopology({
      seed: "asym-lag-1",
      clientConsistency: "READ_YOUR_WRITES",
      violationBehavior: "FAIL_UNMET_503",
      clientMaxRequests: 18,
      clientRateRps: 180,
      clientReadRatio: 0.65
    });
    fail503.engine.runToCompletion();
    expect(fail503.monitor.getSummary().enforcedViolations.readYourWrites).toBe(0);
    expect(fail503.traceStore.getAll().some((e) => e.failureReason === "CONSISTENCY_UNMET_503")).toBe(true);

    // 5. WAIT_FOR_LSN pauses reads until lagging replica applies required LSN -> 0 violations & completions succeed
    const waitOk = createConsistencyTopology({
      seed: "asym-lag-1",
      clientConsistency: "READ_YOUR_WRITES",
      violationBehavior: "WAIT_FOR_LSN",
      waitForLsnTimeoutMs: 400,
      clientTimeoutMs: 600,
      clientMaxRequests: 18,
      clientRateRps: 180,
      clientReadRatio: 0.65,
      maxVirtualTimeMs: 1200
    });
    waitOk.engine.runToCompletion();
    expect(waitOk.monitor.getSummary().enforcedViolations.readYourWrites).toBe(0);
    expect(waitOk.traceStore.getAll().some((e) => e.type === "REPL_CONSISTENCY_WAIT_STARTED")).toBe(true);
    expect(waitOk.traceStore.getAll().some((e) => e.type === "REPL_CONSISTENCY_WAITER_RESOLVED")).toBe(true);

    // 6. WAIT_FOR_LSN under partition times out with CONSISTENCY_WAIT_TIMEOUT_503
    const waitTimeout = createConsistencyTopology({
      seed: "wait-timeout-seed",
      clientConsistency: "READ_YOUR_WRITES",
      violationBehavior: "WAIT_FOR_LSN",
      waitForLsnTimeoutMs: 50,
      clientTimeoutMs: 400,
      replForwardLatenciesMs: [200, 200],
      replicaApplyLatenciesMs: [5, 5],
      clientMaxRequests: 6,
      clientRateRps: 120,
      clientReadRatio: 0.5,
      faults: [
        { id: "cut-r1", atTimeMs: 0, type: "LINK_DISCONNECT", targetId: "link-primary-replica-1", direction: "FORWARD" },
        { id: "cut-r2", atTimeMs: 0, type: "LINK_DISCONNECT", targetId: "link-primary-replica-2", direction: "FORWARD" }
      ]
    });
    waitTimeout.engine.runToCompletion();
    expect(
      waitTimeout.traceStore.getAll().some((e) => e.failureReason === "CONSISTENCY_WAIT_TIMEOUT_503")
    ).toBe(true);

    // 7. PRIMARY_LOCAL_READ with FORWARD_TO_PRIMARY proxies replica reads cleanly with 0 enforced violations
    const fwdPrimary = createConsistencyTopology({
      seed: "asym-lag-1",
      clientConsistency: "PRIMARY_LOCAL_READ",
      violationBehavior: "FORWARD_TO_PRIMARY",
      clientMaxRequests: 14,
      clientRateRps: 150,
      clientReadRatio: 0.65
    });
    fwdPrimary.engine.runToCompletion();
    expect(fwdPrimary.monitor.getSummary().enforcedViolations.primaryLocalRead).toBe(0);
    expect(
      fwdPrimary.traceStore.getAll().some((e) => e.type === "REPL_READ_FORWARDED_TO_PRIMARY")
    ).toBe(true);

    // 8. PRIMARY_LOCAL_READ with SERVE_ANYWAY on replicas detects enforced violation
    const plrServeAnyway = createConsistencyTopology({
      seed: "asym-lag-1",
      clientConsistency: "PRIMARY_LOCAL_READ",
      violationBehavior: "SERVE_ANYWAY",
      clientMaxRequests: 14,
      clientRateRps: 150,
      clientReadRatio: 0.65
    });
    plrServeAnyway.engine.runToCompletion();
    expect(plrServeAnyway.monitor.getSummary().enforcedViolations.primaryLocalRead).toBeGreaterThan(0);
  });

  it("demonstrates negative counterexamples proving SYNC_ALL replication does NOT guarantee linearizability", () => {
    // Counterexample A: SYNC_ALL + standbyAckStage=LOG_RECEIVED + slow replica KV apply allows stale replica reads right after sync write ACK
    const syncRecv = createConsistencyTopology({
      seed: "non-lin-log-received",
      replicationMode: "SYNC_ALL",
      writeAckPolicy: "SYNC_ALL",
      standbyAckStage: "LOG_RECEIVED",
      replForwardLatenciesMs: [2, 2],
      replicaApplyLatenciesMs: [90, 90],
      clientConsistency: "EVENTUAL",
      violationBehavior: "SERVE_ANYWAY",
      clientMaxRequests: 14,
      clientRateRps: 150,
      clientReadRatio: 0.6,
      maxVirtualTimeMs: 700
    });
    syncRecv.engine.runToCompletion();

    expect(syncRecv.monitor.getSummary().writesAcknowledged).toBeGreaterThanOrEqual(2);
    expect(syncRecv.monitor.getSummary().expectedStaleReads).toBeGreaterThan(0);

    // Counterexample B: SYNC_ALL + RETURN_TIMEOUT_KEEP_LOCAL exposes locally committed value on PRIMARY_LOCAL_READ despite write ack timeout
    const syncTimeout = createConsistencyTopology({
      seed: "non-lin-timeout-keep",
      replicationMode: "SYNC_ALL",
      writeAckPolicy: "SYNC_ALL",
      writeAckTimeoutMs: 35,
      clientTimeoutMs: 400,
      replForwardLatenciesMs: [2, 2],
      replicaApplyLatenciesMs: [2, 2],
      clientConsistency: "PRIMARY_LOCAL_READ",
      violationBehavior: "FORWARD_TO_PRIMARY",
      clientMaxRequests: 10,
      clientRateRps: 100,
      clientReadRatio: 0.5,
      maxVirtualTimeMs: 500,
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
          atTimeMs: 250,
          type: "LINK_RECONNECT",
          targetId: "link-primary-replica-2",
          direction: "FORWARD"
        }
      ]
    });
    syncTimeout.engine.runToCompletion();

    expect(syncTimeout.monitor.getSummary().uncertainTimeoutsTotal).toBeGreaterThanOrEqual(1);
    expect(syncTimeout.primary.getHeadLsn()).toBeGreaterThanOrEqual(1);
    expect(syncTimeout.monitor.getSummary().enforcedViolations.primaryLocalRead).toBe(0);
  });

  it("handles concurrent overlapping same-session requests across LB + multi-app sticky/RR routing without false positives", () => {
    const concurrent = createConsistencyTopology({
      seed: "concurrent-lb-sticky",
      arrivalPattern: "poisson",
      replicationMode: "ASYNC",
      writeAckPolicy: "LEADER_ONLY",
      useLoadBalancerAndMultiApp: true,
      readRoutingPolicy: "SESSION_STICKY_REPLICA",
      clientConsistency: "MONOTONIC_READS",
      violationBehavior: "WAIT_FOR_LSN",
      waitForLsnTimeoutMs: 350,
      clientTimeoutMs: 700,
      replForwardLatenciesMs: [4, 40],
      replicaApplyLatenciesMs: [3, 25],
      clientMaxRequests: 24,
      clientRateRps: 300,
      clientReadRatio: 0.7,
      sessionCount: 3,
      keySpaceSize: 3,
      maxVirtualTimeMs: 1200
    });
    concurrent.engine.runToCompletion();

    const summary = concurrent.monitor.getSummary();
    expect(summary.writesCommitted).toBeGreaterThanOrEqual(1);
    expect(summary.readsCompleted).toBeGreaterThanOrEqual(5);
    expect(summary.enforcedViolations.monotonicReads).toBe(0);
    expect(summary.enforcedViolations.consistentPrefix).toBe(0);
  });

  it("guarantees bit-for-bit deterministic replay, 3x snapshot/restore parity, tampered snapshot rejection, and non-retroactive mutations", () => {
    const baseCfg: TopologyConfig = {
      seed: "determinism-parity-seed",
      arrivalPattern: "poisson",
      replicationMode: "SEMI_SYNC",
      writeAckPolicy: "SYNC_QUORUM",
      writeAckTimeoutMs: 60,
      useLoadBalancerAndMultiApp: true,
      readRoutingPolicy: "REPLICAS_ROUND_ROBIN",
      clientConsistency: "READ_YOUR_WRITES",
      violationBehavior: "WAIT_FOR_LSN",
      waitForLsnTimeoutMs: 220,
      clientTimeoutMs: 600,
      replForwardLatenciesMs: [5, 18],
      replJitterMs: 10,
      replPacketLossRate: 0.15,
      replPreserveFifo: false,
      replicaApplyLatenciesMs: [5, 22],
      clientMaxRequests: 20,
      clientRateRps: 220,
      clientReadRatio: 0.55,
      sessionCount: 2,
      keySpaceSize: 3,
      maxVirtualTimeMs: 1000
    };

    // 1. Uninterrupted baseline run with live command injection
    const runA = createConsistencyTopology(baseCfg);
    runA.engine.initialize();
    let injectedCut = false;
    let injectedRecover = false;
    while (true) {
      const t = runA.engine.getVirtualTimeUs();
      if (!injectedCut && t >= msToUs(120) && runA.engine.isAtTimestampBoundary()) {
        injectedCut = true;
        runA.engine.enqueueLiveCommand(
          faultInputToExternalCommand({
            type: "LINK_DISCONNECT",
            targetId: "link-primary-replica-2",
            direction: "FORWARD"
          })
        );
      }
      if (!injectedRecover && t >= msToUs(240) && runA.engine.isAtTimestampBoundary()) {
        injectedRecover = true;
        runA.engine.enqueueLiveCommand(
          faultInputToExternalCommand({
            type: "NODE_CRASH",
            targetId: "primary-1"
          })
        );
        runA.engine.enqueueLiveCommand(
          faultInputToExternalCommand({
            type: "NODE_RECOVER",
            targetId: "primary-1"
          })
        );
      }
      const step = runA.engine.step();
      if (!step.executed) break;
    }

    const recorded = runA.engine.getRecordedCommands();
    expect(recorded.length).toBe(3);

    // 2. Clean full replay from recordedCommands + seed
    const runB = createConsistencyTopology({ ...baseCfg, recordedCommands: recorded });
    const outcomeB = runB.engine.runToCompletion();
    expect(outcomeB.error).toBeUndefined();
    expect(runB.engine.snapshot()).toEqual(runA.engine.snapshot());
    expect(runB.engine.getCanonicalStateHash()).toBe(runA.engine.getCanonicalStateHash());
    expect(computeTraceDigest(runB.traceStore)).toBe(computeTraceDigest(runA.traceStore));
    expect(runB.monitor.getSummary()).toEqual(runA.monitor.getSummary());

    // 3. 3x mid-run snapshot() & restore() into fresh engines preserving exact timers/buffers/sessions/monitor
    let active = createConsistencyTopology({ ...baseCfg, recordedCommands: recorded });
    active.engine.initialize();

    const checkpointsMs = [75, 165, 310];
    for (const cpMs of checkpointsMs) {
      while (active.engine.getVirtualTimeUs() < msToUs(cpMs)) {
        if (!active.engine.step().executed) break;
      }
      const engineSnap = active.engine.snapshot();
      const traceSnap = active.traceStore.snapshot();

      const resumed = createConsistencyTopology({ ...baseCfg, recordedCommands: recorded });
      resumed.engine.restore(engineSnap);
      resumed.traceStore.restore(traceSnap);
      active = resumed;
    }

    while (active.engine.step().executed) {
      // Drain remaining work to completion
    }

    expect(active.engine.getCanonicalStateHash()).toBe(runA.engine.getCanonicalStateHash());
    expect(computeTraceDigest(active.traceStore)).toBe(computeTraceDigest(runA.traceStore));
    expect(active.monitor.getSummary()).toEqual(runA.monitor.getSummary());
    expect(active.primary.getEpoch()).toBe(runA.primary.getEpoch());
    expect(active.primary.getLogEntries()).toEqual(runA.primary.getLogEntries());

    // 4. Reject tampered snapshots deterministically
    const snapCopy = active.engine.snapshot();
    const corruptPrimary = createConsistencyTopology(baseCfg);
    const badPrimarySnap = deepCloneJson(snapCopy);
    (badPrimarySnap.componentsState["primary-1"] as { epoch: number }).epoch = 0;
    expect(() => corruptPrimary.engine.restore(badPrimarySnap)).toThrow(ParadoxError);

    const corruptReplica = createConsistencyTopology(baseCfg);
    const badReplicaSnap = deepCloneJson(snapCopy);
    (badReplicaSnap.componentsState["replica-1"] as { appliedLsn: number; receivedLsn: number }).receivedLsn = 1;
    (badReplicaSnap.componentsState["replica-1"] as { appliedLsn: number; receivedLsn: number }).appliedLsn = 99;
    expect(() => corruptReplica.engine.restore(badReplicaSnap)).toThrow(ParadoxError);

    // 5. Runtime policy reconfiguration never retroactively mutates historical durability flags or acks
    const mutHarness = createConsistencyTopology({
      replicationMode: "ASYNC",
      writeAckPolicy: "LEADER_ONLY",
      walFlushIntervalMs: 500,
      clientMaxRequests: 3,
      clientRateRps: 80,
      clientReadRatio: 0,
      maxVirtualTimeMs: 400
    });
    mutHarness.engine.initialize();
    while (mutHarness.engine.getVirtualTimeUs() < msToUs(60)) {
      if (!mutHarness.engine.step().executed) break;
    }
    const beforeLog = mutHarness.primary.getLogEntries();
    expect(beforeLog.length).toBeGreaterThanOrEqual(1);
    const beforeDurability = beforeLog.map((e) => e.primaryDurableAtWrite);

    mutHarness.engine.runBranchMutation((ctx) => {
      mutHarness.primary.reconfigureReplicationPolicy(
        {
          replicationMode: "SYNC_ALL",
          writeAckPolicy: "SYNC_ALL",
          standbyAckStage: "APPLIED"
        },
        ctx
      );
      mutHarness.replicas[0]!.reconfigureReadConsistency(
        { defaultReadConsistency: "MONOTONIC_READS", consistencyViolationBehavior: "WAIT_FOR_LSN" },
        ctx
      );
      mutHarness.apps[0]!.reconfigureReadSplit({ readRoutingPolicy: "PRIMARY_AND_REPLICAS_RR" });
    });

    const afterMutationPrefix = mutHarness.primary.getLogEntries().slice(0, beforeLog.length);
    expect(afterMutationPrefix.map((e) => e.primaryDurableAtWrite)).toEqual(beforeDurability);
  });
});
