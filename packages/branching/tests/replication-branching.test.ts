import { describe, expect, it } from "vitest";
import { ParadoxError, deepCloneJson, msToUs } from "@paradox/core";
import { computeTraceDigest } from "@paradox/trace";
import {
  EXPERIMENT_SCHEMA_VERSION,
  EXPERIMENT_SCHEMA_VERSION_1_1,
  REPLICATION_ENGINE_COMPATIBILITY,
  SUPPORTED_ENGINE_COMPATIBILITY,
  hydrateExperiment,
  validateExperiment,
  type ExperimentDefinitionV1
} from "@paradox/schema";
import { type ReplicatedPrimaryComponent, ReplicatedReplicaComponent } from "@paradox/protocols";
import {
  BranchManager,
  CheckpointManager,
  TraceLineageStore,
  compareBranches,
  createBranchComparisonSession,
  exportBranchAsExperimentV1,
  parseAndValidateWorkspaceBundleJson,
  serializeWorkspaceBundle
} from "../src/index.js";

function makeReplicationBranchExperiment(overrides?: {
  replicationMode?: "ASYNC" | "SEMI_SYNC" | "SYNC_ALL";
  writeAckPolicy?: "LEADER_ONLY" | "SYNC_QUORUM" | "SYNC_ALL";
  requiredSyncReplicas?: number;
  crashDurabilityMode?: "DURABLE_WAL" | "VOLATILE_TAIL_LOSS";
  defaultReadConsistency?: "EVENTUAL" | "READ_YOUR_WRITES" | "MONOTONIC_READS" | "PRIMARY_LOCAL_READ";
  violationBehavior?: "SERVE_ANYWAY" | "FAIL_UNMET_503" | "WAIT_FOR_LSN" | "FORWARD_TO_PRIMARY";
  replicationDelayMs?: number;
  replica2LinkLatencyMs?: number;
  writeAckTimeoutMs?: number;
  rateRps?: number;
  maxRequests?: number;
  maxVirtualTimeMs?: number;
  sessionCount?: number;
}): ExperimentDefinitionV1 {
  const replicationMode = overrides?.replicationMode ?? "ASYNC";
  const writeAckPolicy = overrides?.writeAckPolicy ?? "LEADER_ONLY";
  const crashDurabilityMode = overrides?.crashDurabilityMode ?? "DURABLE_WAL";
  const defaultReadConsistency = overrides?.defaultReadConsistency ?? "EVENTUAL";
  const violationBehavior = overrides?.violationBehavior ?? "SERVE_ANYWAY";
  const replicationDelayMs = overrides?.replicationDelayMs ?? 12;
  const replica2LinkLatencyMs = overrides?.replica2LinkLatencyMs ?? 35;
  const writeAckTimeoutMs = overrides?.writeAckTimeoutMs ?? 450;

  return {
    schemaVersion: EXPERIMENT_SCHEMA_VERSION_1_1,
    engineCompatibility: REPLICATION_ENGINE_COMPATIBILITY,
    metadata: {
      id: "exp-repl-branch-1",
      name: "Replication Branching Suite"
    },
    seed: "repl-branch-seed",
    termination: {
      maxVirtualTimeMs: overrides?.maxVirtualTimeMs ?? 900,
      stopWhenIdle: true
    },
    nodes: [
      {
        id: "client-1",
        kind: "client",
        label: "Client",
        position: { x: 0, y: 120 },
        config: {
          targetId: "app-1",
          arrivalPattern: "finite_batch",
          rateRps: overrides?.rateRps ?? 45,
          maxRequests: overrides?.maxRequests ?? 24,
          requestTimeoutMs: 600,
          readRatio: 0.55,
          keySpaceSize: 2,
          sessionCount: overrides?.sessionCount ?? 2,
          operationConsistency: defaultReadConsistency
        }
      },
      {
        id: "app-1",
        kind: "app_server",
        label: "App Server",
        position: { x: 200, y: 120 },
        config: {
          serviceTimeMs: 2,
          maxConcurrency: 16,
          maxQueueDepth: 32,
          downstreamTimeoutMs: 550,
          downstreamWriteTargetId: "primary-1",
          downstreamReadTargets: ["replica-1", "replica-2"],
          readRoutingPolicy: "REPLICAS_ROUND_ROBIN"
        }
      },
      {
        id: "primary-1",
        kind: "replicated_primary",
        label: "Primary DB",
        position: { x: 420, y: 120 },
        config: {
          replicaIds: ["replica-1", "replica-2"],
          replicationMode,
          writeAckPolicy,
          ...(overrides?.requiredSyncReplicas !== undefined
            ? { requiredSyncReplicas: overrides.requiredSyncReplicas }
            : {}),
          standbyAckStage: "APPLIED",
          writeAckTimeoutMs,
          writeTimeoutBehavior: "RETURN_TIMEOUT_KEEP_LOCAL",
          crashDurabilityMode,
          recoveryPolicy: "FIXED_LEADER_LOG_RECONCILE",
          readLatencyMs: 2,
          writeLatencyMs: 3,
          maxConnections: 16,
          maxQueueDepth: 32,
          replicationDelayMs,
          replicationBatchSize: 8,
          catchupIntervalMs: 25,
          walFlushIntervalMs: 40
        }
      },
      {
        id: "replica-1",
        kind: "replicated_replica",
        label: "Replica 1",
        position: { x: 660, y: 40 },
        config: {
          primaryId: "primary-1",
          applyLatencyMs: 4,
          readLatencyMs: 2,
          maxConnections: 16,
          maxQueueDepth: 32,
          maxOutOfOrderBuffer: 64,
          crashPersistence: "PERSISTENT_KV",
          defaultReadConsistency,
          consistencyViolationBehavior: violationBehavior,
          waitForLsnTimeoutMs: 250
        }
      },
      {
        id: "replica-2",
        kind: "replicated_replica",
        label: "Replica 2",
        position: { x: 660, y: 200 },
        config: {
          primaryId: "primary-1",
          applyLatencyMs: 18,
          readLatencyMs: 2,
          maxConnections: 16,
          maxQueueDepth: 32,
          maxOutOfOrderBuffer: 64,
          crashPersistence: "PERSISTENT_KV",
          defaultReadConsistency,
          consistencyViolationBehavior: violationBehavior,
          waitForLsnTimeoutMs: 250
        }
      }
    ],
    links: [
      {
        id: "l-c-app",
        sourceId: "client-1",
        targetId: "app-1",
        forward: { baseLatencyMs: 1, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
        reverse: { baseLatencyMs: 1, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
      },
      {
        id: "l-app-p",
        sourceId: "app-1",
        targetId: "primary-1",
        forward: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
        reverse: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
      },
      {
        id: "l-app-r1",
        sourceId: "app-1",
        targetId: "replica-1",
        forward: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
        reverse: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
      },
      {
        id: "l-app-r2",
        sourceId: "app-1",
        targetId: "replica-2",
        forward: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
        reverse: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
      },
      {
        id: "l-p-r1",
        sourceId: "primary-1",
        targetId: "replica-1",
        forward: { baseLatencyMs: 3, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
        reverse: { baseLatencyMs: 3, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
      },
      {
        id: "l-p-r2",
        sourceId: "primary-1",
        targetId: "replica-2",
        forward: { baseLatencyMs: replica2LinkLatencyMs, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
        reverse: { baseLatencyMs: replica2LinkLatencyMs, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
      }
    ],
    faults: [],
    recordedCommands: []
  };
}

function makeNonReplicationV1Experiment(): ExperimentDefinitionV1 {
  return {
    schemaVersion: EXPERIMENT_SCHEMA_VERSION,
    engineCompatibility: SUPPORTED_ENGINE_COMPATIBILITY,
    metadata: { id: "exp-non-repl-1-0", name: "Standard 1.0 Experiment" },
    seed: "std-1-0-seed",
    termination: { maxVirtualTimeMs: 400, stopWhenIdle: true },
    nodes: [
      {
        id: "client-1",
        kind: "client",
        label: "Client",
        position: { x: 0, y: 80 },
        config: {
          targetId: "app-1",
          arrivalPattern: "finite_batch",
          rateRps: 20,
          maxRequests: 6,
          requestTimeoutMs: 200,
          readRatio: 0.5
        }
      },
      {
        id: "app-1",
        kind: "app_server",
        label: "App Server",
        position: { x: 160, y: 80 },
        config: {
          serviceTimeMs: 2,
          maxConcurrency: 8,
          maxQueueDepth: 16,
          downstreamTargetId: "db-1",
          downstreamTimeoutMs: 180
        }
      },
      {
        id: "db-1",
        kind: "database",
        label: "Database",
        position: { x: 320, y: 80 },
        config: {
          readLatencyMs: 5,
          writeLatencyMs: 8,
          maxConnections: 4,
          maxQueueDepth: 16
        }
      }
    ],
    links: [
      {
        id: "l-c-app",
        sourceId: "client-1",
        targetId: "app-1",
        forward: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
        reverse: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
      },
      {
        id: "l-app-db",
        sourceId: "app-1",
        targetId: "db-1",
        forward: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
        reverse: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
      }
    ],
    faults: [],
    recordedCommands: []
  };
}

describe("@paradox/branching v1.1.0 replication divergence integration", () => {
  it("checkpoints replication state mid-lag/mid-wait, preserves immutability, and reproduces uninterrupted baseline identically", () => {
    const exp = makeReplicationBranchExperiment({
      replicationMode: "SEMI_SYNC",
      writeAckPolicy: "SYNC_QUORUM",
      requiredSyncReplicas: 1,
      defaultReadConsistency: "READ_YOUR_WRITES",
      violationBehavior: "WAIT_FOR_LSN"
    });

    const baseline = hydrateExperiment(exp);
    const baselineOut = baseline.engine.runToCompletion();
    const baselineTraceDigest = computeTraceDigest(baseline.trace);
    const baselineReplSummary = baseline.replicationMonitor!.getSummary();

    const lineage = new TraceLineageStore();
    const ckpts = new CheckpointManager(lineage);
    const branches = new BranchManager(ckpts, lineage);
    const { sim: trunkSim } = branches.initTrunkWorkspace(exp);

    trunkSim.engine.initialize();
    const primary = trunkSim.nodes.get("primary-1") as ReplicatedPrimaryComponent;
    while (trunkSim.engine.getVirtualTimeUs() < msToUs(180)) {
      if (!trunkSim.engine.step().executed) break;
    }
    expect(primary.snapshot().log.length).toBeGreaterThanOrEqual(1);

    const cp = branches.recordCheckpointOnBranch({
      sim: trunkSim,
      effectiveConfig: exp,
      branchId: "trunk",
      kind: "MANUAL",
      label: "Mid-replication checkpoint"
    });
    expect(cp.snapshot.experimentSchemaVersion).toBe(EXPERIMENT_SCHEMA_VERSION_1_1);

    // Parent checkpoint replication state is deeply frozen
    expect(() => {
      (cp.snapshot.kernelSnapshot.componentsState["primary-1"] as { epoch: number }).epoch = 999;
    }).toThrow();

    const trunkOut = trunkSim.engine.runToCompletion();
    branches.syncBranchProgress("trunk", trunkSim);

    const unmutated = branches.forkBranch({
      parentCheckpointId: cp.checkpointId,
      name: "unmutated-replication-clone"
    });
    const cloneOut = unmutated.sim.engine.runToCompletion();
    branches.syncBranchProgress(unmutated.branch.branchId, unmutated.sim);

    expect(trunkOut.canonicalStateHash).toBe(baselineOut.canonicalStateHash);
    expect(cloneOut.canonicalStateHash).toBe(baselineOut.canonicalStateHash);
    expect(unmutated.sim.replicationMonitor!.getSummary()).toEqual(baselineReplSummary);

    const cmp = compareBranches({
      baseExperiment: exp,
      branchIdA: "trunk",
      branchIdB: unmutated.branch.branchId,
      branchManager: branches,
      checkpointManager: ckpts,
      traceLineage: lineage
    });
    expect(cmp.tracesIdenticalPostFork).toBe(true);
    expect(cmp.branchA.traceDigest).toBe(baselineTraceDigest);
    expect(cmp.replication).toBeDefined();
    expect(cmp.replication?.deltas.expectedStaleReadsDelta).toBe(0);
    expect(cmp.replication?.deltas.enforcedRywViolationsDelta).toBe(0);
    expect(cmp.replication?.deltas.ackedWritesLostDelta).toBe(0);
  });

  it("supports counterfactual UPDATE_REPLICATION_POLICY & UPDATE_READ_CONSISTENCY without retroactive durability distortion", () => {
    // 1. Mid-wait SYNC_ALL -> ASYNC: preserves pre-fork primaryDurableAtWrite, resolves waits at forkTimeUs
    const syncExp = makeReplicationBranchExperiment({
      replicationMode: "SYNC_ALL",
      writeAckPolicy: "SYNC_ALL",
      requiredSyncReplicas: 2,
      crashDurabilityMode: "DURABLE_WAL",
      replicationDelayMs: 60,
      replica2LinkLatencyMs: 90,
      writeAckTimeoutMs: 500,
      maxRequests: 10
    });
    const syncLineage = new TraceLineageStore();
    const syncCkpts = new CheckpointManager(syncLineage);
    const syncBranches = new BranchManager(syncCkpts, syncLineage);
    const { sim: syncTrunk } = syncBranches.initTrunkWorkspace(syncExp);
    syncTrunk.engine.initialize();
    const syncPrimary = syncTrunk.nodes.get("primary-1") as ReplicatedPrimaryComponent;

    while (syncTrunk.engine.getVirtualTimeUs() < msToUs(700)) {
      if (syncPrimary.snapshot().pendingWriteAcks.length > 0 && syncPrimary.snapshot().log.length > 0) {
        break;
      }
      if (!syncTrunk.engine.step().executed) break;
    }
    const preForkSnap = syncPrimary.snapshot();
    expect(preForkSnap.pendingWriteAcks.length).toBeGreaterThan(0);
    const preForkLog = preForkSnap.log.map((e) => deepCloneJson(e));

    const cpMidWait = syncBranches.recordCheckpointOnBranch({
      sim: syncTrunk,
      effectiveConfig: syncExp,
      branchId: "trunk",
      kind: "MANUAL",
      label: "Pending SYNC_ALL write acks"
    });

    const downgraded = syncBranches.forkBranch({
      parentCheckpointId: cpMidWait.checkpointId,
      name: "downgrade-to-async",
      mutations: [
        {
          kind: "UPDATE_REPLICATION_POLICY",
          targetId: "primary-1",
          replicationMode: "ASYNC",
          writeAckPolicy: "LEADER_ONLY"
        }
      ]
    });

    // Waits resolve immediately at forkTimeUs (not backdated), stale requiredSyncReplicas is cleared
    expect(downgraded.sim.engine.getVirtualTimeUs()).toBe(cpMidWait.virtualTimeUs);
    const forkedPrimary = downgraded.sim.nodes.get("primary-1") as ReplicatedPrimaryComponent;
    const postForkSnap = forkedPrimary.snapshot();
    expect(postForkSnap.replicationMode).toBe("ASYNC");
    expect(postForkSnap.writeAckPolicy).toBe("LEADER_ONLY");
    expect(postForkSnap.requiredSyncReplicas).toBe(0);
    expect(postForkSnap.pendingWriteAcks).toHaveLength(0);

    // Pre-fork log identities & durability metadata are preserved verbatim (never retroactively rewritten)
    for (let i = 0; i < preForkLog.length; i += 1) {
      const before = preForkLog[i]!;
      const after = postForkSnap.log[i]!;
      expect(after.epoch).toBe(before.epoch);
      expect(after.lsn).toBe(before.lsn);
      expect(after.createdAtUs).toBe(before.createdAtUs);
      expect(after.primaryDurableAtWrite).toBe(before.primaryDurableAtWrite);
    }

    syncTrunk.engine.runToCompletion();
    syncBranches.syncBranchProgress("trunk", syncTrunk);
    downgraded.sim.engine.runToCompletion();
    syncBranches.syncBranchProgress(downgraded.branch.branchId, downgraded.sim);

    const syncVsAsync = compareBranches({
      baseExperiment: syncExp,
      branchIdA: "trunk",
      branchIdB: downgraded.branch.branchId,
      branchManager: syncBranches,
      checkpointManager: syncCkpts,
      traceLineage: syncLineage
    });
    expect(syncVsAsync.replication).toBeDefined();

    // 2. ASYNC + VOLATILE_TAIL_LOSS rejects SEMI_SYNC mutation atomically (consensus required)
    const volatileExp = makeReplicationBranchExperiment({
      replicationMode: "ASYNC",
      writeAckPolicy: "LEADER_ONLY",
      crashDurabilityMode: "VOLATILE_TAIL_LOSS",
      replicationDelayMs: 30,
      replica2LinkLatencyMs: 60
    });
    const volLineage = new TraceLineageStore();
    const volCkpts = new CheckpointManager(volLineage);
    const volBranches = new BranchManager(volCkpts, volLineage);
    const { sim: volTrunk } = volBranches.initTrunkWorkspace(volatileExp);
    volTrunk.engine.initialize();
    for (let i = 0; i < 12; i += 1) volTrunk.engine.step();
    const cpVol = volBranches.recordCheckpointOnBranch({
      sim: volTrunk,
      effectiveConfig: volatileExp,
      branchId: "trunk",
      kind: "MANUAL"
    });
    const branchCountBefore = volBranches.listBranches().length;

    expect(() =>
      volBranches.forkBranch({
        parentCheckpointId: cpVol.checkpointId,
        name: "invalid-volatile-semi-sync",
        mutations: [
          {
            kind: "UPDATE_REPLICATION_POLICY",
            targetId: "primary-1",
            replicationMode: "SEMI_SYNC",
            writeAckPolicy: "SYNC_QUORUM",
            requiredSyncReplicas: 1
          }
        ]
      })
    ).toThrowError(ParadoxError);
    expect(volBranches.listBranches()).toHaveLength(branchCountBefore);

    // 3. ASYNC + EVENTUAL + SERVE_ANYWAY vs SEMI_SYNC + READ_YOUR_WRITES + WAIT_FOR_LSN counterfactual delta
    const baseWeak = makeReplicationBranchExperiment({
      replicationMode: "ASYNC",
      writeAckPolicy: "LEADER_ONLY",
      crashDurabilityMode: "DURABLE_WAL",
      defaultReadConsistency: "EVENTUAL",
      violationBehavior: "SERVE_ANYWAY",
      replicationDelayMs: 25,
      replica2LinkLatencyMs: 65,
      rateRps: 60,
      maxRequests: 36,
      maxVirtualTimeMs: 1200,
      sessionCount: 1
    });
    const weakLineage = new TraceLineageStore();
    const weakCkpts = new CheckpointManager(weakLineage);
    const weakBranches = new BranchManager(weakCkpts, weakLineage);
    const { sim: weakTrunk } = weakBranches.initTrunkWorkspace(baseWeak);
    weakTrunk.engine.initialize();
    while (weakTrunk.engine.getVirtualTimeUs() < msToUs(80)) {
      if (!weakTrunk.engine.step().executed) break;
    }
    const cpWeak = weakBranches.recordCheckpointOnBranch({
      sim: weakTrunk,
      effectiveConfig: baseWeak,
      branchId: "trunk",
      kind: "MANUAL"
    });
    weakTrunk.engine.runToCompletion();
    weakBranches.syncBranchProgress("trunk", weakTrunk);

    const strongFork = weakBranches.forkBranch({
      parentCheckpointId: cpWeak.checkpointId,
      name: "strong-ryw-and-quorum",
      mutations: [
        {
          kind: "UPDATE_REPLICATION_POLICY",
          targetId: "primary-1",
          replicationMode: "SEMI_SYNC",
          writeAckPolicy: "SYNC_QUORUM",
          requiredSyncReplicas: 1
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
        },
        {
          kind: "UPDATE_READ_CONSISTENCY",
          targetId: "client-1",
          operationConsistency: "READ_YOUR_WRITES"
        }
      ]
    });
    strongFork.sim.engine.runToCompletion();
    weakBranches.syncBranchProgress(strongFork.branch.branchId, strongFork.sim);

    const exportedStrong = exportBranchAsExperimentV1({
      effectiveConfig: strongFork.baseCheckpoint.snapshot.effectiveConfig,
      branchName: strongFork.branch.name
    });
    expect(exportedStrong.schemaVersion).toBe(EXPERIMENT_SCHEMA_VERSION_1_1);
    expect(validateExperiment(exportedStrong).valid).toBe(true);

    const cmpRyw = compareBranches({
      baseExperiment: baseWeak,
      branchIdA: "trunk",
      branchIdB: strongFork.branch.branchId,
      branchManager: weakBranches,
      checkpointManager: weakCkpts,
      traceLineage: weakLineage
    });
    expect(cmpRyw.replication).toBeDefined();
    expect(cmpRyw.replication!.branchA!.summary.observedSessionAnomalies.readYourWrites).toBeGreaterThanOrEqual(1);
    expect(cmpRyw.replication!.branchB!.summary.enforcedViolations.readYourWrites).toBe(0);
    expect(cmpRyw.replication!.deltas.observedRywAnomaliesDelta).toBeLessThan(0);

    // Separate fork routing reads to primary-only halts post-fork stale replica reads
    const primaryReadFork = weakBranches.forkBranch({
      parentCheckpointId: cpWeak.checkpointId,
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
    weakBranches.syncBranchProgress(primaryReadFork.branch.branchId, primaryReadFork.sim);

    const cmpPrimaryReads = compareBranches({
      baseExperiment: baseWeak,
      branchIdA: "trunk",
      branchIdB: primaryReadFork.branch.branchId,
      branchManager: weakBranches,
      checkpointManager: weakCkpts,
      traceLineage: weakLineage
    });
    expect(cmpPrimaryReads.replication).toBeDefined();
    expect(cmpPrimaryReads.replication!.branchA!.summary.expectedStaleReads).toBeGreaterThanOrEqual(1);
    expect(cmpPrimaryReads.replication!.branchB!.summary.expectedStaleReads).toBeLessThan(
      cmpPrimaryReads.replication!.branchA!.summary.expectedStaleReads
    );
    expect(cmpPrimaryReads.replication!.deltas.expectedStaleReadsDelta).toBeLessThan(0);
  });

  it("handles replication-aware ADD_NODE catch-up and REMOVE_NODE topology cleanup with valid 1.1.0 export", () => {
    const exp = makeReplicationBranchExperiment({
      replicationMode: "SEMI_SYNC",
      writeAckPolicy: "SYNC_QUORUM",
      requiredSyncReplicas: 1,
      defaultReadConsistency: "EVENTUAL",
      violationBehavior: "SERVE_ANYWAY",
      maxRequests: 18
    });

    const lineage = new TraceLineageStore();
    const ckpts = new CheckpointManager(lineage);
    const branches = new BranchManager(ckpts, lineage);
    const { sim: trunkSim } = branches.initTrunkWorkspace(exp);
    trunkSim.engine.initialize();
    const trunkPrimary = trunkSim.nodes.get("primary-1") as ReplicatedPrimaryComponent;

    while (trunkSim.engine.getVirtualTimeUs() < msToUs(200)) {
      if (!trunkSim.engine.step().executed) break;
    }
    expect(trunkPrimary.snapshot().log.length).toBeGreaterThanOrEqual(2);

    const cp = branches.recordCheckpointOnBranch({
      sim: trunkSim,
      effectiveConfig: exp,
      branchId: "trunk",
      kind: "MANUAL"
    });
    trunkSim.engine.runToCompletion();
    branches.syncBranchProgress("trunk", trunkSim);

    // Fork A: add replica-3 dynamically and let primary catch it up from LSN 1
    const addFork = branches.forkBranch({
      parentCheckpointId: cp.checkpointId,
      name: "add-replica-3",
      mutations: [
        {
          kind: "ADD_NODE",
          node: {
            id: "replica-3",
            kind: "replicated_replica",
            label: "Replica 3",
            position: { x: 660, y: 340 },
            config: {
              primaryId: "primary-1",
              applyLatencyMs: 2,
              readLatencyMs: 2,
              maxConnections: 16,
              maxQueueDepth: 32,
              maxOutOfOrderBuffer: 64,
              crashPersistence: "PERSISTENT_KV",
              defaultReadConsistency: "EVENTUAL",
              consistencyViolationBehavior: "SERVE_ANYWAY",
              waitForLsnTimeoutMs: 200
            }
          }
        },
        {
          kind: "ADD_LINK",
          link: {
            id: "l-p-r3",
            sourceId: "primary-1",
            targetId: "replica-3",
            forward: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
            reverse: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
          }
        },
        {
          kind: "ADD_LINK",
          link: {
            id: "l-app-r3",
            sourceId: "app-1",
            targetId: "replica-3",
            forward: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
            reverse: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
          }
        },
        {
          kind: "UPDATE_READ_CONSISTENCY",
          targetId: "app-1",
          downstreamReadTargets: ["replica-1", "replica-2", "replica-3"]
        }
      ]
    });

    const addPrimary = addFork.sim.nodes.get("primary-1") as ReplicatedPrimaryComponent;
    expect(addPrimary.snapshot().replicaIds).toEqual(["replica-1", "replica-2", "replica-3"]);

    addFork.sim.engine.runToCompletion();
    branches.syncBranchProgress(addFork.branch.branchId, addFork.sim);
    const addedReplica = addFork.sim.nodes.get("replica-3") as ReplicatedReplicaComponent;
    expect(addedReplica).toBeInstanceOf(ReplicatedReplicaComponent);
    expect(addedReplica.snapshot().appliedLsn).toBeGreaterThanOrEqual(2);

    const exportedAdd = exportBranchAsExperimentV1({
      effectiveConfig: addFork.baseCheckpoint.snapshot.effectiveConfig,
      branchName: addFork.branch.name
    });
    expect(validateExperiment(exportedAdd).valid).toBe(true);

    // Fork B: remove replica-2 + links cleanly, verify primary replicaIds & app downstreamReadTargets scrubbed
    const removeFork = branches.forkBranch({
      parentCheckpointId: cp.checkpointId,
      name: "remove-replica-2",
      mutations: [
        { kind: "REMOVE_LINK", targetId: "l-p-r2" },
        { kind: "REMOVE_LINK", targetId: "l-app-r2" },
        { kind: "REMOVE_NODE", targetId: "replica-2" }
      ]
    });
    removeFork.sim.engine.runToCompletion();
    branches.syncBranchProgress(removeFork.branch.branchId, removeFork.sim);

    const remPrimary = removeFork.sim.nodes.get("primary-1") as ReplicatedPrimaryComponent;
    expect(remPrimary.snapshot().replicaIds).toEqual(["replica-1"]);

    const exportedRemove = exportBranchAsExperimentV1({
      effectiveConfig: removeFork.baseCheckpoint.snapshot.effectiveConfig,
      branchName: removeFork.branch.name
    });
    expect(exportedRemove.schemaVersion).toBe(EXPERIMENT_SCHEMA_VERSION_1_1);
    expect(validateExperiment(exportedRemove).valid).toBe(true);
    const appAfter = exportedRemove.nodes.find((n) => n.id === "app-1");
    expect(appAfter && appAfter.kind === "app_server" ? appAfter.config.downstreamReadTargets : []).toEqual(["replica-1"]);
  });

  it("produces parity between compareBranches and sliced comparison sessions, while omitting replication on 1.0.0 runs", () => {
    const replExp = makeReplicationBranchExperiment({
      replicationMode: "ASYNC",
      writeAckPolicy: "LEADER_ONLY",
      defaultReadConsistency: "EVENTUAL",
      violationBehavior: "SERVE_ANYWAY",
      replicationDelayMs: 25,
      replica2LinkLatencyMs: 60
    });
    const lineage = new TraceLineageStore();
    const ckpts = new CheckpointManager(lineage);
    const branches = new BranchManager(ckpts, lineage);
    const { sim } = branches.initTrunkWorkspace(replExp);
    sim.engine.initialize();
    for (let i = 0; i < 20; i += 1) sim.engine.step();
    const cp = branches.recordCheckpointOnBranch({ sim, effectiveConfig: replExp, branchId: "trunk", kind: "MANUAL" });
    sim.engine.runToCompletion();
    branches.syncBranchProgress("trunk", sim);

    const fork = branches.forkBranch({
      parentCheckpointId: cp.checkpointId,
      name: "semi-sync-fork",
      mutations: [
        {
          kind: "UPDATE_REPLICATION_POLICY",
          targetId: "primary-1",
          replicationMode: "SEMI_SYNC",
          writeAckPolicy: "SYNC_QUORUM",
          requiredSyncReplicas: 1
        }
      ]
    });
    fork.sim.engine.runToCompletion();
    branches.syncBranchProgress(fork.branch.branchId, fork.sim);

    const syncReport = compareBranches({
      baseExperiment: replExp,
      branchIdA: "trunk",
      branchIdB: fork.branch.branchId,
      branchManager: branches,
      checkpointManager: ckpts,
      traceLineage: lineage,
      windowMode: "SHARED_HORIZON"
    });
    expect(syncReport.replication).toBeDefined();

    const session = createBranchComparisonSession({
      baseExperiment: replExp,
      branchIdA: "trunk",
      branchIdB: fork.branch.branchId,
      branchManager: branches,
      checkpointManager: ckpts,
      traceLineage: lineage,
      windowMode: "SHARED_HORIZON"
    });
    let fakeNow = 0;
    const mono = (): number => {
      fakeNow += 1;
      return fakeNow;
    };
    let slice = session.stepSlice(0, mono);
    while (!slice.done) {
      slice = session.stepSlice(0, mono);
    }
    expect(slice.report?.branchA.traceDigest).toBe(syncReport.branchA.traceDigest);
    expect(slice.report?.branchB.traceDigest).toBe(syncReport.branchB.traceDigest);
    expect(slice.report?.replication).toEqual(syncReport.replication);

    // 1.0.0 baseline experiment omits replication comparison object completely
    const stdExp = makeNonReplicationV1Experiment();
    const stdLineage = new TraceLineageStore();
    const stdCkpts = new CheckpointManager(stdLineage);
    const stdBranches = new BranchManager(stdCkpts, stdLineage);
    const { sim: stdSim } = stdBranches.initTrunkWorkspace(stdExp);
    stdSim.engine.initialize();
    for (let i = 0; i < 6; i += 1) stdSim.engine.step();
    const stdCp = stdBranches.recordCheckpointOnBranch({ sim: stdSim, effectiveConfig: stdExp, branchId: "trunk", kind: "MANUAL" });
    stdSim.engine.runToCompletion();
    stdBranches.syncBranchProgress("trunk", stdSim);
    const stdFork = stdBranches.forkBranch({
      parentCheckpointId: stdCp.checkpointId,
      name: "std-faster-db",
      mutations: [{ kind: "UPDATE_NODE_PROCESSING", targetId: "db-1", readLatencyMs: 2 }]
    });
    stdFork.sim.engine.runToCompletion();
    stdBranches.syncBranchProgress(stdFork.branch.branchId, stdFork.sim);

    const stdCmp = compareBranches({
      baseExperiment: stdExp,
      branchIdA: "trunk",
      branchIdB: stdFork.branch.branchId,
      branchManager: stdBranches,
      checkpointManager: stdCkpts,
      traceLineage: stdLineage
    });
    expect(stdCmp.replication).toBeUndefined();
  });

  it("round-trips 1.1.0 WorkspaceBundleV2 JSON cleanly and rejects tampered checkpoint snapshots", () => {
    const exp = makeReplicationBranchExperiment();
    const lineage = new TraceLineageStore();
    const ckpts = new CheckpointManager(lineage);
    const branches = new BranchManager(ckpts, lineage);
    const { sim } = branches.initTrunkWorkspace(exp);
    sim.engine.initialize();
    for (let i = 0; i < 20; i += 1) sim.engine.step();

    const cp = branches.recordCheckpointOnBranch({
      sim,
      effectiveConfig: exp,
      branchId: "trunk",
      kind: "MANUAL",
      label: "Before policy fork"
    });
    sim.engine.runToCompletion();
    branches.syncBranchProgress("trunk", sim);

    const fork = branches.forkBranch({
      parentCheckpointId: cp.checkpointId,
      name: "forked-policy",
      mutations: [
        {
          kind: "UPDATE_READ_CONSISTENCY",
          targetId: "replica-2",
          defaultReadConsistency: "MONOTONIC_READS",
          consistencyViolationBehavior: "FORWARD_TO_PRIMARY"
        }
      ]
    });
    fork.sim.engine.runToCompletion();
    branches.syncBranchProgress(fork.branch.branchId, fork.sim);

    const bundle = branches.exportWorkspaceBundle(exp, "2026-12-03T10:00:00.000Z");
    const json = serializeWorkspaceBundle(bundle);
    const parsed = parseAndValidateWorkspaceBundleJson(json);
    expect(parsed.valid).toBe(true);
    expect(parsed.bundle).toBeDefined();

    const restoredLineage = new TraceLineageStore();
    const restoredCkpts = new CheckpointManager(restoredLineage);
    const restoredBranches = new BranchManager(restoredCkpts, restoredLineage);
    restoredBranches.loadWorkspaceBundle(parsed.bundle!);

    expect(restoredBranches.listBranches()).toHaveLength(2);
    const reloadedCmp = compareBranches({
      baseExperiment: exp,
      branchIdA: "trunk",
      branchIdB: fork.branch.branchId,
      branchManager: restoredBranches,
      checkpointManager: restoredCkpts,
      traceLineage: restoredLineage
    });
    expect(reloadedCmp.replication).toBeDefined();

    // Tamper with snapshot identity seed in bundle and confirm integrity check failure
    const tampered = deepCloneJson(parsed.bundle!);
    (tampered.checkpoints[0]!.snapshot.identity as { masterSeed: string | number }).masterSeed = "tampered-seed";
    const tamperRes = parseAndValidateWorkspaceBundleJson(serializeWorkspaceBundle(tampered));
    expect(tamperRes.valid).toBe(false);
    expect(tamperRes.issues[0]?.code).toBe("SNAPSHOT_INTEGRITY_FAILED");
  });
});
