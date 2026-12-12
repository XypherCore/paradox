import {
  CONSENSUS_ENGINE_COMPATIBILITY,
  EXPERIMENT_SCHEMA_VERSION_1_3,
  type ExperimentDefinitionV1,
  type ExperimentLink,
  type ExperimentNode
} from "@paradox/schema";
import { createBidirectionalLink } from "./replication-helpers.js";

export interface BuildRaftNodesOptions {
  readonly clusterId?: string;
  readonly nodeIds: readonly string[];
  readonly heartbeatIntervalMs: number;
  readonly electionTimeoutMinMs: number;
  readonly electionTimeoutMaxMs: number;
  readonly diskFlushLatencyMs?: number;
  readonly readConsistency?: "READ_AS_LOG_ENTRY" | "STALE_LOCAL_READ";
  readonly startX?: number;
  readonly spacingX?: number;
  readonly startY?: number;
  readonly spacingY?: number;
}

export function buildRaftClusterNodesAndMeshLinks(opts: BuildRaftNodesOptions): {
  readonly nodes: ExperimentNode[];
  readonly links: ExperimentLink[];
} {
  const clusterId = opts.clusterId ?? "raft-cluster-1";
  const nodes: ExperimentNode[] = [];
  const links: ExperimentLink[] = [];
  const baseX = opts.startX ?? 380;
  const stepX = opts.spacingX ?? 120;
  const baseY = opts.startY ?? 70;
  const stepY = opts.spacingY ?? 95;

  for (let i = 0; i < opts.nodeIds.length; i++) {
    const id = opts.nodeIds[i]!;
    const col = opts.nodeIds.length > 3 ? (i % 2 === 0 ? 0 : 1) : i === 0 ? 0 : 1;
    const row = opts.nodeIds.length > 3 ? Math.floor(i / 2) : i;
    nodes.push({
      id,
      kind: "raft_node",
      label: `Raft ${id.toUpperCase()}`,
      position: { x: baseX + col * stepX, y: baseY + row * stepY },
      config: {
        clusterId,
        clusterNodeIds: [...opts.nodeIds],
        storageMode: "DURABLE_ATOMIC_FSYNC",
        readConsistency: opts.readConsistency ?? "READ_AS_LOG_ENTRY",
        heartbeatIntervalMs: opts.heartbeatIntervalMs,
        electionTimeoutMinMs: opts.electionTimeoutMinMs,
        electionTimeoutMaxMs: opts.electionTimeoutMaxMs,
        diskFlushLatencyMs: opts.diskFlushLatencyMs ?? 1
      }
    });
  }

  for (let i = 0; i < opts.nodeIds.length; i++) {
    for (let j = i + 1; j < opts.nodeIds.length; j++) {
      const a = opts.nodeIds[i]!;
      const b = opts.nodeIds[j]!;
      links.push(createBidirectionalLink(`link-${a}-${b}`, a, b, 2, 2, 1));
    }
  }

  return { nodes, links };
}

export function createConsensusDefinition(
  base: Pick<
    ExperimentDefinitionV1,
    "metadata" | "seed" | "termination" | "limits" | "nodes" | "links" | "faults"
  >
): ExperimentDefinitionV1 {
  return {
    schemaVersion: EXPERIMENT_SCHEMA_VERSION_1_3,
    engineCompatibility: CONSENSUS_ENGINE_COMPATIBILITY,
    ...base,
    recordedCommands: []
  };
}
