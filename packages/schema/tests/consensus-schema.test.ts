import { describe, expect, it } from "vitest";
import { msToUs } from "@paradox/core";
import { RAFT_RESOURCE_CEILINGS, RaftNodeComponent } from "@paradox/protocols";
import {
  CONSENSUS_ENGINE_COMPATIBILITY,
  EXPERIMENT_SCHEMA_VERSION,
  EXPERIMENT_SCHEMA_VERSION_1_1,
  EXPERIMENT_SCHEMA_VERSION_1_2,
  EXPERIMENT_SCHEMA_VERSION_1_3,
  REPLICATION_ENGINE_COMPATIBILITY,
  RESILIENCE_ENGINE_COMPATIBILITY,
  SUPPORTED_ENGINE_COMPATIBILITY,
  hasConsensusFeatures,
  hydrateExperiment,
  parseAndValidateExperimentJson,
  validateExperiment,
  type ExperimentDefinitionV1
} from "../src/index.js";

function connectedLink(
  id: string,
  sourceId: string,
  targetId: string,
  baseLatencyMs = 2
): ExperimentDefinitionV1["links"][number] {
  return {
    id,
    sourceId,
    targetId,
    forward: {
      baseLatencyMs,
      jitterMs: 0,
      packetLossRate: 0,
      connectivity: "CONNECTED",
      preserveFifoOrder: true
    },
    reverse: {
      baseLatencyMs,
      jitterMs: 0,
      packetLossRate: 0,
      connectivity: "CONNECTED",
      preserveFifoOrder: true
    }
  };
}

function makeConsensusNodesAndLinks(count: 3 | 5 | 7, opts?: {
  readConsistency?: string;
  clientReadConsistency?: "READ_AS_LOG_ENTRY" | "STALE_LOCAL_READ";
  storageMode?: string;
  enablePreVote?: boolean;
  maxLogEntries?: number;
  maxVirtualTimeMs?: number;
  clientToAllPeers?: boolean;
  viaAppServer?: boolean;
  withResilience?: boolean;
}): ExperimentDefinitionV1 {
  const clusterNodeIds = Array.from({ length: count }, (_, idx) => `raft-${String(idx + 1)}`);
  const nodes: ExperimentDefinitionV1["nodes"][number][] = [];
  const links: ExperimentDefinitionV1["links"][number][] = [];

  for (let i = 0; i < clusterNodeIds.length; i++) {
    const id = clusterNodeIds[i]!;
    nodes.push({
      id,
      kind: "raft_node",
      label: `Raft ${String(i + 1)}`,
      position: { x: 400, y: 80 + i * 90 },
      config: {
        clusterId: "cluster-alpha",
        clusterNodeIds,
        storageMode: opts?.storageMode ?? "DURABLE_ATOMIC_FSYNC",
        readConsistency: opts?.readConsistency ?? "READ_AS_LOG_ENTRY",
        ...(opts?.enablePreVote !== undefined ? { enablePreVote: opts.enablePreVote } : {}),
        heartbeatIntervalMs: 15,
        electionTimeoutMinMs: 70,
        electionTimeoutMaxMs: 120,
        diskFlushLatencyMs: 1,
        ...(opts?.maxLogEntries !== undefined ? { maxLogEntries: opts.maxLogEntries } : {})
      }
    });
  }

  for (let i = 0; i < clusterNodeIds.length; i++) {
    for (let j = i + 1; j < clusterNodeIds.length; j++) {
      const a = clusterNodeIds[i]!;
      const b = clusterNodeIds[j]!;
      links.push(connectedLink(`link-${a}-${b}`, a, b, 2));
    }
  }

  if (opts?.viaAppServer) {
    nodes.push({
      id: "client-1",
      kind: "client",
      label: "Client",
      position: { x: 40, y: 180 },
      config: {
        targetId: "app-1",
        arrivalPattern: "finite_batch",
        rateRps: 40,
        maxRequests: 16,
        requestTimeoutMs: 700,
        readRatio: 0.4,
        keySpaceSize: 8,
        ...(opts?.withResilience
          ? {
              attachIdempotencyKey: true,
              retryPolicy: {
                maxAttempts: 2,
                perAttemptTimeoutMs: 250,
                backoffStrategy: "EXPONENTIAL",
                baseBackoffMs: 10,
                maxBackoffMs: 40,
                jitterMode: "NONE",
                retryOnUncertainTimeout: true
              },
              circuitBreaker: {
                enabled: true,
                slidingWindowSize: 10,
                minimumNumberOfCalls: 3,
                failureRateThreshold: 0.5,
                openDurationMs: 120,
                halfOpenMaxCalls: 2,
                halfOpenSuccessThreshold: 1,
                cooldownClockMode: "CANONICAL"
              }
            }
          : {})
      }
    });
    nodes.push({
      id: "app-1",
      kind: "app_server",
      label: "API Gateway",
      position: { x: 220, y: 180 },
      config: {
        serviceTimeMs: 3,
        maxConcurrency: 16,
        maxQueueDepth: 32,
        downstreamTargetId: clusterNodeIds[0]!,
        downstreamConsensusTargets: clusterNodeIds,
        downstreamTimeoutMs: 500,
        raftReadConsistency:
          opts?.clientReadConsistency ??
          (opts?.readConsistency === "STALE_LOCAL_READ" ? "STALE_LOCAL_READ" : "READ_AS_LOG_ENTRY"),
        ...(opts?.withResilience
          ? {
              rateLimiter: {
                enabled: true,
                bucketCapacity: 32,
                refillRatePerSec: 120,
                tokensPerRequest: 1,
                exceededPolicy: "REJECT_429",
                maxQueueDepth: 0
              }
            }
          : {})
      }
    });
    links.push(connectedLink("link-c-app", "client-1", "app-1", 1));
    for (const peerId of clusterNodeIds) {
      links.push(connectedLink(`link-app-${peerId}`, "app-1", peerId, 2));
    }
  } else {
    nodes.push({
      id: "client-1",
      kind: "client",
      label: "Client",
      position: { x: 80, y: 180 },
      config: {
        targetId: clusterNodeIds[0]!,
        consensusPeerIds: opts?.clientToAllPeers === false ? [clusterNodeIds[0]!] : clusterNodeIds,
        raftReadConsistency:
          opts?.clientReadConsistency ??
          (opts?.readConsistency === "STALE_LOCAL_READ" ? "STALE_LOCAL_READ" : "READ_AS_LOG_ENTRY"),
        arrivalPattern: "finite_batch",
        rateRps: 40,
        maxRequests: 14,
        requestTimeoutMs: 700,
        readRatio: 0.4,
        keySpaceSize: 6
      }
    });
    if (opts?.clientToAllPeers === false) {
      links.push(connectedLink(`link-c-${clusterNodeIds[0]!}`, "client-1", clusterNodeIds[0]!, 2));
    } else {
      for (const peerId of clusterNodeIds) {
        links.push(connectedLink(`link-c-${peerId}`, "client-1", peerId, 2));
      }
    }
  }

  return {
    schemaVersion: EXPERIMENT_SCHEMA_VERSION_1_3,
    engineCompatibility: CONSENSUS_ENGINE_COMPATIBILITY,
    metadata: {
      id: `exp-raft-${String(count)}`,
      name: `Raft ${String(count)}-Node Consensus`
    },
    seed: "consensus-schema-seed",
    termination: {
      ...(opts?.maxVirtualTimeMs !== undefined ? { maxVirtualTimeMs: opts.maxVirtualTimeMs } : { maxVirtualTimeMs: 900 }),
      stopWhenIdle: false
    },
    nodes,
    links,
    faults: [],
    recordedCommands: []
  };
}

describe("@paradox/schema Schema 1.3.0 consensus validation, hydration & compatibility", () => {
  it("validates, hydrates, executes, and verifies invariants for 3-, 5-, and 7-node odd Raft clusters", () => {
    for (const size of [3, 5, 7] as const) {
      const def = makeConsensusNodesAndLinks(size);
      expect(hasConsensusFeatures(def)).toBe(true);
      const parsed = parseAndValidateExperimentJson(JSON.stringify(def));
      expect(parsed.valid).toBe(true);
      expect(parsed.experiment).toBeDefined();

      const sim = hydrateExperiment(parsed.experiment!);
      expect(sim.replicationMonitor).toBeUndefined();
      expect(sim.consensusMonitor).toBeDefined();
      const summary = sim.engine.runToCompletion();
      expect(summary.status).toBe("COMPLETED_BY_CONDITION");

      const metrics = sim.metrics.getSummary(sim.engine.getVirtualTimeUs());
      expect(metrics.consensus).toBeDefined();
      expect(metrics.consensus!.clusterCount).toBe(1);
      expect(metrics.consensus!.nodeCount).toBe(size);
      expect(metrics.consensus!.leaderCountCurrent).toBe(1);
      expect(metrics.consensus!.appliedClientOpsTotal).toBeGreaterThanOrEqual(8);
      expect(metrics.consensus!.invariantViolationsTotal).toBe(0);
      expect(metrics.consensus!.anyIncompleteEvidence).toBe(false);

      const leaders = [...sim.nodes.values()].filter(
        (n): n is RaftNodeComponent =>
          n instanceof RaftNodeComponent && n.getTelemetry().extra?.role === "LEADER"
      );
      expect(leaders.length).toBe(1);
    }
  });

  it("rejects invalid cluster sizes, volatile storage, Pre-Vote, unsupported read policies, and unbounded runs", () => {
    // 1. Even / unsupported size = 4
    const fourNodeIds = ["raft-1", "raft-2", "raft-3", "raft-4"];
    const fourNodes = makeConsensusNodesAndLinks(3);
    const patchedFour: ExperimentDefinitionV1 = {
      ...fourNodes,
      nodes: [
        ...fourNodes.nodes.map((n) =>
          n.kind === "raft_node" ? { ...n, config: { ...n.config, clusterNodeIds: fourNodeIds } } : n
        ),
        {
          id: "raft-4",
          kind: "raft_node",
          label: "Raft 4",
          position: { x: 400, y: 400 },
          config: {
            clusterId: "cluster-alpha",
            clusterNodeIds: fourNodeIds,
            storageMode: "DURABLE_ATOMIC_FSYNC",
            readConsistency: "READ_AS_LOG_ENTRY",
            heartbeatIntervalMs: 15,
            electionTimeoutMinMs: 70,
            electionTimeoutMaxMs: 120,
            diskFlushLatencyMs: 1
          }
        }
      ],
      links: [
        ...fourNodes.links,
        connectedLink("l-1-4", "raft-1", "raft-4"),
        connectedLink("l-2-4", "raft-2", "raft-4"),
        connectedLink("l-3-4", "raft-3", "raft-4")
      ]
    };
    expect(validateExperiment(patchedFour).issues.some((i) => i.code === "INVALID_EXPERIMENT_SCHEMA")).toBe(true);

    // 2. Non-durable storage
    const volatile = makeConsensusNodesAndLinks(3, { storageMode: "VOLATILE_MEMORY" });
    expect(validateExperiment(volatile).issues.some((i) => i.code === "CONSENSUS_REQUIRES_DURABLE_STORAGE")).toBe(true);

    // 3. Pre-Vote prohibited
    const preVote = makeConsensusNodesAndLinks(3, { enablePreVote: true });
    expect(validateExperiment(preVote).issues.some((i) => i.code === "PRE_VOTE_NOT_SUPPORTED")).toBe(true);

    // 4. Unsupported read consistency policy (ReadIndex / Lease rejected)
    const badRead = makeConsensusNodesAndLinks(3, {
      readConsistency: "LINEARIZABLE_LEASE",
      clientReadConsistency: "READ_AS_LOG_ENTRY"
    });
    expect(validateExperiment(badRead).issues.some((i) => i.code === "UNSUPPORTED_CONSENSUS_READ_POLICY")).toBe(true);

    // 5. Unbounded consensus execution without termination.maxVirtualTimeMs
    const unboundedBase = makeConsensusNodesAndLinks(3);
    const unbounded: ExperimentDefinitionV1 = {
      ...unboundedBase,
      termination: { stopWhenIdle: true }
    };
    expect(validateExperiment(unbounded).issues.some((i) => i.code === "CONSENSUS_REQUIRES_BOUNDED_VIRTUAL_TIME")).toBe(
      true
    );

    // 6. Missing pairwise link + asymmetric membership
    const missingLinkBase = makeConsensusNodesAndLinks(3);
    const missingLink: ExperimentDefinitionV1 = {
      ...missingLinkBase,
      links: missingLinkBase.links.filter((l) => l.id !== "link-raft-2-raft-3")
    };
    expect(validateExperiment(missingLink).issues.some((i) => i.code === "MISSING_LINK_FOR_ROUTE")).toBe(true);

    const asymBase = makeConsensusNodesAndLinks(3);
    const asym: ExperimentDefinitionV1 = {
      ...asymBase,
      nodes: asymBase.nodes.map((n) =>
        n.id === "raft-3" && n.kind === "raft_node"
          ? { ...n, config: { ...n.config, clusterNodeIds: ["raft-1", "raft-2"] } }
          : n
      )
    };
    expect(validateExperiment(asym).issues.some((i) => i.code === "CONSENSUS_MEMBERSHIP_MISMATCH")).toBe(true);

    // 7. Aggregate consensus budget ceiling enforced (> 35,000 aggregate log entries)
    const overBudget = makeConsensusNodesAndLinks(3, {
      maxLogEntries: Math.floor(RAFT_RESOURCE_CEILINGS.maxAggregateLogEntries / 2)
    });
    expect(validateExperiment(overBudget).issues.some((i) => i.code === "RESOURCE_LIMIT_EXCEEDED")).toBe(true);
  });

  it("supports combined resilience + consensus via ApplicationServer leader-hint failover and distinguishes READ_AS_LOG_ENTRY vs STALE_LOCAL_READ", () => {
    const loggedReadExp = makeConsensusNodesAndLinks(3, {
      viaAppServer: true,
      withResilience: true,
      readConsistency: "READ_AS_LOG_ENTRY",
      maxVirtualTimeMs: 950
    });
    const valLogged = validateExperiment(loggedReadExp);
    expect(valLogged.valid).toBe(true);

    const sim1 = hydrateExperiment(valLogged.experiment!);
    const sim2 = hydrateExperiment(valLogged.experiment!);
    const res1 = sim1.engine.runToCompletion();
    const res2 = sim2.engine.runToCompletion();
    expect(res1.canonicalStateHash).toBe(res2.canonicalStateHash);

    const mLogged = sim1.metrics.getSummary(sim1.engine.getVirtualTimeUs());
    expect(mLogged.completedRequests).toBeGreaterThan(0);
    expect(mLogged.consensus?.clientLoggedReadsAdmitted).toBeGreaterThan(0);
    expect(mLogged.consensus?.staleLocalReadsServed).toBe(0);
    expect(mLogged.consensus?.invariantViolationsTotal).toBe(0);
    // Resilience & consensus summaries coexist without cross-contamination
    expect(mLogged.resilience).toBeDefined();

    const staleReadExp = makeConsensusNodesAndLinks(3, {
      viaAppServer: true,
      withResilience: false,
      readConsistency: "STALE_LOCAL_READ",
      maxVirtualTimeMs: 950
    });
    const staleSim = hydrateExperiment(validateExperiment(staleReadExp).experiment!);
    staleSim.engine.runToCompletion();
    const mStale = staleSim.metrics.getSummary(staleSim.engine.getVirtualTimeUs());
    expect(mStale.consensus?.staleLocalReadsServed).toBeGreaterThan(0);
    expect(mStale.consensus?.clientLoggedReadsAdmitted).toBe(0);
    expect(mStale.consensus?.invariantViolationsTotal).toBe(0);
  });

  it("applies CLOCK_SKEW, DISK_FAILURE, and recorded commands targeting raft_node deterministically", () => {
    const base = makeConsensusNodesAndLinks(3, { maxVirtualTimeMs: 1_200 });
    const withFaults: ExperimentDefinitionV1 = {
      ...base,
      faults: [
        {
          id: "f-clock-1",
          atTimeMs: 150,
          type: "CLOCK_SKEW",
          targetId: "raft-2",
          offsetMs: 40,
          driftPpm: 0
        },
        {
          id: "f-disk-fail",
          atTimeMs: 250,
          type: "DISK_FAILURE",
          targetId: "raft-3",
          mode: "FAIL_WRITES"
        },
        {
          id: "f-disk-recover",
          atTimeMs: 450,
          type: "DISK_RECOVER",
          targetId: "raft-3"
        }
      ],
      recordedCommands: [
        {
          atTimeUs: msToUs(600),
          afterSeq: 0,
          commandSeq: 1,
          action: { kind: "NODE_CRASH", targetId: "raft-1", params: {} }
        },
        {
          atTimeUs: msToUs(760),
          afterSeq: 0,
          commandSeq: 2,
          action: { kind: "NODE_RECOVER", targetId: "raft-1", params: {} }
        }
      ]
    };

    const validated = validateExperiment(withFaults);
    expect(validated.valid).toBe(true);

    const simA = hydrateExperiment(validated.experiment!);
    const simB = hydrateExperiment(validated.experiment!);
    const outA = simA.engine.runToCompletion();
    const outB = simB.engine.runToCompletion();

    expect(outA.canonicalStateHash).toBe(outB.canonicalStateHash);
    const metricsA = simA.metrics.getSummary(simA.engine.getVirtualTimeUs());
    expect(metricsA.consensus?.diskIoErrors).toBeGreaterThan(0);
    expect(metricsA.consensus?.invariantViolationsTotal).toBe(0);
  });

  it("preserves legacy 1.0.0, 1.1.0, and 1.2.0 experiment validation and hydration without consensus metrics leakage", () => {
    const legacyV10: ExperimentDefinitionV1 = {
      schemaVersion: EXPERIMENT_SCHEMA_VERSION,
      engineCompatibility: SUPPORTED_ENGINE_COMPATIBILITY,
      metadata: { id: "legacy-1-0", name: "Legacy 1.0" },
      seed: 42,
      termination: { maxVirtualTimeMs: 300, stopWhenIdle: true },
      nodes: [
        {
          id: "client-1",
          kind: "client",
          label: "C1",
          position: { x: 0, y: 0 },
          config: {
            targetId: "app-1",
            arrivalPattern: "finite_batch",
            rateRps: 20,
            maxRequests: 4,
            requestTimeoutMs: 200,
            readRatio: 0.5
          }
        },
        {
          id: "app-1",
          kind: "app_server",
          label: "App1",
          position: { x: 100, y: 0 },
          config: {
            serviceTimeMs: 2,
            maxConcurrency: 4,
            maxQueueDepth: 8,
            downstreamTargetId: "db-1"
          }
        },
        {
          id: "db-1",
          kind: "database",
          label: "DB1",
          position: { x: 200, y: 0 },
          config: { readLatencyMs: 3, writeLatencyMs: 6, maxConnections: 4, maxQueueDepth: 8 }
        }
      ],
      links: [connectedLink("l-1", "client-1", "app-1", 1), connectedLink("l-2", "app-1", "db-1", 1)],
      faults: [],
      recordedCommands: []
    };

    const v11: ExperimentDefinitionV1 = {
      schemaVersion: EXPERIMENT_SCHEMA_VERSION_1_1,
      engineCompatibility: REPLICATION_ENGINE_COMPATIBILITY,
      metadata: { id: "legacy-1-1", name: "Legacy 1.1" },
      seed: 43,
      termination: { maxVirtualTimeMs: 300, stopWhenIdle: true },
      nodes: [
        {
          id: "client-1",
          kind: "client",
          label: "C1",
          position: { x: 0, y: 0 },
          config: {
            targetId: "app-1",
            arrivalPattern: "finite_batch",
            rateRps: 20,
            maxRequests: 4,
            requestTimeoutMs: 200,
            readRatio: 0.5,
            keySpaceSize: 8
          }
        },
        {
          id: "app-1",
          kind: "app_server",
          label: "App1",
          position: { x: 100, y: 0 },
          config: {
            serviceTimeMs: 2,
            maxConcurrency: 4,
            maxQueueDepth: 8,
            downstreamTargetId: "p-1"
          }
        },
        {
          id: "p-1",
          kind: "replicated_primary",
          label: "Primary",
          position: { x: 200, y: 0 },
          config: {
            replicaIds: ["r-1"],
            replicationMode: "ASYNC",
            writeAckPolicy: "LEADER_ONLY",
            standbyAckStage: "APPLIED",
            writeTimeoutBehavior: "RETURN_TIMEOUT_KEEP_LOCAL",
            crashDurabilityMode: "DURABLE_WAL",
            recoveryPolicy: "FIXED_LEADER_LOG_RECONCILE",
            readLatencyMs: 3,
            writeLatencyMs: 6,
            maxConnections: 4,
            maxQueueDepth: 8,
            replicationDelayMs: 3,
            replicationBatchSize: 8,
            catchupIntervalMs: 30
          }
        },
        {
          id: "r-1",
          kind: "replicated_replica",
          label: "Replica",
          position: { x: 400, y: 0 },
          config: {
            primaryId: "p-1",
            applyLatencyMs: 3,
            readLatencyMs: 3,
            maxConnections: 4,
            maxQueueDepth: 8,
            maxOutOfOrderBuffer: 16,
            crashPersistence: "PERSISTENT_KV",
            defaultReadConsistency: "EVENTUAL",
            consistencyViolationBehavior: "SERVE_ANYWAY",
            waitForLsnTimeoutMs: 100
          }
        }
      ],
      links: [
        connectedLink("l-c-a", "client-1", "app-1", 1),
        connectedLink("l-a-p", "app-1", "p-1", 1),
        connectedLink("l-p-r", "p-1", "r-1", 2)
      ],
      faults: [],
      recordedCommands: []
    };

    const v12: ExperimentDefinitionV1 = {
      schemaVersion: EXPERIMENT_SCHEMA_VERSION_1_2,
      engineCompatibility: RESILIENCE_ENGINE_COMPATIBILITY,
      metadata: { id: "legacy-1-2", name: "Legacy 1.2" },
      seed: 44,
      termination: { maxVirtualTimeMs: 300, stopWhenIdle: true },
      nodes: [
        {
          id: "client-1",
          kind: "client",
          label: "C1",
          position: { x: 0, y: 0 },
          config: {
            targetId: "app-1",
            arrivalPattern: "finite_batch",
            rateRps: 20,
            maxRequests: 4,
            requestTimeoutMs: 200,
            readRatio: 0,
            attachIdempotencyKey: true
          }
        },
        {
          id: "app-1",
          kind: "app_server",
          label: "App1",
          position: { x: 100, y: 0 },
          config: {
            serviceTimeMs: 2,
            maxConcurrency: 4,
            maxQueueDepth: 8,
            downstreamTargetId: "db-1"
          }
        },
        {
          id: "db-1",
          kind: "database",
          label: "DB1",
          position: { x: 200, y: 0 },
          config: {
            readLatencyMs: 3,
            writeLatencyMs: 6,
            maxConnections: 4,
            maxQueueDepth: 8,
            idempotency: { enabled: true, maxEntries: 64, ttlMs: 1000 }
          }
        }
      ],
      links: [connectedLink("l-1", "client-1", "app-1", 1), connectedLink("l-2", "app-1", "db-1", 1)],
      faults: [],
      recordedCommands: []
    };

    for (const def of [legacyV10, v11, v12]) {
      expect(hasConsensusFeatures(def)).toBe(false);
      const val = validateExperiment(def);
      expect(val.valid).toBe(true);
      const sim = hydrateExperiment(val.experiment!);
      sim.engine.runToCompletion();
      const summary = sim.metrics.getSummary(sim.engine.getVirtualTimeUs());
      expect(summary.consensus).toBeUndefined();
    }
  });
});
