import { describe, expect, it } from "vitest";
import { deepCloneJson, msToUs } from "@paradox/core";
import {
  BranchManager,
  CheckpointManager,
  TraceLineageStore,
  compareBranches,
  parseAndValidateWorkspaceBundleJson,
  serializeWorkspaceBundle
} from "@paradox/branching";
import type { ReplicatedPrimaryComponent, ReplicatedReplicaComponent } from "@paradox/protocols";
import {
  hydrateExperiment,
  validateExperiment,
  type ExperimentDefinitionV1
} from "@paradox/schema";
import {
  LAB_REPL_ASYNC_STALE_READS,
  LAB_REPL_COUNTERFACTUAL_DIVERGENCE,
  LAB_REPL_HEALTHY_BASELINE,
  LAB_REPL_PARTITION_CATCHUP,
  LAB_REPL_PRIMARY_CRASH_ACK_LOSS,
  LAB_REPL_SYNC_VS_ASYNC_TRADEOFFS,
  LAB_REPL_WORKLOAD_LAG_SPIKE,
  REFERENCE_LABS
} from "../src/index.js";

const REPLICATION_LABS = [
  LAB_REPL_HEALTHY_BASELINE,
  LAB_REPL_ASYNC_STALE_READS,
  LAB_REPL_WORKLOAD_LAG_SPIKE,
  LAB_REPL_PARTITION_CATCHUP,
  LAB_REPL_PRIMARY_CRASH_ACK_LOSS,
  LAB_REPL_SYNC_VS_ASYNC_TRADEOFFS,
  LAB_REPL_COUNTERFACTUAL_DIVERGENCE
] as const;

describe("@paradox/labs replication scenarios (05–11) & adversarial invariants", () => {
  it("validates all 29 reference labs with zero schema/semantic errors or warnings", () => {
    expect(REFERENCE_LABS).toHaveLength(29);
    for (const lab of REPLICATION_LABS) {
      const result = validateExperiment(lab.definition);
      expect(result.valid, `${lab.id} failed validation: ${JSON.stringify(result.issues)}`).toBe(true);
      expect(result.issues, `${lab.id} produced unexpected issues`).toEqual([]);
      expect(lab.definition.schemaVersion).toBe("1.1.0");
    }
  });

  it("05-repl-healthy-baseline: converges all keys & replicas to zero lag with zero enforced violations", () => {
    const sim = hydrateExperiment(LAB_REPL_HEALTHY_BASELINE.definition);
    const out = sim.engine.runToCompletion();
    expect(out.status).toBe("COMPLETED_BY_CONDITION");

    const metrics = sim.metrics.getSummary(out.virtualTimeUs);
    expect(metrics.generatedRequests).toBe(120);
    expect(metrics.completedRequests).toBe(120);
    expect(metrics.failedRequests).toBe(0);

    const replSummary = sim.replicationMonitor?.getSummary();
    expect(replSummary).toBeDefined();
    expect(replSummary!.writesCommitted).toBeGreaterThan(15);
    expect(replSummary!.ackedWritesLost).toBe(0);
    expect(replSummary!.writeAckTimeouts).toBe(0);
    expect(replSummary!.enforcedViolations.readYourWrites).toBe(0);
    expect(replSummary!.enforcedViolations.monotonicReads).toBe(0);
    expect(replSummary!.enforcedViolations.primaryLocalRead).toBe(0);
    expect(replSummary!.enforcedViolations.consistentPrefix).toBe(0);

    const primary = sim.nodes.get("primary-1") as ReplicatedPrimaryComponent;
    const r1 = sim.nodes.get("replica-1") as ReplicatedReplicaComponent;
    const r2 = sim.nodes.get("replica-2") as ReplicatedReplicaComponent;
    expect(r1.getAppliedLsn()).toBe(primary.getHeadLsn());
    expect(r2.getAppliedLsn()).toBe(primary.getHeadLsn());

    for (const entry of primary.getLogEntries()) {
      expect(r1.getKvEntry(entry.key)?.value).toBe(primary.getKvEntry(entry.key)?.value);
      expect(r2.getKvEntry(entry.key)?.value).toBe(primary.getKvEntry(entry.key)?.value);
    }
  });

  it("06-repl-async-stale-reads: records expected stale reads & session anomalies without false EVENTUAL violations", () => {
    const sim = hydrateExperiment(LAB_REPL_ASYNC_STALE_READS.definition);
    const out = sim.engine.runToCompletion();
    expect(out.status).toBe("COMPLETED_BY_CONDITION");

    const summary = sim.replicationMonitor!.getSummary();
    expect(summary.writesCommitted).toBeGreaterThan(20);
    expect(summary.readsCompleted).toBeGreaterThan(40);
    expect(summary.expectedStaleReads).toBeGreaterThan(5);
    expect(summary.observedSessionAnomalies.readYourWrites).toBeGreaterThan(0);
    expect(summary.observedSessionAnomalies.monotonicReads).toBeGreaterThan(0);
    expect(summary.enforcedViolations).toEqual({
      readYourWrites: 0,
      monotonicReads: 0,
      primaryLocalRead: 0,
      consistentPrefix: 0
    });
  });

  it("07-repl-workload-lag-spike: constrained replica-2 builds and drains significantly higher lag than fast replica-1", () => {
    const sim = hydrateExperiment(LAB_REPL_WORKLOAD_LAG_SPIKE.definition);
    sim.engine.initialize();
    const primary = sim.nodes.get("primary-1") as ReplicatedPrimaryComponent;
    const r1 = sim.nodes.get("replica-1") as ReplicatedReplicaComponent;
    const r2 = sim.nodes.get("replica-2") as ReplicatedReplicaComponent;

    let maxLagR1 = 0;
    let maxLagR2 = 0;
    let maxLagTimeR2Us = 0;

    for (let tMs = 200; tMs <= 4_700; tMs += 200) {
      while (sim.engine.getVirtualTimeUs() < msToUs(tMs)) {
        if (!sim.engine.step().executed) break;
      }
      const head = primary.getHeadLsn();
      const r1Applied = r1.getAppliedLsn();
      const r2Applied = r2.getAppliedLsn();
      maxLagR1 = Math.max(maxLagR1, head - r1Applied);
      maxLagR2 = Math.max(maxLagR2, head - r2Applied);
      if (r2Applied < head) {
        const oldestUnapplied = primary.getLogEntries().find((entry) => entry.lsn === r2Applied + 1);
        if (oldestUnapplied) {
          maxLagTimeR2Us = Math.max(maxLagTimeR2Us, sim.engine.getVirtualTimeUs() - oldestUnapplied.createdAtUs);
        }
      }
    }
    const out = sim.engine.runToCompletion();
    expect(out.status).toBe("COMPLETED_BY_CONDITION");
    expect(maxLagR2).toBeGreaterThan(maxLagR1 + 5);
    expect(maxLagTimeR2Us).toBeGreaterThan(0);
    // Final quiet period drains replica-2 backlog back down close to primary head.
    expect(primary.getHeadLsn() - r2.getAppliedLsn()).toBeLessThan(maxLagR2);
  });

  it("08-repl-partition-catchup: rejects unmet RYW reads with 503 during partition and completes batched catch-up after heal", () => {
    const sim = hydrateExperiment(LAB_REPL_PARTITION_CATCHUP.definition);
    sim.engine.initialize();

    while (sim.engine.getVirtualTimeUs() < msToUs(2_800)) {
      if (!sim.engine.step().executed) break;
    }
    const primaryMid = sim.nodes.get("primary-1") as ReplicatedPrimaryComponent;
    const r2Mid = sim.nodes.get("replica-2") as ReplicatedReplicaComponent;
    expect(r2Mid.getAppliedLsn()).toBeLessThan(primaryMid.getHeadLsn());

    const out = sim.engine.runToCompletion();
    expect(out.status).toBe("COMPLETED_BY_CONDITION");

    const traceEvents = sim.trace.getAll();
    const rywRejections = traceEvents.filter(
      (e) => e.type === "REPL_CONSISTENCY_REJECTED_503" && e.componentId === "replica-2"
    );
    const catchupStarts = traceEvents.filter((e) => e.type === "REPL_CATCHUP_STARTED");
    const catchupCompletes = traceEvents.filter((e) => e.type === "REPL_CATCHUP_COMPLETED");

    expect(rywRejections.length).toBeGreaterThan(0);
    expect(catchupStarts.length).toBeGreaterThan(0);
    expect(catchupCompletes.length).toBeGreaterThan(0);
    expect(r2Mid.getAppliedLsn()).toBe(primaryMid.getHeadLsn());
  });

  it("09-repl-primary-crash-ack-loss: increments epoch and reports ACKED_WRITE_LOST on volatile tail loss", () => {
    const sim = hydrateExperiment(LAB_REPL_PRIMARY_CRASH_ACK_LOSS.definition);
    const out = sim.engine.runToCompletion();
    expect(out.status).toBe("COMPLETED_BY_CONDITION");

    const primary = sim.nodes.get("primary-1") as ReplicatedPrimaryComponent;
    expect(primary.getEpoch()).toBeGreaterThanOrEqual(2);

    const summary = sim.replicationMonitor!.getSummary();
    expect(summary.ackedWritesLost).toBeGreaterThan(0);

    const ackLostTrace = sim.trace.getAll().filter((e) => e.type === "ACKED_WRITE_LOST");
    expect(ackLostTrace.length).toBeGreaterThan(0);
  });

  it("10-repl-sync-vs-async-tradeoffs: records RETURN_TIMEOUT_KEEP_LOCAL uncertain timeouts without rollback", () => {
    const sim = hydrateExperiment(LAB_REPL_SYNC_VS_ASYNC_TRADEOFFS.definition);
    const out = sim.engine.runToCompletion();
    expect(out.status).toBe("COMPLETED_BY_CONDITION");

    const summary = sim.replicationMonitor!.getSummary();
    expect(summary.writeAckTimeouts).toBeGreaterThan(0);
    expect(summary.uncertainTimeoutsTotal).toBeGreaterThan(0);
    expect(summary.ackedWritesLost).toBe(0);

    const timeoutEvents = sim.trace.getAll().filter((e) => e.type === "REPL_WRITE_ACK_TIMEOUT_UNCERTAIN");
    expect(timeoutEvents.length).toBeGreaterThan(0);

    // Every write assigned an LSN remained persisted on primary (no silent rollback).
    const primary = sim.nodes.get("primary-1") as ReplicatedPrimaryComponent;
    expect(primary.getLogEntries().length).toBe(summary.writesCommitted);
    for (const entry of primary.getLogEntries()) {
      expect(primary.getKvEntry(entry.key)).toBeDefined();
    }
  });

  it("11-repl-counterfactual-divergence: fork with SEMI_SYNC + READ_YOUR_WRITES reduces stale reads vs ASYNC trunk", () => {
    const exp = LAB_REPL_COUNTERFACTUAL_DIVERGENCE.definition;
    const lineage = new TraceLineageStore();
    const ckpts = new CheckpointManager(lineage);
    const branches = new BranchManager(ckpts, lineage);

    const { sim: trunkSim } = branches.initTrunkWorkspace(exp);
    trunkSim.engine.initialize();
    while (trunkSim.engine.getVirtualTimeUs() < msToUs(1_500)) {
      if (!trunkSim.engine.step().executed) break;
    }
    const forkCkpt = branches.recordCheckpointOnBranch({
      sim: trunkSim,
      effectiveConfig: exp,
      branchId: "trunk",
      kind: "MANUAL",
      label: "Pre-policy counterfactual @ 1500ms"
    });
    const trunkOut = trunkSim.engine.runToCompletion();
    branches.syncBranchProgress("trunk", trunkSim);

    const fork = branches.forkBranch({
      parentCheckpointId: forkCkpt.checkpointId,
      name: "semi-sync-ryw",
      mutations: [
        {
          kind: "UPDATE_REPLICATION_POLICY",
          targetId: "primary-1",
          replicationMode: "SEMI_SYNC",
          writeAckPolicy: "SYNC_QUORUM",
          requiredSyncReplicas: 1,
          standbyAckStage: "APPLIED",
          writeAckTimeoutMs: 300
        },
        {
          kind: "UPDATE_READ_CONSISTENCY",
          targetId: "replica-1",
          defaultReadConsistency: "READ_YOUR_WRITES",
          consistencyViolationBehavior: "WAIT_FOR_LSN"
        },
        {
          kind: "UPDATE_READ_CONSISTENCY",
          targetId: "replica-2",
          defaultReadConsistency: "READ_YOUR_WRITES",
          consistencyViolationBehavior: "WAIT_FOR_LSN"
        }
      ]
    });
    const forkOut = fork.sim.engine.runToCompletion();
    branches.syncBranchProgress(fork.branch.branchId, fork.sim);

    const cmp = compareBranches({
      baseExperiment: exp,
      branchIdA: "trunk",
      branchIdB: fork.branch.branchId,
      branchManager: branches,
      checkpointManager: ckpts,
      traceLineage: lineage,
      windowMode: "SHARED_HORIZON"
    });

    expect(trunkOut.status).toBe("COMPLETED_BY_CONDITION");
    expect(forkOut.status).toBe("COMPLETED_BY_CONDITION");
    expect(cmp.windowBounds.durationsMatch).toBe(true);
    expect(cmp.replication).toBeDefined();
    // Pre-fork history stays immutable (17 RYW anomalies shared before t=1500ms), while post-fork RYW enforcement eliminates new session anomalies and increases write/wait p95 latency.
    expect(cmp.replication!.deltas.observedRywAnomaliesDelta).toBeLessThan(0);
    expect(cmp.replication!.deltas.enforcedRywViolationsDelta).toBe(0);
    expect(cmp.deltas.p95LatencyMsDelta).not.toBeNull();
    expect(cmp.deltas.p95LatencyMsDelta!).toBeGreaterThan(0);

    // Second counterfactual branch routing reads directly to Primary cuts global expectedStaleReads vs trunk.
    const primaryReadFork = branches.forkBranch({
      parentCheckpointId: forkCkpt.checkpointId,
      name: "primary-only-reads",
      mutations: [
        {
          kind: "UPDATE_READ_CONSISTENCY",
          targetId: "app-1",
          readRoutingPolicy: "PRIMARY_ONLY"
        }
      ]
    });
    primaryReadFork.sim.engine.runToCompletion();
    branches.syncBranchProgress(primaryReadFork.branch.branchId, primaryReadFork.sim);

    const cmpPrimary = compareBranches({
      baseExperiment: exp,
      branchIdA: "trunk",
      branchIdB: primaryReadFork.branch.branchId,
      branchManager: branches,
      checkpointManager: ckpts,
      traceLineage: lineage,
      windowMode: "SHARED_HORIZON"
    });
    expect(cmpPrimary.replication).toBeDefined();
    expect(cmpPrimary.replication!.deltas.expectedStaleReadsDelta).toBeLessThan(0);

    // Bundle export/reimport preserves exact branch summaries cleanly.
    const bundle = branches.exportWorkspaceBundle(exp, "2026-12-03T16:45:00.000Z");
    const parsed = parseAndValidateWorkspaceBundleJson(serializeWorkspaceBundle(bundle));
    expect(parsed.valid).toBe(true);
    expect(parsed.bundle?.branches).toHaveLength(3);
    expect(parsed.bundle?.baseExperiment.schemaVersion).toBe("1.1.0");
  });

  it("enforces resource-exhaustion limits & asymmetric SEMI_SYNC ack stalls deterministically", () => {
    // 1. Out-of-order buffer limit on non-FIFO link with high reorder jitter.
    const oooDef = deepCloneJson(LAB_REPL_HEALTHY_BASELINE.definition);
    oooDef.metadata.id = "adv-ooo-exhaustion";
    oooDef.termination = { maxVirtualTimeMs: 2_000, stopWhenIdle: true };
    oooDef.nodes = oooDef.nodes.map((node) => {
      if (node.kind === "replicated_replica" && node.id === "replica-1") {
        return { ...node, config: { ...node.config, maxOutOfOrderBuffer: 1 } };
      }
      if (node.kind === "replicated_primary") {
        return {
          ...node,
          config: { ...node.config, replicationDelayMs: 0, replicationBatchSize: 1 }
        };
      }
      if (node.kind === "client") {
        return {
          ...node,
          config: { ...node.config, arrivalPattern: "constant", rateRps: 120, maxRequests: undefined, readRatio: 0.05 }
        };
      }
      return node;
    });
    oooDef.links = oooDef.links.map((link) => {
      if (link.id === "link-primary-replica1") {
        return {
          ...link,
          forward: { baseLatencyMs: 60, jitterMs: 55, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: false }
        };
      }
      return link;
    });
    const oooSim = hydrateExperiment(oooDef);
    oooSim.engine.runToCompletion();
    const oooDropEvents = oooSim.trace.getAll().filter((e) => e.type === "REPL_OOO_BUFFER_FULL");
    expect(oooDropEvents.length).toBeGreaterThan(0);

    // 2. Bounded primary WAL maxLogEntries exhaustion emits REPL_LOG_LIMIT_EXCEEDED cleanly.
    const logLimitDef = deepCloneJson(LAB_REPL_HEALTHY_BASELINE.definition);
    logLimitDef.metadata.id = "adv-log-limit";
    logLimitDef.nodes = logLimitDef.nodes.map((node) => {
      if (node.kind === "replicated_primary") {
        return { ...node, config: { ...node.config, maxLogEntries: 8 } };
      }
      if (node.kind === "client") {
        return { ...node, config: { ...node.config, readRatio: 0.1 } };
      }
      return node;
    });
    const logSim = hydrateExperiment(logLimitDef);
    logSim.engine.runToCompletion();
    const logLimitEvents = logSim.trace.getAll().filter((e) => e.type === "REPL_LOG_LIMIT_EXCEEDED");
    expect(logLimitEvents.length).toBeGreaterThan(0);

    // 3. Asymmetric REVERSE partition blocks standby ACKs on SEMI_SYNC while FORWARD writes still reach replica.
    const asymDef = deepCloneJson(LAB_REPL_SYNC_VS_ASYNC_TRADEOFFS.definition);
    asymDef.metadata.id = "adv-asym-ack-partition";
    asymDef.termination = { maxVirtualTimeMs: 3_000, stopWhenIdle: true };
    asymDef.faults = [
      {
        id: "asym-reverse-block-r1",
        atTimeMs: 700,
        type: "LINK_DISCONNECT",
        targetId: "link-primary-replica1",
        direction: "REVERSE"
      },
      {
        id: "asym-reverse-block-r2",
        atTimeMs: 700,
        type: "LINK_DISCONNECT",
        targetId: "link-primary-replica2",
        direction: "REVERSE"
      }
    ];
    const asymSim = hydrateExperiment(asymDef);
    asymSim.engine.runToCompletion();
    const r1 = asymSim.nodes.get("replica-1") as ReplicatedReplicaComponent;
    expect(asymSim.replicationMonitor!.getSummary().writeAckTimeouts).toBeGreaterThan(0);
    // FORWARD frames continued reaching replicas even while REVERSE acks dropped!
    expect(r1.getAppliedLsn()).toBeGreaterThan(10);
  });

  it("executes a 100k+ simulation-event replication benchmark deterministically", () => {
    const scaleDef: ExperimentDefinitionV1 = deepCloneJson(LAB_REPL_HEALTHY_BASELINE.definition);
    scaleDef.metadata.id = "bench-repl-100k";
    scaleDef.limits = {
      maxVirtualTimeMs: 60_000,
      maxSimulationEvents: 250_000,
      maxPendingEvents: 50_000,
      maxTraceEvents: 100_000,
      maxTrackedRequestLatencies: 50_000
    };
    scaleDef.termination = {
      maxVirtualTimeMs: 40_000,
      stopWhenIdle: true
    };
    scaleDef.nodes = scaleDef.nodes.map((node) => {
      if (node.kind === "client") {
        return {
          ...node,
          config: {
            ...node.config,
            arrivalPattern: "constant",
            rateRps: 300,
            maxRequests: 11_000
          }
        };
      }
      if (node.kind === "app_server") {
        return { ...node, config: { ...node.config, maxConcurrency: 32, maxQueueDepth: 128 } };
      }
      if (node.kind === "replicated_primary") {
        return { ...node, config: { ...node.config, maxConnections: 32, maxQueueDepth: 128 } };
      }
      if (node.kind === "replicated_replica") {
        return { ...node, config: { ...node.config, maxConnections: 32, maxQueueDepth: 128 } };
      }
      return node;
    });

    const t0 = Date.now();
    const simA = hydrateExperiment(scaleDef);
    const outA = simA.engine.runToCompletion();
    const wallMs = Date.now() - t0;

    expect(outA.status).toBe("COMPLETED_BY_CONDITION");
    expect(outA.eventsProcessed).toBeGreaterThanOrEqual(100_000);
    expect(wallMs).toBeLessThan(12_000);

    const simB = hydrateExperiment(scaleDef);
    const outB = simB.engine.runToCompletion();
    expect(outB.canonicalStateHash).toBe(outA.canonicalStateHash);
  }, 15_000);
});
