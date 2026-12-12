import type { ReferenceLab } from "../types.js";
import { createBidirectionalLink } from "./replication-helpers.js";
import {
  buildRaftClusterNodesAndMeshLinks,
  createConsensusDefinition
} from "./consensus-helpers.js";

const { nodes: clusterNodes, links: clusterLinks } = buildRaftClusterNodesAndMeshLinks({
  nodeIds: ["raft-1", "raft-2", "raft-3"],
  heartbeatIntervalMs: 25,
  electionTimeoutMinMs: 90,
  electionTimeoutMaxMs: 155,
  diskFlushLatencyMs: 2,
  readConsistency: "READ_AS_LOG_ENTRY"
});

export const LAB_CONS_HEALTHY_CONSENSUS: ReferenceLab = {
  id: "20-cons-healthy-consensus",
  slug: "cons-healthy-consensus",
  title: "20 — Consensus: Healthy Quorum & Logged Reads",
  difficulty: "Baseline",
  summary:
    "3-node durable Raft cluster electing a single Term 1 leader, committing writes and READ_AS_LOG_ENTRY reads via majority quorum over bidirectional links.",
  learningObjectives: [
    "Observe deterministic randomized election timeouts electing one leader in a 3-node fixed-membership cluster.",
    "Distinguish entry admission, majority log replication (matchIndex), commitment (commitIndex), and deterministic state-machine application (lastApplied).",
    "Verify that READ_AS_LOG_ENTRY orders reads linearly through the replicated Raft log."
  ],
  expectedObservations: [
    "Exactly one LEADER holds Term 1 alongside two synced FOLLOWER peers.",
    "All committed entries satisfy Election Safety, Leader Append-Only, Log Matching, Leader Completeness, and State Machine Safety.",
    "Cluster commitIndex and lastApplied converge equally across all three nodes with zero invariant violations."
  ],
  definition: createConsensusDefinition({
    metadata: {
      id: "20-cons-healthy-consensus",
      name: "Healthy 3-Node Raft Consensus",
      description: "Nominal 3-node Raft quorum replication and ordered READ_AS_LOG_ENTRY execution."
    },
    seed: "paradox-cons-lab-20-v1",
    termination: {
      maxVirtualTimeMs: 2_600,
      stopWhenIdle: false
    },
    limits: {
      maxVirtualTimeMs: 10_000,
      maxSimulationEvents: 150_000,
      maxPendingEvents: 10_000,
      maxTraceEvents: 25_000,
      maxTrackedRequestLatencies: 10_000
    },
    nodes: [
      ...clusterNodes,
      {
        id: "client-1",
        kind: "client",
        label: "Consensus Client",
        position: { x: 80, y: 165 },
        config: {
          targetId: "raft-1",
          consensusPeerIds: ["raft-1", "raft-2", "raft-3"],
          raftReadConsistency: "READ_AS_LOG_ENTRY",
          arrivalPattern: "finite_batch",
          rateRps: 25,
          maxRequests: 30,
          requestTimeoutMs: 700,
          readRatio: 0.4,
          keySpaceSize: 6
        }
      }
    ],
    links: [
      ...clusterLinks,
      createBidirectionalLink("link-c-r1", "client-1", "raft-1", 2),
      createBidirectionalLink("link-c-r2", "client-1", "raft-2", 2),
      createBidirectionalLink("link-c-r3", "client-1", "raft-3", 2)
    ],
    faults: []
  })
};
