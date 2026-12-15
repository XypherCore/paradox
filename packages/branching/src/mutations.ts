import {
  ApplicationServerComponent,
  BidirectionalNetworkLinkComponent,
  ClientWorkloadComponent,
  DatabaseComponent,
  LoadBalancerComponent,
  MessageQueueComponent
} from "@paradox/components";
import { ParadoxError, deepCloneJson, msToUs, type SimTimeUs } from "@paradox/core";
import {
  FAULT_SCHEDULER_ID,
  FaultSchedulerComponent,
  type FaultDirection,
  type ScheduledFault
} from "@paradox/faults";
import {
  RaftNodeComponent,
  ReplicatedPrimaryComponent,
  ReplicatedReplicaComponent
} from "@paradox/protocols";
import type { RetryPolicyConfig } from "@paradox/resilience";
import {
  CONSENSUS_ENGINE_COMPATIBILITY,
  EXPERIMENT_SCHEMA_VERSION_1_1,
  EXPERIMENT_SCHEMA_VERSION_1_2,
  EXPERIMENT_SCHEMA_VERSION_1_3,
  REPLICATION_ENGINE_COMPATIBILITY,
  RESILIENCE_ENGINE_COMPATIBILITY,
  createNodeComponent,
  hasConsensusFeatures,
  hasReplicationFeatures,
  hasResilienceFeatures,
  validateExperiment,
  type ExperimentDefinitionV1,
  type ExperimentLink,
  type ExperimentScheduledFault,
  type HydratedSimulation
} from "@paradox/schema";
import { BRANCHING_LIMITS, type BranchMutation, type BranchMutationRecord } from "./types.js";

function toScheduledFault(fault: ExperimentScheduledFault): ScheduledFault {
  switch (fault.type) {
    case "NODE_CRASH":
      return { id: fault.id, atTimeMs: fault.atTimeMs, type: "NODE_CRASH", targetId: fault.targetId };
    case "NODE_RECOVER":
      return { id: fault.id, atTimeMs: fault.atTimeMs, type: "NODE_RECOVER", targetId: fault.targetId };
    case "CLOCK_SKEW":
      return {
        id: fault.id,
        atTimeMs: fault.atTimeMs,
        type: "CLOCK_SKEW",
        targetId: fault.targetId,
        offsetMs: fault.offsetMs,
        ...(fault.driftPpm !== undefined ? { driftPpm: fault.driftPpm } : {}),
        ...(fault.durationMs !== undefined ? { durationMs: fault.durationMs } : {})
      };
    case "CLOCK_SKEW_RESET":
      return { id: fault.id, atTimeMs: fault.atTimeMs, type: "CLOCK_SKEW_RESET", targetId: fault.targetId };
    case "DISK_SLOW_IO":
      return {
        id: fault.id,
        atTimeMs: fault.atTimeMs,
        type: "DISK_SLOW_IO",
        targetId: fault.targetId,
        addedLatencyMs: fault.addedLatencyMs,
        ...(fault.jitterMs !== undefined ? { jitterMs: fault.jitterMs } : {}),
        ...(fault.ioScope !== undefined ? { ioScope: fault.ioScope } : {}),
        ...(fault.durationMs !== undefined ? { durationMs: fault.durationMs } : {})
      };
    case "DISK_SLOW_IO_RESTORE":
      return { id: fault.id, atTimeMs: fault.atTimeMs, type: "DISK_SLOW_IO_RESTORE", targetId: fault.targetId };
    case "DISK_FAILURE":
      return {
        id: fault.id,
        atTimeMs: fault.atTimeMs,
        type: "DISK_FAILURE",
        targetId: fault.targetId,
        ...(fault.mode !== undefined ? { mode: fault.mode } : {}),
        ...(fault.durationMs !== undefined ? { durationMs: fault.durationMs } : {})
      };
    case "DISK_RECOVER":
      return { id: fault.id, atTimeMs: fault.atTimeMs, type: "DISK_RECOVER", targetId: fault.targetId };
    case "LINK_DISCONNECT":
      return {
        id: fault.id,
        atTimeMs: fault.atTimeMs,
        type: "LINK_DISCONNECT",
        targetId: fault.targetId,
        ...(fault.direction !== undefined ? { direction: fault.direction } : {})
      };
    case "LINK_RECONNECT":
      return {
        id: fault.id,
        atTimeMs: fault.atTimeMs,
        type: "LINK_RECONNECT",
        targetId: fault.targetId,
        ...(fault.direction !== undefined ? { direction: fault.direction } : {})
      };
    case "LINK_LATENCY_SPIKE":
      return {
        id: fault.id,
        atTimeMs: fault.atTimeMs,
        type: "LINK_LATENCY_SPIKE",
        targetId: fault.targetId,
        ...(fault.direction !== undefined ? { direction: fault.direction } : {}),
        addedLatencyMs: fault.addedLatencyMs,
        ...(fault.durationMs !== undefined ? { durationMs: fault.durationMs } : {})
      };
    case "LINK_PACKET_LOSS":
      return {
        id: fault.id,
        atTimeMs: fault.atTimeMs,
        type: "LINK_PACKET_LOSS",
        targetId: fault.targetId,
        ...(fault.direction !== undefined ? { direction: fault.direction } : {}),
        packetLossRate: fault.packetLossRate,
        ...(fault.durationMs !== undefined ? { durationMs: fault.durationMs } : {})
      };
  }
}

function summarizeMutation(mutation: BranchMutation): string {
  switch (mutation.kind) {
    case "UPDATE_NODE_CAPACITY": {
      const parts: string[] = [];
      if (mutation.maxConcurrency !== undefined) parts.push(`concurrency=${String(mutation.maxConcurrency)}`);
      if (mutation.maxConnections !== undefined) parts.push(`connections=${String(mutation.maxConnections)}`);
      if (mutation.maxQueueDepth !== undefined) parts.push(`queue=${String(mutation.maxQueueDepth)}`);
      return `${mutation.targetId}: ${parts.join(", ") || "capacity updated"}`;
    }
    case "UPDATE_NODE_PROCESSING":
      return `${mutation.targetId}: updated processing/latency parameters`;
    case "UPDATE_LB_CONFIG":
      return `${mutation.targetId}: updated targets/health checks`;
    case "UPDATE_WORKLOAD_CONFIG":
      return `${mutation.targetId}: updated workload traffic/timeouts`;
    case "UPDATE_LINK_PARAMS":
      return `${mutation.targetId} (${mutation.direction}): updated link parameters`;
    case "ADD_FUTURE_FAULT":
      return `Schedule ${mutation.fault.type} on ${mutation.fault.targetId} @ ${String(mutation.fault.atTimeMs)}ms`;
    case "REMOVE_FUTURE_FAULT":
      return `Remove future fault ${mutation.faultId}`;
    case "MODIFY_FUTURE_FAULT":
      return `Modify fault ${mutation.faultId} -> ${mutation.fault.type} @ ${String(mutation.fault.atTimeMs)}ms`;
    case "ADD_NODE":
      return `Add ${mutation.node.kind} "${mutation.node.id}"`;
    case "ADD_LINK":
      return `Add link "${mutation.link.id}" (${mutation.link.sourceId} <-> ${mutation.link.targetId})`;
    case "REMOVE_NODE":
      return `Remove node "${mutation.targetId}"`;
    case "REMOVE_LINK":
      return `Remove link "${mutation.targetId}"`;
    case "UPDATE_REPLICATION_POLICY":
      return `${mutation.targetId}: updated replication policy`;
    case "UPDATE_READ_CONSISTENCY":
      return `${mutation.targetId}: updated read consistency / routing`;
    case "UPDATE_RETRY_POLICY":
      return `${mutation.targetId}: updated retry policy`;
    case "UPDATE_CIRCUIT_BREAKER":
      return `${mutation.targetId}: updated circuit breaker policy`;
    case "UPDATE_RATE_LIMITER":
      return `${mutation.targetId}: updated ingress rate limiter`;
    case "UPDATE_QUEUE_CONFIG":
      return `${mutation.targetId}: updated message queue configuration`;
    case "UPDATE_IDEMPOTENCY_POLICY":
      return `${mutation.targetId}: updated idempotency cache policy`;
    case "UPDATE_CONSENSUS_CONFIG":
      return `${mutation.targetId}: updated consensus parameters${mutation.applyToCluster ? " (cluster)" : ""}`;
  }
}

function toMutableRetryConfig(policy: RetryPolicyConfig) {
  const { retryableFailureReasons, retryBudget, ...rest } = deepCloneJson(policy);
  return {
    ...rest,
    ...(retryableFailureReasons !== undefined ? { retryableFailureReasons: [...retryableFailureReasons] } : {}),
    ...(retryBudget !== undefined ? { retryBudget: { ...retryBudget } } : {})
  };
}

function patchLinkDirectionConfig(
  dir: ExperimentLink["forward"],
  mutation: Extract<BranchMutation, { kind: "UPDATE_LINK_PARAMS" }>
): ExperimentLink["forward"] {
  return {
    baseLatencyMs: mutation.baseLatencyMs ?? dir.baseLatencyMs,
    jitterMs: mutation.jitterMs ?? dir.jitterMs,
    packetLossRate: mutation.packetLossRate ?? dir.packetLossRate,
    connectivity: mutation.connectivity ?? dir.connectivity,
    preserveFifoOrder: mutation.preserveFifoOrder ?? dir.preserveFifoOrder
  };
}

function mutateEffectiveConfigOnly(
  baseConfig: ExperimentDefinitionV1,
  mutations: readonly BranchMutation[],
  nowVirtualTimeUs: SimTimeUs,
  scheduler: FaultSchedulerComponent | undefined
): ExperimentDefinitionV1 {
  const projected = deepCloneJson(baseConfig);
  const nodes = [...projected.nodes];
  const links = [...projected.links];
  let faults = [...projected.faults];

  for (const mutation of mutations) {
    switch (mutation.kind) {
      case "UPDATE_NODE_CAPACITY": {
        const idx = nodes.findIndex((n) => n.id === mutation.targetId);
        if (idx === -1) {
          throw new ParadoxError("INVALID_BRANCH_MUTATION", `Target node "${mutation.targetId}" not found`);
        }
        const node = nodes[idx]!;
        if (node.kind === "app_server") {
          if (mutation.maxConnections !== undefined) {
            throw new ParadoxError(
              "INVALID_BRANCH_MUTATION",
              `Application server "${mutation.targetId}" does not support maxConnections`
            );
          }
          nodes[idx] = {
            ...node,
            config: {
              ...node.config,
              ...(mutation.maxConcurrency !== undefined ? { maxConcurrency: mutation.maxConcurrency } : {}),
              ...(mutation.maxQueueDepth !== undefined ? { maxQueueDepth: mutation.maxQueueDepth } : {})
            }
          };
        } else if (node.kind === "database") {
          if (mutation.maxConcurrency !== undefined) {
            throw new ParadoxError(
              "INVALID_BRANCH_MUTATION",
              `Database "${mutation.targetId}" does not support maxConcurrency`
            );
          }
          nodes[idx] = {
            ...node,
            config: {
              ...node.config,
              ...(mutation.maxConnections !== undefined ? { maxConnections: mutation.maxConnections } : {}),
              ...(mutation.maxQueueDepth !== undefined ? { maxQueueDepth: mutation.maxQueueDepth } : {})
            }
          };
        } else {
          throw new ParadoxError(
            "INVALID_BRANCH_MUTATION",
            `Node "${mutation.targetId}" of kind "${node.kind}" does not support capacity mutations`
          );
        }
        break;
      }

      case "UPDATE_NODE_PROCESSING": {
        const idx = nodes.findIndex((n) => n.id === mutation.targetId);
        if (idx === -1) {
          throw new ParadoxError("INVALID_BRANCH_MUTATION", `Target node "${mutation.targetId}" not found`);
        }
        const node = nodes[idx]!;
        if (node.kind === "app_server") {
          const nextCfg = { ...node.config };
          if (mutation.serviceTimeMs !== undefined) nextCfg.serviceTimeMs = mutation.serviceTimeMs;
          if (mutation.serviceJitterMs !== undefined) nextCfg.serviceJitterMs = mutation.serviceJitterMs;
          if (mutation.clearDownstreamTarget === true) {
            delete nextCfg.downstreamTargetId;
            delete nextCfg.downstreamTimeoutMs;
          } else {
            if ("downstreamTargetId" in mutation) {
              if (mutation.downstreamTargetId === undefined) delete nextCfg.downstreamTargetId;
              else nextCfg.downstreamTargetId = mutation.downstreamTargetId;
            }
            if ("downstreamTimeoutMs" in mutation) {
              if (mutation.downstreamTimeoutMs === undefined) delete nextCfg.downstreamTimeoutMs;
              else nextCfg.downstreamTimeoutMs = mutation.downstreamTimeoutMs;
            }
          }
          nodes[idx] = { ...node, config: nextCfg };
        } else if (node.kind === "database") {
          const nextCfg = { ...node.config };
          if (mutation.readLatencyMs !== undefined) nextCfg.readLatencyMs = mutation.readLatencyMs;
          if (mutation.writeLatencyMs !== undefined) nextCfg.writeLatencyMs = mutation.writeLatencyMs;
          if (mutation.latencyJitterMs !== undefined) nextCfg.latencyJitterMs = mutation.latencyJitterMs;
          nodes[idx] = { ...node, config: nextCfg };
        } else {
          throw new ParadoxError(
            "INVALID_BRANCH_MUTATION",
            `Node "${mutation.targetId}" of kind "${node.kind}" does not support processing mutations`
          );
        }
        break;
      }

      case "UPDATE_LB_CONFIG": {
        const idx = nodes.findIndex((n) => n.id === mutation.targetId);
        if (idx === -1) {
          throw new ParadoxError("INVALID_BRANCH_MUTATION", `Load balancer "${mutation.targetId}" not found`);
        }
        const node = nodes[idx]!;
        if (node.kind !== "load_balancer") {
          throw new ParadoxError(
            "INVALID_BRANCH_MUTATION",
            `Node "${mutation.targetId}" is "${node.kind}", expected "load_balancer"`
          );
        }
        nodes[idx] = {
          ...node,
          config: {
            ...node.config,
            ...(mutation.targets !== undefined ? { targets: [...mutation.targets] } : {}),
            ...(mutation.healthCheck !== undefined ? { healthCheck: deepCloneJson(mutation.healthCheck) } : {})
          }
        };
        break;
      }

      case "UPDATE_WORKLOAD_CONFIG": {
        const idx = nodes.findIndex((n) => n.id === mutation.targetId);
        if (idx === -1) {
          throw new ParadoxError("INVALID_BRANCH_MUTATION", `Client "${mutation.targetId}" not found`);
        }
        const node = nodes[idx]!;
        if (node.kind !== "client") {
          throw new ParadoxError(
            "INVALID_BRANCH_MUTATION",
            `Node "${mutation.targetId}" is "${node.kind}", expected "client"`
          );
        }
        nodes[idx] = {
          ...node,
          config: {
            ...node.config,
            ...(mutation.arrivalPattern !== undefined ? { arrivalPattern: mutation.arrivalPattern } : {}),
            ...(mutation.rateRps !== undefined ? { rateRps: mutation.rateRps } : {}),
            ...(mutation.burstConfig !== undefined ? { burstConfig: deepCloneJson(mutation.burstConfig) } : {}),
            ...(mutation.maxRequests !== undefined ? { maxRequests: mutation.maxRequests } : {}),
            ...(mutation.requestTimeoutMs !== undefined ? { requestTimeoutMs: mutation.requestTimeoutMs } : {}),
            ...(mutation.readRatio !== undefined ? { readRatio: mutation.readRatio } : {})
          }
        };
        break;
      }

      case "UPDATE_LINK_PARAMS": {
        const idx = links.findIndex((l) => l.id === mutation.targetId);
        if (idx === -1) {
          throw new ParadoxError("INVALID_BRANCH_MUTATION", `Link "${mutation.targetId}" not found`);
        }
        const link = links[idx]!;
        const dir: FaultDirection = mutation.direction;
        links[idx] = {
          ...link,
          forward: dir === "BOTH" || dir === "FORWARD" ? patchLinkDirectionConfig(link.forward, mutation) : link.forward,
          reverse: dir === "BOTH" || dir === "REVERSE" ? patchLinkDirectionConfig(link.reverse, mutation) : link.reverse
        };
        break;
      }

      case "ADD_FUTURE_FAULT": {
        const atUs = msToUs(mutation.fault.atTimeMs);
        if (atUs < nowVirtualTimeUs) {
          throw new ParadoxError(
            "PAST_MUTATION_REJECTED",
            `Cannot add fault "${mutation.fault.id}" at ${String(mutation.fault.atTimeMs)}ms before current fork virtual time`
          );
        }
        if (faults.some((f) => f.id === mutation.fault.id)) {
          throw new ParadoxError("INVALID_BRANCH_MUTATION", `Duplicate fault id "${mutation.fault.id}"`);
        }
        faults.push(deepCloneJson(mutation.fault));
        break;
      }

      case "REMOVE_FUTURE_FAULT": {
        const idx = faults.findIndex((f) => f.id === mutation.faultId);
        if (idx === -1) {
          throw new ParadoxError("INVALID_BRANCH_MUTATION", `Scheduled fault "${mutation.faultId}" not found`);
        }
        const existing = faults[idx]!;
        if (scheduler?.hasFired(mutation.faultId) || msToUs(existing.atTimeMs) < nowVirtualTimeUs) {
          throw new ParadoxError(
            "PAST_MUTATION_REJECTED",
            `Cannot remove fault "${mutation.faultId}" because it already fired or predates fork time`
          );
        }
        faults.splice(idx, 1);
        break;
      }

      case "MODIFY_FUTURE_FAULT": {
        const idx = faults.findIndex((f) => f.id === mutation.faultId);
        if (idx === -1) {
          throw new ParadoxError("INVALID_BRANCH_MUTATION", `Scheduled fault "${mutation.faultId}" not found`);
        }
        const existing = faults[idx]!;
        if (scheduler?.hasFired(mutation.faultId) || msToUs(existing.atTimeMs) < nowVirtualTimeUs) {
          throw new ParadoxError(
            "PAST_MUTATION_REJECTED",
            `Cannot modify fault "${mutation.faultId}" because it already fired or predates fork time`
          );
        }
        if (msToUs(mutation.fault.atTimeMs) < nowVirtualTimeUs) {
          throw new ParadoxError(
            "PAST_MUTATION_REJECTED",
            `Modified fault "${mutation.fault.id}" timestamp (${String(mutation.fault.atTimeMs)}ms) predates fork time`
          );
        }
        if (mutation.fault.id !== mutation.faultId && faults.some((f) => f.id === mutation.fault.id)) {
          throw new ParadoxError("INVALID_BRANCH_MUTATION", `Duplicate fault id "${mutation.fault.id}"`);
        }
        faults[idx] = deepCloneJson(mutation.fault);
        break;
      }

      case "ADD_NODE": {
        if (mutation.node.kind === "raft_node") {
          throw new ParadoxError(
            "INVALID_BRANCH_MUTATION",
            `DYNAMIC_MEMBERSHIP_OUT_OF_SCOPE: Cannot dynamically add Raft node "${mutation.node.id}" in v0.5.0 fixed-membership consensus`
          );
        }
        if (nodes.some((n) => n.id === mutation.node.id)) {
          throw new ParadoxError("INVALID_BRANCH_MUTATION", `Duplicate node id "${mutation.node.id}"`);
        }
        nodes.push(deepCloneJson(mutation.node));
        if (mutation.node.kind === "replicated_replica") {
          const targetPrimaryId = mutation.node.config.primaryId;
          const primaryIdx = nodes.findIndex(
            (n) => n.kind === "replicated_primary" && n.id === targetPrimaryId
          );
          if (primaryIdx !== -1) {
            const pNode = nodes[primaryIdx]!;
            if (pNode.kind === "replicated_primary" && !pNode.config.replicaIds.includes(mutation.node.id)) {
              const nextReplicas = [...pNode.config.replicaIds, mutation.node.id];
              const nextCfg = {
                ...pNode.config,
                replicaIds: nextReplicas
              };
              if (nextCfg.replicationMode === "SYNC_ALL" && nextCfg.requiredSyncReplicas !== undefined) {
                nextCfg.requiredSyncReplicas = nextReplicas.length;
              }
              nodes[primaryIdx] = { ...pNode, config: nextCfg };
            }
          }
        }
        break;
      }

      case "ADD_LINK": {
        if (links.some((l) => l.id === mutation.link.id)) {
          throw new ParadoxError("INVALID_BRANCH_MUTATION", `Duplicate link id "${mutation.link.id}"`);
        }
        links.push(deepCloneJson(mutation.link));
        break;
      }

      case "REMOVE_NODE": {
        const idx = nodes.findIndex((n) => n.id === mutation.targetId);
        if (idx === -1) {
          throw new ParadoxError("INVALID_BRANCH_MUTATION", `Node "${mutation.targetId}" not found`);
        }
        const removedNode = nodes[idx]!;
        if (removedNode.kind === "raft_node") {
          throw new ParadoxError(
            "INVALID_BRANCH_MUTATION",
            `DYNAMIC_MEMBERSHIP_OUT_OF_SCOPE: Cannot dynamically remove Raft node "${mutation.targetId}" in v0.5.0 fixed-membership consensus`
          );
        }
        nodes.splice(idx, 1);
        for (let nIdx = 0; nIdx < nodes.length; nIdx++) {
          const candidate = nodes[nIdx]!;
          if (candidate.kind === "load_balancer" && candidate.config.targets.includes(mutation.targetId)) {
            nodes[nIdx] = {
              ...candidate,
              config: {
                ...candidate.config,
                targets: candidate.config.targets.filter((t) => t !== mutation.targetId)
              }
            };
          }
        }
        if (removedNode.kind === "replicated_replica") {
          for (let nIdx = 0; nIdx < nodes.length; nIdx++) {
            const candidate = nodes[nIdx]!;
            if (candidate.kind === "replicated_primary" && candidate.config.replicaIds.includes(mutation.targetId)) {
              const nextReplicas = candidate.config.replicaIds.filter((r) => r !== mutation.targetId);
              const nextCfg = { ...candidate.config, replicaIds: nextReplicas };
              if (nextCfg.replicationMode === "SYNC_ALL" && nextCfg.requiredSyncReplicas !== undefined) {
                nextCfg.requiredSyncReplicas = nextReplicas.length;
              } else if (
                nextCfg.requiredSyncReplicas !== undefined &&
                nextCfg.requiredSyncReplicas > nextReplicas.length
              ) {
                nextCfg.requiredSyncReplicas = nextReplicas.length;
              }
              nodes[nIdx] = { ...candidate, config: nextCfg };
            } else if (
              candidate.kind === "app_server" &&
              candidate.config.downstreamReadTargets?.includes(mutation.targetId)
            ) {
              const nextTargets = candidate.config.downstreamReadTargets.filter((t) => t !== mutation.targetId);
              const nextCfg = { ...candidate.config };
              if (nextTargets.length > 0) {
                nextCfg.downstreamReadTargets = nextTargets;
              } else {
                delete nextCfg.downstreamReadTargets;
              }
              nodes[nIdx] = { ...candidate, config: nextCfg };
            }
          }
        }
        if (
          removedNode.kind === "app_server" ||
          removedNode.kind === "database" ||
          removedNode.kind === "replicated_primary"
        ) {
          for (let nIdx = 0; nIdx < nodes.length; nIdx++) {
            const candidate = nodes[nIdx]!;
            if (candidate.kind === "message_queue" && candidate.config.consumerIds.includes(mutation.targetId)) {
              const nextConsumers = candidate.config.consumerIds.filter((c) => c !== mutation.targetId);
              nodes[nIdx] = {
                ...candidate,
                config: {
                  ...candidate.config,
                  consumerIds: nextConsumers
                }
              };
            }
          }
        }
        // Strip future un-fired faults referencing the removed node from effectiveConfig; past faults already fired stay historical.
        faults = faults.filter(
          (f) => f.targetId !== mutation.targetId || Boolean(scheduler?.hasFired(f.id)) || msToUs(f.atTimeMs) < nowVirtualTimeUs
        );
        break;
      }

      case "REMOVE_LINK": {
        const idx = links.findIndex((l) => l.id === mutation.targetId);
        if (idx === -1) {
          throw new ParadoxError("INVALID_BRANCH_MUTATION", `Link "${mutation.targetId}" not found`);
        }
        const link = links[idx]!;
        const sourceNode = nodes.find((n) => n.id === link.sourceId);
        const targetNode = nodes.find((n) => n.id === link.targetId);
        if (sourceNode?.kind === "raft_node" && targetNode?.kind === "raft_node") {
          throw new ParadoxError(
            "INVALID_BRANCH_MUTATION",
            `DYNAMIC_MEMBERSHIP_OUT_OF_SCOPE: Cannot remove consensus peer link "${mutation.targetId}" (${link.sourceId} <-> ${link.targetId}); use link disconnect/partition faults instead`
          );
        }
        links.splice(idx, 1);
        faults = faults.filter(
          (f) => f.targetId !== mutation.targetId || Boolean(scheduler?.hasFired(f.id)) || msToUs(f.atTimeMs) < nowVirtualTimeUs
        );
        break;
      }

      case "UPDATE_REPLICATION_POLICY": {
        const idx = nodes.findIndex((n) => n.id === mutation.targetId);
        if (idx === -1) {
          throw new ParadoxError("INVALID_BRANCH_MUTATION", `Target node "${mutation.targetId}" not found`);
        }
        const node = nodes[idx]!;
        if (node.kind !== "replicated_primary") {
          throw new ParadoxError(
            "INVALID_BRANCH_MUTATION",
            `Node "${mutation.targetId}" is "${node.kind}", expected "replicated_primary"`
          );
        }
        const nextCfg = { ...node.config };
        if (mutation.replicationMode !== undefined) nextCfg.replicationMode = mutation.replicationMode;
        if (mutation.writeAckPolicy !== undefined) nextCfg.writeAckPolicy = mutation.writeAckPolicy;
        if (mutation.standbyAckStage !== undefined) nextCfg.standbyAckStage = mutation.standbyAckStage;
        if (mutation.writeAckTimeoutMs !== undefined) nextCfg.writeAckTimeoutMs = mutation.writeAckTimeoutMs;
        if (mutation.replicationDelayMs !== undefined) nextCfg.replicationDelayMs = mutation.replicationDelayMs;
        if (mutation.requiredSyncReplicas !== undefined) {
          nextCfg.requiredSyncReplicas = mutation.requiredSyncReplicas;
        } else if (nextCfg.replicationMode === "ASYNC") {
          delete nextCfg.requiredSyncReplicas;
        } else if (nextCfg.replicationMode === "SYNC_ALL") {
          nextCfg.requiredSyncReplicas = nextCfg.replicaIds.length;
        } else if (nextCfg.replicationMode === "SEMI_SYNC" && nextCfg.requiredSyncReplicas === undefined) {
          nextCfg.requiredSyncReplicas = Math.min(1, nextCfg.replicaIds.length);
        }
        nodes[idx] = { ...node, config: nextCfg };
        break;
      }

      case "UPDATE_READ_CONSISTENCY": {
        const idx = nodes.findIndex((n) => n.id === mutation.targetId);
        if (idx === -1) {
          throw new ParadoxError("INVALID_BRANCH_MUTATION", `Target node "${mutation.targetId}" not found`);
        }
        const node = nodes[idx]!;
        if (node.kind === "replicated_replica") {
          if (
            mutation.operationConsistency !== undefined ||
            mutation.readRoutingPolicy !== undefined ||
            mutation.downstreamWriteTargetId !== undefined ||
            mutation.downstreamReadTargets !== undefined
          ) {
            throw new ParadoxError(
              "INVALID_BRANCH_MUTATION",
              `UPDATE_READ_CONSISTENCY for replica "${mutation.targetId}" only accepts defaultReadConsistency and consistencyViolationBehavior`
            );
          }
          const nextCfg = { ...node.config };
          if (mutation.defaultReadConsistency !== undefined) {
            nextCfg.defaultReadConsistency = mutation.defaultReadConsistency;
          }
          if (mutation.consistencyViolationBehavior !== undefined) {
            nextCfg.consistencyViolationBehavior = mutation.consistencyViolationBehavior;
          }
          nodes[idx] = { ...node, config: nextCfg };
        } else if (node.kind === "client") {
          if (
            mutation.defaultReadConsistency !== undefined ||
            mutation.consistencyViolationBehavior !== undefined ||
            mutation.readRoutingPolicy !== undefined ||
            mutation.downstreamWriteTargetId !== undefined ||
            mutation.downstreamReadTargets !== undefined
          ) {
            throw new ParadoxError(
              "INVALID_BRANCH_MUTATION",
              `UPDATE_READ_CONSISTENCY for client "${mutation.targetId}" only accepts operationConsistency`
            );
          }
          const nextCfg = { ...node.config };
          if (mutation.operationConsistency !== undefined) {
            nextCfg.operationConsistency = mutation.operationConsistency;
          }
          nodes[idx] = { ...node, config: nextCfg };
        } else if (node.kind === "app_server") {
          if (
            mutation.defaultReadConsistency !== undefined ||
            mutation.consistencyViolationBehavior !== undefined ||
            mutation.operationConsistency !== undefined
          ) {
            throw new ParadoxError(
              "INVALID_BRANCH_MUTATION",
              `UPDATE_READ_CONSISTENCY for app_server "${mutation.targetId}" only accepts readRoutingPolicy, downstreamWriteTargetId, and downstreamReadTargets`
            );
          }
          const nextCfg = { ...node.config };
          if (mutation.readRoutingPolicy !== undefined) nextCfg.readRoutingPolicy = mutation.readRoutingPolicy;
          if (mutation.downstreamWriteTargetId !== undefined) {
            nextCfg.downstreamWriteTargetId = mutation.downstreamWriteTargetId;
          }
          if (mutation.downstreamReadTargets !== undefined) {
            nextCfg.downstreamReadTargets = [...mutation.downstreamReadTargets];
          }
          nodes[idx] = { ...node, config: nextCfg };
        } else {
          throw new ParadoxError(
            "INVALID_BRANCH_MUTATION",
            `Node "${mutation.targetId}" of kind "${node.kind}" does not support UPDATE_READ_CONSISTENCY`
          );
        }
        break;
      }

      case "UPDATE_RETRY_POLICY": {
        const idx = nodes.findIndex((n) => n.id === mutation.targetId);
        if (idx === -1) {
          throw new ParadoxError("INVALID_BRANCH_MUTATION", `Target node "${mutation.targetId}" not found`);
        }
        const node = nodes[idx]!;
        if (node.kind === "client") {
          if (mutation.downstreamRetryPolicy !== undefined) {
            throw new ParadoxError(
              "INVALID_BRANCH_MUTATION",
              `UPDATE_RETRY_POLICY for client "${mutation.targetId}" accepts retryPolicy and attachIdempotencyKey only`
            );
          }
          const nextCfg = { ...node.config };
          if (mutation.retryPolicy !== undefined) {
            nextCfg.retryPolicy = toMutableRetryConfig(mutation.retryPolicy);
          }
          if (mutation.attachIdempotencyKey !== undefined) {
            nextCfg.attachIdempotencyKey = mutation.attachIdempotencyKey;
          }
          nodes[idx] = { ...node, config: nextCfg };
        } else if (node.kind === "app_server") {
          if (mutation.retryPolicy !== undefined) {
            throw new ParadoxError(
              "INVALID_BRANCH_MUTATION",
              `UPDATE_RETRY_POLICY for app_server "${mutation.targetId}" accepts downstreamRetryPolicy and attachIdempotencyKey only`
            );
          }
          const nextCfg = { ...node.config };
          if (mutation.downstreamRetryPolicy !== undefined) {
            nextCfg.downstreamRetryPolicy = toMutableRetryConfig(mutation.downstreamRetryPolicy);
          }
          if (mutation.attachIdempotencyKey !== undefined) {
            nextCfg.attachIdempotencyKey = mutation.attachIdempotencyKey;
          }
          nodes[idx] = { ...node, config: nextCfg };
        } else {
          throw new ParadoxError(
            "INVALID_BRANCH_MUTATION",
            `Node "${mutation.targetId}" of kind "${node.kind}" does not support UPDATE_RETRY_POLICY`
          );
        }
        break;
      }

      case "UPDATE_CIRCUIT_BREAKER": {
        const idx = nodes.findIndex((n) => n.id === mutation.targetId);
        if (idx === -1) {
          throw new ParadoxError("INVALID_BRANCH_MUTATION", `Target node "${mutation.targetId}" not found`);
        }
        const node = nodes[idx]!;
        if (node.kind === "client") {
          if (mutation.downstreamCircuitBreaker !== undefined) {
            throw new ParadoxError(
              "INVALID_BRANCH_MUTATION",
              `UPDATE_CIRCUIT_BREAKER for client "${mutation.targetId}" accepts circuitBreaker only`
            );
          }
          if (mutation.circuitBreaker === undefined && node.config.circuitBreaker === undefined) {
            throw new ParadoxError(
              "INVALID_BRANCH_MUTATION",
              `Client "${mutation.targetId}" requires circuitBreaker config on UPDATE_CIRCUIT_BREAKER`
            );
          }
          const nextCfg = { ...node.config };
          if (mutation.circuitBreaker !== undefined) {
            nextCfg.circuitBreaker = deepCloneJson(mutation.circuitBreaker);
          }
          nodes[idx] = { ...node, config: nextCfg };
        } else if (node.kind === "app_server") {
          if (mutation.circuitBreaker !== undefined) {
            throw new ParadoxError(
              "INVALID_BRANCH_MUTATION",
              `UPDATE_CIRCUIT_BREAKER for app_server "${mutation.targetId}" accepts downstreamCircuitBreaker only`
            );
          }
          if (
            mutation.downstreamCircuitBreaker === undefined &&
            node.config.downstreamCircuitBreaker === undefined
          ) {
            throw new ParadoxError(
              "INVALID_BRANCH_MUTATION",
              `ApplicationServer "${mutation.targetId}" requires downstreamCircuitBreaker config on UPDATE_CIRCUIT_BREAKER`
            );
          }
          const nextCfg = { ...node.config };
          if (mutation.downstreamCircuitBreaker !== undefined) {
            nextCfg.downstreamCircuitBreaker = deepCloneJson(mutation.downstreamCircuitBreaker);
          }
          nodes[idx] = { ...node, config: nextCfg };
        } else {
          throw new ParadoxError(
            "INVALID_BRANCH_MUTATION",
            `Node "${mutation.targetId}" of kind "${node.kind}" does not support UPDATE_CIRCUIT_BREAKER`
          );
        }
        break;
      }

      case "UPDATE_RATE_LIMITER": {
        const idx = nodes.findIndex((n) => n.id === mutation.targetId);
        if (idx === -1) {
          throw new ParadoxError("INVALID_BRANCH_MUTATION", `Target node "${mutation.targetId}" not found`);
        }
        const node = nodes[idx]!;
        if (
          node.kind === "app_server" ||
          node.kind === "database" ||
          node.kind === "replicated_primary" ||
          node.kind === "message_queue"
        ) {
          nodes[idx] = {
            ...node,
            config: {
              ...node.config,
              rateLimiter: deepCloneJson(mutation.rateLimiter)
            }
          } as ExperimentDefinitionV1["nodes"][number];
        } else {
          throw new ParadoxError(
            "INVALID_BRANCH_MUTATION",
            `Node "${mutation.targetId}" of kind "${node.kind}" does not support UPDATE_RATE_LIMITER`
          );
        }
        break;
      }

      case "UPDATE_QUEUE_CONFIG": {
        const idx = nodes.findIndex((n) => n.id === mutation.targetId);
        if (idx === -1) {
          throw new ParadoxError("INVALID_BRANCH_MUTATION", `Target node "${mutation.targetId}" not found`);
        }
        const node = nodes[idx]!;
        if (node.kind !== "message_queue") {
          throw new ParadoxError(
            "INVALID_BRANCH_MUTATION",
            `Node "${mutation.targetId}" of kind "${node.kind}" does not support UPDATE_QUEUE_CONFIG`
          );
        }
        nodes[idx] = {
          ...node,
          config: {
            ...node.config,
            ...(mutation.maxQueueDepth !== undefined ? { maxQueueDepth: mutation.maxQueueDepth } : {}),
            ...(mutation.maxInFlightDeliveries !== undefined
              ? { maxInFlightDeliveries: mutation.maxInFlightDeliveries }
              : {}),
            ...(mutation.maxDeliveries !== undefined ? { maxDeliveries: mutation.maxDeliveries } : {}),
            ...(mutation.ackTimeoutMs !== undefined ? { ackTimeoutMs: mutation.ackTimeoutMs } : {}),
            ...(mutation.overflowPolicy !== undefined ? { overflowPolicy: mutation.overflowPolicy } : {}),
            ...(mutation.consumerIds !== undefined ? { consumerIds: [...mutation.consumerIds] } : {})
          }
        };
        break;
      }

      case "UPDATE_IDEMPOTENCY_POLICY": {
        const idx = nodes.findIndex((n) => n.id === mutation.targetId);
        if (idx === -1) {
          throw new ParadoxError("INVALID_BRANCH_MUTATION", `Target node "${mutation.targetId}" not found`);
        }
        const node = nodes[idx]!;
        if (
          node.kind === "database" ||
          node.kind === "replicated_primary" ||
          node.kind === "message_queue"
        ) {
          nodes[idx] = {
            ...node,
            config: {
              ...node.config,
              idempotency: deepCloneJson(mutation.idempotency)
            }
          } as ExperimentDefinitionV1["nodes"][number];
        } else {
          throw new ParadoxError(
            "INVALID_BRANCH_MUTATION",
            `Node "${mutation.targetId}" of kind "${node.kind}" does not support UPDATE_IDEMPOTENCY_POLICY`
          );
        }
        break;
      }

      case "UPDATE_CONSENSUS_CONFIG": {
        const idx = nodes.findIndex((n) => n.id === mutation.targetId);
        if (idx === -1) {
          throw new ParadoxError("INVALID_BRANCH_MUTATION", `Target node "${mutation.targetId}" not found`);
        }
        const node = nodes[idx]!;
        if (node.kind !== "raft_node") {
          throw new ParadoxError(
            "INVALID_BRANCH_MUTATION",
            `Node "${mutation.targetId}" is "${node.kind}", expected "raft_node"`
          );
        }
        const targetIndices: number[] = [];
        if (mutation.applyToCluster) {
          for (let nIdx = 0; nIdx < nodes.length; nIdx++) {
            const candidate = nodes[nIdx]!;
            if (candidate.kind === "raft_node" && candidate.config.clusterId === node.config.clusterId) {
              targetIndices.push(nIdx);
            }
          }
        } else {
          targetIndices.push(idx);
        }
        for (const tIdx of targetIndices) {
          const raftNode = nodes[tIdx]!;
          if (raftNode.kind !== "raft_node") {
            continue;
          }
          const nextCfg = { ...raftNode.config };
          if (mutation.readConsistency !== undefined) nextCfg.readConsistency = mutation.readConsistency;
          if (mutation.heartbeatIntervalMs !== undefined) {
            nextCfg.heartbeatIntervalMs = mutation.heartbeatIntervalMs;
          }
          if (mutation.electionTimeoutMinMs !== undefined) {
            nextCfg.electionTimeoutMinMs = mutation.electionTimeoutMinMs;
          }
          if (mutation.electionTimeoutMaxMs !== undefined) {
            nextCfg.electionTimeoutMaxMs = mutation.electionTimeoutMaxMs;
          }
          if (mutation.diskFlushLatencyMs !== undefined) {
            nextCfg.diskFlushLatencyMs = mutation.diskFlushLatencyMs;
          }
          nodes[tIdx] = { ...raftNode, config: nextCfg };
        }
        break;
      }
    }
  }

  const nextDraft: ExperimentDefinitionV1 = {
    ...projected,
    nodes,
    links,
    faults
  };
  if (hasConsensusFeatures(nextDraft) && nextDraft.schemaVersion !== EXPERIMENT_SCHEMA_VERSION_1_3) {
    return {
      ...nextDraft,
      schemaVersion: EXPERIMENT_SCHEMA_VERSION_1_3,
      engineCompatibility: CONSENSUS_ENGINE_COMPATIBILITY
    };
  }
  if (
    hasResilienceFeatures(nextDraft) &&
    nextDraft.schemaVersion !== EXPERIMENT_SCHEMA_VERSION_1_2 &&
    nextDraft.schemaVersion !== EXPERIMENT_SCHEMA_VERSION_1_3
  ) {
    return {
      ...nextDraft,
      schemaVersion: EXPERIMENT_SCHEMA_VERSION_1_2,
      engineCompatibility: RESILIENCE_ENGINE_COMPATIBILITY
    };
  }
  if (
    hasReplicationFeatures(nextDraft) &&
    nextDraft.schemaVersion !== EXPERIMENT_SCHEMA_VERSION_1_1 &&
    nextDraft.schemaVersion !== EXPERIMENT_SCHEMA_VERSION_1_2 &&
    nextDraft.schemaVersion !== EXPERIMENT_SCHEMA_VERSION_1_3
  ) {
    return {
      ...nextDraft,
      schemaVersion: EXPERIMENT_SCHEMA_VERSION_1_1,
      engineCompatibility: REPLICATION_ENGINE_COMPATIBILITY
    };
  }
  return nextDraft;
}

/**
 * Projects allowlisted BranchMutation items onto an ExperimentDefinitionV1 from t=0 and re-validates cleanly.
 */
export function projectExperimentWithMutations(
  experiment: ExperimentDefinitionV1,
  mutations: readonly BranchMutation[]
): ExperimentDefinitionV1 {
  if (mutations.length > BRANCHING_LIMITS.maxMutationsPerBatch) {
    throw new ParadoxError(
      "INVALID_BRANCH_MUTATION",
      `Mutation batch exceeds maxMutationsPerBatch (${String(BRANCHING_LIMITS.maxMutationsPerBatch)})`
    );
  }
  const projectedRaw = mutateEffectiveConfigOnly(
    deepCloneJson(experiment),
    mutations,
    0 as SimTimeUs,
    undefined
  );
  const validation = validateExperiment(projectedRaw);
  if (!validation.valid || !validation.experiment) {
    const first = validation.issues.find((i) => i.severity === "error");
    throw new ParadoxError(
      "INVALID_BRANCH_MUTATION",
      `Invalid post-mutation experiment topology: ${first?.message ?? "schema check failed"}`,
      { issues: validation.issues }
    );
  }
  return validation.experiment;
}

/**
 * Validates and applies an ordered allowlisted BranchMutation batch atomically onto a restored HydratedSimulation.
 * Mutates live simulation state only after full schema & topology validation succeeds cleanly.
 */
export function applyBranchMutationBatch(input: {
  readonly sim: HydratedSimulation;
  readonly effectiveConfig: ExperimentDefinitionV1;
  readonly mutations: readonly BranchMutation[];
  readonly startingMutationSeq: number;
}): {
  readonly effectiveConfig: ExperimentDefinitionV1;
  readonly appliedRecords: readonly BranchMutationRecord[];
} {
  if (input.mutations.length > BRANCHING_LIMITS.maxMutationsPerBatch) {
    throw new ParadoxError(
      "INVALID_BRANCH_MUTATION",
      `Mutation batch exceeds maxMutationsPerBatch (${String(BRANCHING_LIMITS.maxMutationsPerBatch)})`
    );
  }

  const scheduler = input.sim.engine.getComponent(FAULT_SCHEDULER_ID);
  const faultScheduler = scheduler instanceof FaultSchedulerComponent ? scheduler : undefined;
  const virtualTimeUs = input.sim.engine.getVirtualTimeUs();

  const projectedRaw = mutateEffectiveConfigOnly(
    input.effectiveConfig,
    input.mutations,
    virtualTimeUs,
    faultScheduler
  );

  // Validate projected effectiveConfig topology while ignoring historical faults whose target was legitimately removed after firing.
  const currentTargetIds = new Set<string>([
    ...projectedRaw.nodes.map((n) => n.id),
    ...projectedRaw.links.map((l) => l.id)
  ]);
  const activeProjectedForValidation: ExperimentDefinitionV1 = {
    ...projectedRaw,
    faults: projectedRaw.faults.filter((f) => currentTargetIds.has(f.targetId)),
    recordedCommands: projectedRaw.recordedCommands.filter((cmd) => currentTargetIds.has(cmd.action.targetId))
  };

  const validation = validateExperiment(activeProjectedForValidation);
  if (!validation.valid || !validation.experiment) {
    const first = validation.issues.find((i) => i.severity === "error");
    throw new ParadoxError(
      "INVALID_BRANCH_MUTATION",
      `Invalid post-mutation experiment topology: ${first?.message ?? "schema check failed"}`,
      { issues: validation.issues }
    );
  }

  const normalizedConfig: ExperimentDefinitionV1 = {
    ...validation.experiment,
    faults: deepCloneJson(projectedRaw.faults),
    recordedCommands: deepCloneJson(
      projectedRaw.recordedCommands.filter((cmd) => currentTargetIds.has(cmd.action.targetId))
    )
  };

  const appliedRecords: BranchMutationRecord[] = [];
  const lastSeq = input.sim.engine.getLastProcessedSeq();

  input.sim.engine.runBranchMutation((ctx) => {
    let seqCursor = input.startingMutationSeq;
    for (const mutation of input.mutations) {
      const targetId =
        "targetId" in mutation
          ? mutation.targetId
          : "faultId" in mutation
            ? mutation.faultId
            : "node" in mutation
              ? mutation.node.id
              : "link" in mutation
                ? mutation.link.id
                : mutation.fault.targetId;

      switch (mutation.kind) {
        case "UPDATE_NODE_CAPACITY": {
          const comp = input.sim.nodes.get(mutation.targetId);
          if (comp instanceof ApplicationServerComponent) {
            comp.reconfigureCapacity(
              {
                ...(mutation.maxConcurrency !== undefined ? { maxConcurrency: mutation.maxConcurrency } : {}),
                ...(mutation.maxQueueDepth !== undefined ? { maxQueueDepth: mutation.maxQueueDepth } : {})
              },
              ctx
            );
          } else if (comp instanceof DatabaseComponent) {
            comp.reconfigureCapacity(
              {
                ...(mutation.maxConnections !== undefined ? { maxConnections: mutation.maxConnections } : {}),
                ...(mutation.maxQueueDepth !== undefined ? { maxQueueDepth: mutation.maxQueueDepth } : {})
              },
              ctx
            );
          } else {
            throw new ParadoxError("UNKNOWN_COMPONENT", `Runtime component "${mutation.targetId}" missing`);
          }
          break;
        }

        case "UPDATE_NODE_PROCESSING": {
          const comp = input.sim.nodes.get(mutation.targetId);
          if (comp instanceof ApplicationServerComponent) {
            comp.reconfigureProcessing({
              ...(mutation.serviceTimeMs !== undefined ? { serviceTimeMs: mutation.serviceTimeMs } : {}),
              ...(mutation.serviceJitterMs !== undefined ? { serviceJitterMs: mutation.serviceJitterMs } : {}),
              ...(mutation.clearDownstreamTarget === true
                ? {
                    downstreamTargetId: undefined,
                    hasDownstreamTargetId: true,
                    downstreamTimeoutMs: undefined,
                    hasDownstreamTimeoutMs: true
                  }
                : {
                    ...("downstreamTargetId" in mutation
                      ? { downstreamTargetId: mutation.downstreamTargetId, hasDownstreamTargetId: true }
                      : {}),
                    ...("downstreamTimeoutMs" in mutation
                      ? { downstreamTimeoutMs: mutation.downstreamTimeoutMs, hasDownstreamTimeoutMs: true }
                      : {})
                  })
            });
          } else if (comp instanceof DatabaseComponent) {
            comp.reconfigureProcessing({
              ...(mutation.readLatencyMs !== undefined ? { readLatencyMs: mutation.readLatencyMs } : {}),
              ...(mutation.writeLatencyMs !== undefined ? { writeLatencyMs: mutation.writeLatencyMs } : {}),
              ...(mutation.latencyJitterMs !== undefined ? { latencyJitterMs: mutation.latencyJitterMs } : {})
            });
          } else {
            throw new ParadoxError("UNKNOWN_COMPONENT", `Runtime component "${mutation.targetId}" missing`);
          }
          break;
        }

        case "UPDATE_LB_CONFIG": {
          const comp = input.sim.nodes.get(mutation.targetId);
          if (!(comp instanceof LoadBalancerComponent)) {
            throw new ParadoxError("UNKNOWN_COMPONENT", `LoadBalancer "${mutation.targetId}" missing`);
          }
          comp.reconfigure(
            {
              ...(mutation.targets !== undefined ? { targets: mutation.targets } : {}),
              ...(mutation.healthCheck !== undefined ? { healthCheck: mutation.healthCheck } : {})
            },
            ctx
          );
          break;
        }

        case "UPDATE_WORKLOAD_CONFIG": {
          const comp = input.sim.nodes.get(mutation.targetId);
          if (!(comp instanceof ClientWorkloadComponent)) {
            throw new ParadoxError("UNKNOWN_COMPONENT", `Client "${mutation.targetId}" missing`);
          }
          comp.reconfigureWorkload(
            {
              ...(mutation.arrivalPattern !== undefined ? { arrivalPattern: mutation.arrivalPattern } : {}),
              ...(mutation.rateRps !== undefined ? { rateRps: mutation.rateRps } : {}),
              ...(mutation.burstConfig !== undefined ? { burstConfig: mutation.burstConfig } : {}),
              ...(mutation.maxRequests !== undefined ? { maxRequests: mutation.maxRequests } : {}),
              ...(mutation.requestTimeoutMs !== undefined ? { requestTimeoutMs: mutation.requestTimeoutMs } : {}),
              ...(mutation.readRatio !== undefined ? { readRatio: mutation.readRatio } : {})
            },
            ctx
          );
          break;
        }

        case "UPDATE_LINK_PARAMS": {
          const link = input.sim.links.get(mutation.targetId);
          if (!link) {
            throw new ParadoxError("UNKNOWN_COMPONENT", `Link "${mutation.targetId}" missing`);
          }
          link.reconfigureDirectionParams(
            {
              direction: mutation.direction,
              ...(mutation.baseLatencyMs !== undefined ? { baseLatencyMs: mutation.baseLatencyMs } : {}),
              ...(mutation.jitterMs !== undefined ? { jitterMs: mutation.jitterMs } : {}),
              ...(mutation.packetLossRate !== undefined ? { packetLossRate: mutation.packetLossRate } : {}),
              ...(mutation.preserveFifoOrder !== undefined ? { preserveFifoOrder: mutation.preserveFifoOrder } : {}),
              ...(mutation.connectivity !== undefined ? { connectivity: mutation.connectivity } : {})
            },
            ctx
          );
          break;
        }

        case "ADD_FUTURE_FAULT": {
          if (!faultScheduler) {
            throw new ParadoxError("INVALID_STATE", "FaultScheduler component missing");
          }
          faultScheduler.addFutureFault(toScheduledFault(mutation.fault), ctx);
          break;
        }

        case "REMOVE_FUTURE_FAULT": {
          if (!faultScheduler) {
            throw new ParadoxError("INVALID_STATE", "FaultScheduler component missing");
          }
          faultScheduler.removeFutureFault(mutation.faultId, ctx);
          break;
        }

        case "MODIFY_FUTURE_FAULT": {
          if (!faultScheduler) {
            throw new ParadoxError("INVALID_STATE", "FaultScheduler component missing");
          }
          faultScheduler.removeFutureFault(mutation.faultId, ctx);
          faultScheduler.addFutureFault(toScheduledFault(mutation.fault), ctx);
          break;
        }

        case "ADD_NODE": {
          const queueNodeIds = new Set<string>(
            [...input.sim.nodes.entries()]
              .filter(([, c]) => c instanceof MessageQueueComponent)
              .map(([id]) => id)
          );
          if (mutation.node.kind === "message_queue") {
            queueNodeIds.add(mutation.node.id);
          }
          const comp = createNodeComponent(mutation.node, {
            linkDirectory: input.sim.linkDirectory,
            metrics: input.sim.metrics,
            replicationMonitor: input.sim.replicationMonitor,
            resilienceMonitor: input.sim.resilienceMonitor,
            queueNodeIds
          });
          input.sim.nodes.set(comp.id, comp);
          input.sim.engine.registerDynamicComponent(comp);
          if (comp instanceof ReplicatedReplicaComponent && mutation.node.kind === "replicated_replica") {
            const parentPrimary = input.sim.nodes.get(mutation.node.config.primaryId);
            if (parentPrimary instanceof ReplicatedPrimaryComponent) {
              parentPrimary.addReplicaTarget(comp.id, ctx);
            }
          }
          break;
        }

        case "ADD_LINK": {
          input.sim.linkDirectory.register(mutation.link.id, mutation.link.sourceId, mutation.link.targetId);
          const link = new BidirectionalNetworkLinkComponent({
            id: mutation.link.id,
            sourceId: mutation.link.sourceId,
            targetId: mutation.link.targetId,
            forward: mutation.link.forward,
            reverse: mutation.link.reverse
          });
          input.sim.links.set(link.id, link);
          input.sim.engine.registerDynamicComponent(link);
          break;
        }

        case "REMOVE_LINK": {
          const link = input.sim.links.get(mutation.targetId);
          if (!link) {
            throw new ParadoxError("UNKNOWN_COMPONENT", `Link "${mutation.targetId}" missing`);
          }
          link.onRemoved(ctx);
          faultScheduler?.removeFaultsForTarget(mutation.targetId, ctx);
          input.sim.engine.cancelPendingEvents((ev) => ev.targetComponentId === mutation.targetId);
          input.sim.engine.purgeFutureCommandsForComponent(mutation.targetId);
          input.sim.linkDirectory.unregisterLink(link.sourceId, link.targetId);
          input.sim.links.delete(mutation.targetId);
          input.sim.engine.unregisterDynamicComponent(mutation.targetId);
          break;
        }

        case "REMOVE_NODE": {
          const nodeComp = input.sim.nodes.get(mutation.targetId);
          if (!nodeComp) {
            throw new ParadoxError("UNKNOWN_COMPONENT", `Node "${mutation.targetId}" missing`);
          }
          for (const candidate of input.sim.nodes.values()) {
            if (candidate instanceof LoadBalancerComponent && candidate.id !== mutation.targetId) {
              candidate.handleRemovedBackend(mutation.targetId, ctx);
            } else if (
              nodeComp instanceof ReplicatedReplicaComponent &&
              candidate instanceof ReplicatedPrimaryComponent &&
              candidate.id !== mutation.targetId
            ) {
              candidate.removeReplicaTarget(mutation.targetId, ctx);
            } else if (
              nodeComp instanceof ReplicatedReplicaComponent &&
              candidate instanceof ApplicationServerComponent &&
              candidate.id !== mutation.targetId
            ) {
              const priorNode = input.effectiveConfig.nodes.find((n) => n.id === candidate.id);
              if (
                priorNode?.kind === "app_server" &&
                priorNode.config.downstreamReadTargets?.includes(mutation.targetId)
              ) {
                const projNode = normalizedConfig.nodes.find((n) => n.id === candidate.id);
                if (projNode?.kind === "app_server") {
                  candidate.reconfigureReadSplit({
                    downstreamReadTargets: projNode.config.downstreamReadTargets ?? []
                  });
                }
              }
            } else if (candidate instanceof MessageQueueComponent && candidate.id !== mutation.targetId) {
              const projMq = normalizedConfig.nodes.find((n) => n.id === candidate.id);
              if (projMq?.kind === "message_queue") {
                candidate.reconfigureQueue({ consumerIds: projMq.config.consumerIds }, ctx);
              }
            }
          }
          nodeComp.onRemoved(ctx);
          faultScheduler?.removeFaultsForTarget(mutation.targetId, ctx);
          input.sim.engine.cancelPendingEvents((ev) => ev.targetComponentId === mutation.targetId);
          input.sim.engine.purgeFutureCommandsForComponent(mutation.targetId);
          input.sim.nodes.delete(mutation.targetId);
          input.sim.engine.unregisterDynamicComponent(mutation.targetId);
          break;
        }

        case "UPDATE_REPLICATION_POLICY": {
          const comp = input.sim.nodes.get(mutation.targetId);
          if (!(comp instanceof ReplicatedPrimaryComponent)) {
            throw new ParadoxError("UNKNOWN_COMPONENT", `ReplicatedPrimary "${mutation.targetId}" missing`);
          }
          comp.reconfigureReplicationPolicy(
            {
              ...(mutation.replicationMode !== undefined ? { replicationMode: mutation.replicationMode } : {}),
              ...(mutation.writeAckPolicy !== undefined ? { writeAckPolicy: mutation.writeAckPolicy } : {}),
              ...(mutation.requiredSyncReplicas !== undefined
                ? { requiredSyncReplicas: mutation.requiredSyncReplicas }
                : {}),
              ...(mutation.standbyAckStage !== undefined ? { standbyAckStage: mutation.standbyAckStage } : {}),
              ...(mutation.writeAckTimeoutMs !== undefined ? { writeAckTimeoutMs: mutation.writeAckTimeoutMs } : {}),
              ...(mutation.replicationDelayMs !== undefined ? { replicationDelayMs: mutation.replicationDelayMs } : {})
            },
            ctx
          );
          break;
        }

        case "UPDATE_READ_CONSISTENCY": {
          const comp = input.sim.nodes.get(mutation.targetId);
          if (comp instanceof ReplicatedReplicaComponent) {
            comp.reconfigureReadConsistency(
              {
                ...(mutation.defaultReadConsistency !== undefined
                  ? { defaultReadConsistency: mutation.defaultReadConsistency }
                  : {}),
                ...(mutation.consistencyViolationBehavior !== undefined
                  ? { consistencyViolationBehavior: mutation.consistencyViolationBehavior }
                  : {})
              },
              ctx
            );
          } else if (comp instanceof ClientWorkloadComponent) {
            if (mutation.operationConsistency !== undefined) {
              comp.reconfigureConsistency(mutation.operationConsistency);
            }
          } else if (comp instanceof ApplicationServerComponent) {
            comp.reconfigureReadSplit({
              ...(mutation.readRoutingPolicy !== undefined ? { readRoutingPolicy: mutation.readRoutingPolicy } : {}),
              ...(mutation.downstreamWriteTargetId !== undefined
                ? { downstreamWriteTargetId: mutation.downstreamWriteTargetId }
                : {}),
              ...(mutation.downstreamReadTargets !== undefined
                ? { downstreamReadTargets: mutation.downstreamReadTargets }
                : {})
            });
          } else {
            throw new ParadoxError("UNKNOWN_COMPONENT", `Target component "${mutation.targetId}" missing`);
          }
          break;
        }

        case "UPDATE_RETRY_POLICY": {
          const comp = input.sim.nodes.get(mutation.targetId);
          if (comp instanceof ClientWorkloadComponent) {
            comp.reconfigureResilience(
              {
                ...(mutation.retryPolicy !== undefined ? { retryPolicy: mutation.retryPolicy } : {}),
                ...(mutation.attachIdempotencyKey !== undefined
                  ? { attachIdempotencyKey: mutation.attachIdempotencyKey }
                  : {})
              },
              virtualTimeUs
            );
          } else if (comp instanceof ApplicationServerComponent) {
            comp.reconfigureResilience(
              {
                ...(mutation.downstreamRetryPolicy !== undefined
                  ? { downstreamRetryPolicy: mutation.downstreamRetryPolicy }
                  : {}),
                ...(mutation.attachIdempotencyKey !== undefined
                  ? { attachIdempotencyKey: mutation.attachIdempotencyKey }
                  : {})
              },
              ctx
            );
          } else {
            throw new ParadoxError("UNKNOWN_COMPONENT", `Target component "${mutation.targetId}" missing`);
          }
          break;
        }

        case "UPDATE_CIRCUIT_BREAKER": {
          const comp = input.sim.nodes.get(mutation.targetId);
          const projNode = normalizedConfig.nodes.find((n) => n.id === mutation.targetId);
          if (comp instanceof ClientWorkloadComponent && projNode?.kind === "client") {
            const effectiveBreaker = mutation.circuitBreaker ?? projNode.config.circuitBreaker;
            comp.reconfigureResilience({
              ...(effectiveBreaker !== undefined ? { circuitBreaker: effectiveBreaker } : {}),
              ...(mutation.forceResetCircuitBreaker !== undefined
                ? { forceResetCircuitBreaker: mutation.forceResetCircuitBreaker }
                : {})
            });
          } else if (comp instanceof ApplicationServerComponent && projNode?.kind === "app_server") {
            const effectiveBreaker = mutation.downstreamCircuitBreaker ?? projNode.config.downstreamCircuitBreaker;
            comp.reconfigureResilience(
              {
                ...(effectiveBreaker !== undefined ? { downstreamCircuitBreaker: effectiveBreaker } : {}),
                ...(mutation.forceResetCircuitBreaker !== undefined
                  ? { forceResetCircuitBreaker: mutation.forceResetCircuitBreaker }
                  : {})
              },
              ctx
            );
          } else {
            throw new ParadoxError("UNKNOWN_COMPONENT", `Target component "${mutation.targetId}" missing`);
          }
          break;
        }

        case "UPDATE_RATE_LIMITER": {
          const comp = input.sim.nodes.get(mutation.targetId);
          if (comp instanceof MessageQueueComponent) {
            comp.reconfigureRateLimiter(mutation.rateLimiter, ctx);
          } else if (
            comp instanceof ApplicationServerComponent ||
            comp instanceof DatabaseComponent ||
            comp instanceof ReplicatedPrimaryComponent
          ) {
            comp.reconfigureResilience({ rateLimiter: mutation.rateLimiter }, ctx);
          } else {
            throw new ParadoxError("UNKNOWN_COMPONENT", `Target component "${mutation.targetId}" missing`);
          }
          break;
        }

        case "UPDATE_QUEUE_CONFIG": {
          const comp = input.sim.nodes.get(mutation.targetId);
          if (!(comp instanceof MessageQueueComponent)) {
            throw new ParadoxError("UNKNOWN_COMPONENT", `MessageQueue "${mutation.targetId}" missing`);
          }
          comp.reconfigureQueue(
            {
              ...(mutation.maxQueueDepth !== undefined ? { maxQueueDepth: mutation.maxQueueDepth } : {}),
              ...(mutation.maxInFlightDeliveries !== undefined
                ? { maxInFlightDeliveries: mutation.maxInFlightDeliveries }
                : {}),
              ...(mutation.maxDeliveries !== undefined ? { maxDeliveries: mutation.maxDeliveries } : {}),
              ...(mutation.ackTimeoutMs !== undefined ? { ackTimeoutMs: mutation.ackTimeoutMs } : {}),
              ...(mutation.overflowPolicy !== undefined ? { overflowPolicy: mutation.overflowPolicy } : {}),
              ...(mutation.consumerIds !== undefined ? { consumerIds: mutation.consumerIds } : {})
            },
            ctx
          );
          break;
        }

        case "UPDATE_IDEMPOTENCY_POLICY": {
          const comp = input.sim.nodes.get(mutation.targetId);
          if (comp instanceof MessageQueueComponent) {
            comp.reconfigureIdempotency(mutation.idempotency);
          } else if (comp instanceof DatabaseComponent || comp instanceof ReplicatedPrimaryComponent) {
            comp.reconfigureResilience({ idempotency: mutation.idempotency }, ctx);
          } else {
            throw new ParadoxError("UNKNOWN_COMPONENT", `Target component "${mutation.targetId}" missing`);
          }
          break;
        }

        case "UPDATE_CONSENSUS_CONFIG": {
          const targetComp = input.sim.nodes.get(mutation.targetId);
          if (!(targetComp instanceof RaftNodeComponent)) {
            throw new ParadoxError(
              "UNKNOWN_COMPONENT",
              `Target consensus component "${mutation.targetId}" missing or invalid`
            );
          }
          const affectedIds = mutation.applyToCluster ? targetComp.getClusterNodeIds() : [mutation.targetId];
          for (const nodeId of affectedIds) {
            const comp = input.sim.nodes.get(nodeId);
            const projNode = normalizedConfig.nodes.find((n) => n.id === nodeId);
            if (!(comp instanceof RaftNodeComponent) || projNode?.kind !== "raft_node") {
              throw new ParadoxError("UNKNOWN_COMPONENT", `Consensus component "${nodeId}" missing`);
            }
            comp.reconfigureConsensusConfig(
              {
                ...(projNode.config.readConsistency !== undefined
                  ? { readConsistency: projNode.config.readConsistency }
                  : {}),
                heartbeatIntervalMs: projNode.config.heartbeatIntervalMs,
                electionTimeoutMinMs: projNode.config.electionTimeoutMinMs,
                electionTimeoutMaxMs: projNode.config.electionTimeoutMaxMs,
                ...(projNode.config.diskFlushLatencyMs !== undefined
                  ? { diskFlushLatencyMs: projNode.config.diskFlushLatencyMs }
                  : {})
              },
              ctx
            );
          }
          break;
        }
      }

      const summary = summarizeMutation(mutation);
      const record: BranchMutationRecord = {
        mutationSeq: seqCursor++,
        atTimeUs: ctx.virtualTimeUs,
        afterSeq: lastSeq,
        mutation: deepCloneJson(mutation),
        summary
      };
      appliedRecords.push(record);

      ctx.emitTrace({
        type: "BRANCH_MUTATION_APPLIED",
        componentId: "__paradox_branch_manager__",
        targetId,
        causalParentEventId: null,
        details: {
          mutationSeq: record.mutationSeq,
          kind: mutation.kind,
          summary
        }
      });
    }
  });

  input.sim.engine.evaluateIdleCompletionNow();

  return {
    effectiveConfig: normalizedConfig,
    appliedRecords
  };
}

/**
 * Exports a clean validated ExperimentDefinitionV1 representing a forked branch's current effective topology & future faults.
 */
export function exportBranchAsExperimentV1(input: {
  readonly effectiveConfig: ExperimentDefinitionV1;
  readonly branchName: string;
  readonly exportedId?: string;
}): ExperimentDefinitionV1 {
  const cloned = deepCloneJson(input.effectiveConfig);
  const currentTargetIds = new Set<string>([
    ...cloned.nodes.map((n) => n.id),
    ...cloned.links.map((l) => l.id)
  ]);
  const sanitized: ExperimentDefinitionV1 = {
    ...cloned,
    metadata: {
      ...cloned.metadata,
      id: input.exportedId ?? `${cloned.metadata.id}-${input.branchName.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "") || "branch"}`,
      name: `${cloned.metadata.name} (${input.branchName})`
    },
    faults: cloned.faults.filter((f) => currentTargetIds.has(f.targetId)),
    recordedCommands: []
  };
  const validation = validateExperiment(sanitized);
  if (!validation.valid || !validation.experiment) {
    const first = validation.issues.find((i) => i.severity === "error");
    throw new ParadoxError("INVALID_EXPERIMENT_SCHEMA", first?.message ?? "Failed to export branch experiment");
  }
  return validation.experiment;
}
