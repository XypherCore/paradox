import type { ReferenceLab } from "../types.js";
import { createBidirectionalLink } from "./replication-helpers.js";
import {
  buildRaftClusterNodesAndMeshLinks,
  createConsensusDefinition
} from "./consensus-helpers.js";

const { nodes: clusterNodes, links: clusterLinks } = buildRaftClusterNodesAndMeshLinks({
  nodeIds: ["raft-1", "raft-2", "raft-3"],
  heartbeatIntervalMs: 30,
  electionTimeoutMinMs: 115,
  electionTimeoutMaxMs: 210,
  diskFlushLatencyMs: 2,
  readConsistency: "READ_AS_LOG_ENTRY"
});

export const LAB_CONS_SPLIT_VOTE: ReferenceLab = {
  id: "21-cons-split-vote",
  slug: "cons-split-vote",
  title: "21 — Consensus: Simultaneous Timeout Split Vote",
  difficulty: "Intermediate",
  summary:
    "Simultaneous CLOCK_SKEW advances force all three nodes into Term 1 Candidate races at once, colliding in a split vote before randomized timeouts break symmetry.",
  learningObjectives: [
    "Understand why identical local election deadlines cause a split vote in symmetric clusters.",
    "Trace each node self-voting once per term without electing dual leaders.",
    "Verify that SFC32-seeded randomized election timeouts resolve the tie cleanly in a higher term."
  ],
  expectedObservations: [
    "Three Candidate elections fire simultaneously in Term 1 with zero majority winner.",
    "Cluster advances to Term >= 2 where one Candidate collects >= 2 votes and wins.",
    "Subsequent workload commits reliably with zero Election Safety violations."
  ],
  definition: createConsensusDefinition({
    metadata: {
      id: "21-cons-split-vote",
      name: "Raft Split Vote & Symmetry Breaking",
      description: "Simultaneous local clock jumps trigger a Term 1 split vote resolved by randomized timeouts."
    },
    seed: "paradox-cons-lab-21-v1",
    termination: {
      maxVirtualTimeMs: 2_800,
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
          rateRps: 20,
          maxRequests: 24,
          requestTimeoutMs: 850,
          readRatio: 0.25,
          keySpaceSize: 5
        }
      }
    ],
    links: [
      ...clusterLinks,
      createBidirectionalLink("link-c-r1", "client-1", "raft-1", 2),
      createBidirectionalLink("link-c-r2", "client-1", "raft-2", 2),
      createBidirectionalLink("link-c-r3", "client-1", "raft-3", 2)
    ],
    faults: [
      { id: "fault-split-skew-1", atTimeMs: 15, type: "CLOCK_SKEW", targetId: "raft-1", offsetMs: 450 },
      { id: "fault-split-skew-2", atTimeMs: 15, type: "CLOCK_SKEW", targetId: "raft-2", offsetMs: 450 },
      { id: "fault-split-skew-3", atTimeMs: 15, type: "CLOCK_SKEW", targetId: "raft-3", offsetMs: 450 }
    ]
  })
};
