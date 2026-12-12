import type { ReferenceLab } from "../types.js";
import { createBidirectionalLink } from "./replication-helpers.js";
import {
  buildRaftClusterNodesAndMeshLinks,
  createConsensusDefinition
} from "./consensus-helpers.js";

const nodeIds = ["raft-1", "raft-2", "raft-3", "raft-4", "raft-5"] as const;
const { nodes: clusterNodes, links: clusterLinks } = buildRaftClusterNodesAndMeshLinks({
  nodeIds,
  heartbeatIntervalMs: 25,
  electionTimeoutMinMs: 90,
  electionTimeoutMaxMs: 160,
  diskFlushLatencyMs: 2,
  readConsistency: "READ_AS_LOG_ENTRY"
});

export const LAB_CONS_MINORITY_PARTITION: ReferenceLab = {
  id: "23-cons-minority-partition",
  slug: "cons-minority-partition",
  title: "23 — Consensus: Minority Partition Unavailability",
  difficulty: "Failure Analysis",
  summary:
    "Isolating a 2-node minority ([raft-4, raft-5]) from a 3-node majority ([raft-1, raft-2, raft-3]) demonstrates quorum liveness preservation alongside strict minority unavailability.",
  learningObjectives: [
    "Understand why CP quorum consensus refuses writes on the minority side of a symmetric network split.",
    "Contrast majority client success against minority client timeouts and non-leader rejections.",
    "Confirm zero conflicting commitments occur during prolonged minority isolation."
  ],
  expectedObservations: [
    "Majority nodes [raft-1, raft-2, raft-3] maintain/elect a leader and commit majority client traffic cleanly.",
    "Minority client targeting [raft-4, raft-5] sees rejections/timeouts after the partition cut at t=400ms.",
    "Minority side commitIndex stalls cleanly with zero safety violations."
  ],
  definition: createConsensusDefinition({
    metadata: {
      id: "23-cons-minority-partition",
      name: "Minority Partition Unavailability",
      description: "3-vs-2 partition cleanly separates available majority quorum from unavailable minority."
    },
    seed: "paradox-cons-lab-23-v1",
    termination: {
      maxVirtualTimeMs: 2_800,
      stopWhenIdle: false
    },
    limits: {
      maxVirtualTimeMs: 12_000,
      maxSimulationEvents: 250_000,
      maxPendingEvents: 15_000,
      maxTraceEvents: 35_000,
      maxTrackedRequestLatencies: 15_000
    },
    nodes: [
      ...clusterNodes,
      {
        id: "client-majority",
        kind: "client",
        label: "Majority Client",
        position: { x: 70, y: 110 },
        config: {
          targetId: "raft-1",
          consensusPeerIds: ["raft-1", "raft-2", "raft-3"],
          raftReadConsistency: "READ_AS_LOG_ENTRY",
          arrivalPattern: "finite_batch",
          rateRps: 15,
          maxRequests: 24,
          requestTimeoutMs: 750,
          readRatio: 0.25,
          keySpaceSize: 4
        }
      },
      {
        id: "client-minority",
        kind: "client",
        label: "Minority Client",
        position: { x: 70, y: 260 },
        config: {
          targetId: "raft-5",
          consensusPeerIds: ["raft-4", "raft-5"],
          raftReadConsistency: "READ_AS_LOG_ENTRY",
          arrivalPattern: "finite_batch",
          rateRps: 12,
          maxRequests: 16,
          requestTimeoutMs: 400,
          readRatio: 0,
          keySpaceSize: 4
        }
      }
    ],
    links: [
      ...clusterLinks,
      createBidirectionalLink("link-cmaj-r1", "client-majority", "raft-1", 2),
      createBidirectionalLink("link-cmaj-r2", "client-majority", "raft-2", 2),
      createBidirectionalLink("link-cmaj-r3", "client-majority", "raft-3", 2),
      createBidirectionalLink("link-cmin-r4", "client-minority", "raft-4", 2),
      createBidirectionalLink("link-cmin-r5", "client-minority", "raft-5", 2)
    ],
    faults: [
      // Sever all 6 cross-cut links separating {raft-1,raft-2,raft-3} from {raft-4,raft-5}
      { id: "fault-cut-14", atTimeMs: 400, type: "LINK_DISCONNECT", targetId: "link-raft-1-raft-4", direction: "BOTH" },
      { id: "fault-cut-15", atTimeMs: 400, type: "LINK_DISCONNECT", targetId: "link-raft-1-raft-5", direction: "BOTH" },
      { id: "fault-cut-24", atTimeMs: 400, type: "LINK_DISCONNECT", targetId: "link-raft-2-raft-4", direction: "BOTH" },
      { id: "fault-cut-25", atTimeMs: 400, type: "LINK_DISCONNECT", targetId: "link-raft-2-raft-5", direction: "BOTH" },
      { id: "fault-cut-34", atTimeMs: 400, type: "LINK_DISCONNECT", targetId: "link-raft-3-raft-4", direction: "BOTH" },
      { id: "fault-cut-35", atTimeMs: 400, type: "LINK_DISCONNECT", targetId: "link-raft-3-raft-5", direction: "BOTH" }
    ]
  })
};
