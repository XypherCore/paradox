import type { SimTimeUs } from "@paradox/core";
import type {
  ExperimentDefinitionV1,
  ExperimentLink,
  ExperimentNode,
  LinkDirectionConfig
} from "@paradox/schema";

export function cloneExperimentDefinition(def: ExperimentDefinitionV1): ExperimentDefinitionV1 {
  return structuredClone(def);
}

export function createDefaultLinkDirectionConfig(): LinkDirectionConfig {
  return {
    baseLatencyMs: 5,
    jitterMs: 1,
    packetLossRate: 0,
    connectivity: "CONNECTED",
    preserveFifoOrder: true
  };
}

function nextUniqueId(prefix: string, existingIds: ReadonlySet<string>): string {
  let index = 1;
  while (existingIds.has(`${prefix}-${String(index)}`)) {
    index += 1;
  }
  return `${prefix}-${String(index)}`;
}

export function createDefaultNode(
  kind: ExperimentNode["kind"],
  existingNodes: readonly ExperimentNode[],
  position?: { readonly x: number; readonly y: number }
): ExperimentNode {
  const existingIds = new Set(existingNodes.map((n) => n.id));
  const defaultPos = position ?? {
    x: 120 + (existingNodes.length % 4) * 240,
    y: 100 + Math.floor(existingNodes.length / 4) * 160
  };

  switch (kind) {
    case "client": {
      const id = nextUniqueId("client", existingIds);
      const firstLb = existingNodes.find((n) => n.kind === "load_balancer");
      const firstApp = existingNodes.find((n) => n.kind === "app_server");
      const fallbackTarget = firstLb?.id ?? firstApp?.id ?? "lb-1";
      return {
        id,
        kind: "client",
        label: `Client ${id.replace("client-", "#")}`,
        position: defaultPos,
        config: {
          targetId: fallbackTarget,
          arrivalPattern: "constant",
          rateRps: 20,
          requestTimeoutMs: 1000,
          readRatio: 0.8
        }
      };
    }
    case "load_balancer": {
      const id = nextUniqueId("lb", existingIds);
      const apps = existingNodes.filter((n) => n.kind === "app_server").map((n) => n.id);
      return {
        id,
        kind: "load_balancer",
        label: `Load Balancer ${id.replace("lb-", "#")}`,
        position: defaultPos,
        config: {
          targets: apps.length > 0 ? apps : ["app-1"],
          routingPolicy: "round_robin",
          healthCheck: {
            enabled: true,
            intervalMs: 1000,
            timeoutMs: 250,
            unhealthyThreshold: 2,
            healthyThreshold: 2
          },
          noHealthyBackendPolicy: "FAIL_FAST_503"
        }
      };
    }
    case "app_server": {
      const id = nextUniqueId("app", existingIds);
      const firstDb = existingNodes.find((n) => n.kind === "database");
      return {
        id,
        kind: "app_server",
        label: `App Server ${id.replace("app-", "#")}`,
        position: defaultPos,
        config: {
          serviceTimeMs: 12,
          serviceJitterMs: 3,
          maxConcurrency: 8,
          maxQueueDepth: 32,
          ...(firstDb ? { downstreamTargetId: firstDb.id, downstreamTimeoutMs: 400 } : {})
        }
      };
    }
    case "database": {
      const id = nextUniqueId("db", existingIds);
      return {
        id,
        kind: "database",
        label: `Database ${id.replace("db-", "#")}`,
        position: defaultPos,
        config: {
          readLatencyMs: 6,
          writeLatencyMs: 14,
          latencyJitterMs: 2,
          maxConnections: 10,
          maxQueueDepth: 32
        }
      };
    }
    case "replicated_primary": {
      const id = nextUniqueId("primary", existingIds);
      const replicas = existingNodes.filter((n) => n.kind === "replicated_replica").map((n) => n.id);
      return {
        id,
        kind: "replicated_primary",
        label: `Primary DB ${id.replace("primary-", "#")}`,
        position: defaultPos,
        config: {
          replicaIds: replicas,
          replicationMode: "ASYNC",
          writeAckPolicy: "LEADER_ONLY",
          standbyAckStage: "APPLIED",
          writeTimeoutBehavior: "RETURN_TIMEOUT_KEEP_LOCAL",
          crashDurabilityMode: "DURABLE_WAL",
          recoveryPolicy: "FIXED_LEADER_LOG_RECONCILE",
          readLatencyMs: 5,
          writeLatencyMs: 12,
          latencyJitterMs: 2,
          maxConnections: 16,
          maxQueueDepth: 32,
          replicationDelayMs: 5,
          replicationBatchSize: 16,
          catchupIntervalMs: 50
        }
      };
    }
    case "replicated_replica": {
      const id = nextUniqueId("replica", existingIds);
      const firstPrimary = existingNodes.find((n) => n.kind === "replicated_primary");
      return {
        id,
        kind: "replicated_replica",
        label: `Read Replica ${id.replace("replica-", "#")}`,
        position: defaultPos,
        config: {
          primaryId: firstPrimary?.id ?? "primary-1",
          applyLatencyMs: 5,
          applyJitterMs: 1,
          readLatencyMs: 5,
          maxConnections: 16,
          maxQueueDepth: 32,
          maxOutOfOrderBuffer: 64,
          crashPersistence: "PERSISTENT_KV",
          defaultReadConsistency: "EVENTUAL",
          consistencyViolationBehavior: "SERVE_ANYWAY",
          waitForLsnTimeoutMs: 250
        }
      };
    }
    case "message_queue": {
      const id = nextUniqueId("mq", existingIds);
      const firstConsumer = existingNodes.find(
        (n) => n.kind === "app_server" || n.kind === "database" || n.kind === "replicated_primary"
      );
      return {
        id,
        kind: "message_queue",
        label: `Message Queue ${id.replace("mq-", "#")}`,
        position: defaultPos,
        config: {
          consumerIds: [firstConsumer?.id ?? "app-1"],
          deliveryGuarantee: "AT_LEAST_ONCE",
          producerAckMode: "ON_ENQUEUE",
          maxQueueDepth: 128,
          maxInFlightDeliveries: 16,
          maxDeliveries: 3,
          ackTimeoutMs: 500,
          redeliveryDelayMs: 25,
          maxDlqDepth: 64,
          dlqRetentionPolicy: "DROP_OLDEST_DLQ",
          overflowPolicy: "REJECT_NEW",
          durabilityMode: "DURABLE_LOG"
        }
      };
    }
    case "raft_node": {
      const id = nextUniqueId("raft", existingIds);
      const existingPeers = existingNodes.filter((n) => n.kind === "raft_node").map((n) => n.id);
      const peers = existingPeers.length >= 2 ? [...existingPeers, id] : [id, "raft-2", "raft-3"];
      return {
        id,
        kind: "raft_node",
        label: `Raft Node ${id.replace("raft-", "#")}`,
        position: defaultPos,
        config: {
          clusterId: "raft-cluster-1",
          clusterNodeIds: peers,
          storageMode: "DURABLE_ATOMIC_FSYNC",
          readConsistency: "READ_AS_LOG_ENTRY",
          heartbeatIntervalMs: 25,
          electionTimeoutMinMs: 120,
          electionTimeoutMaxMs: 220,
          diskFlushLatencyMs: 1
        }
      };
    }
  }
}

export function createDefaultLink(
  sourceId: string,
  targetId: string,
  existingLinks: readonly ExperimentLink[]
): ExperimentLink | null {
  if (sourceId === targetId) return null;

  const duplicate = existingLinks.some(
    (l) =>
      (l.sourceId === sourceId && l.targetId === targetId) ||
      (l.sourceId === targetId && l.targetId === sourceId)
  );
  if (duplicate) return null;

  const existingIds = new Set(existingLinks.map((l) => l.id));
  const baseId = `link-${sourceId}-${targetId}`;
  let id = baseId;
  let suffix = 2;
  while (existingIds.has(id)) {
    id = `${baseId}-${String(suffix)}`;
    suffix += 1;
  }

  return {
    id,
    sourceId,
    targetId,
    forward: createDefaultLinkDirectionConfig(),
    reverse: createDefaultLinkDirectionConfig()
  };
}

export function formatSimTimeMs(us: SimTimeUs | number): string {
  const ms = us / 1000;
  return `${ms.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ms`;
}

export function formatPercent(ratio: number): string {
  return `${(ratio * 100).toFixed(1)}%`;
}

export function formatBytes(bytes: number | null): string {
  if (bytes === null) return "N/A";
  if (bytes < 1024) return `${String(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}
