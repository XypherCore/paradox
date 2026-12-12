import type { ReferenceLab } from "../types.js";
import { createBidirectionalLink } from "./replication-helpers.js";
import {
  buildRaftClusterNodesAndMeshLinks,
  createConsensusDefinition
} from "./consensus-helpers.js";

const { nodes: clusterNodes, links: clusterLinks } = buildRaftClusterNodesAndMeshLinks({
  nodeIds: ["raft-1", "raft-2", "raft-3"],
  heartbeatIntervalMs: 25,
  electionTimeoutMinMs: 95,
  electionTimeoutMaxMs: 165,
  diskFlushLatencyMs: 2,
  readConsistency: "STALE_LOCAL_READ"
});

export const LAB_CONS_STALE_LEADER: ReferenceLab = {
  id: "26-cons-stale-leader",
  slug: "cons-stale-leader",
  title: "26 — Consensus: Stale Leader Fencing & Stale Read Risk",
  difficulty: "Failure Analysis",
  summary:
    "A deposed Term 1 leader (raft-1) serves stale values under STALE_LOCAL_READ while partitioned from a Term 2 majority committing newer writes, then steps down immediately upon higher-term fencing.",
  learningObjectives: [
    "Observe why STALE_LOCAL_READ is explicitly non-linearizable even when targeted at an un-deposed stale leader.",
    "Distinguish READ_AS_LOG_ENTRY linearizable protection from fast clockless STALE_LOCAL_READ visibility anomalies.",
    "Verify higher-term fencing forces immediate stale-leader step-down when network connectivity returns."
  ],
  expectedObservations: [
    "Initial key writes replicate cleanly before t=320ms.",
    "Partitioned raft-1 serves local reads while Term 2 leader raft-2 advances the same key on the majority.",
    "Reconnect at t=1450ms fences raft-1 to Term >= 2 follower state and catches up all KV values."
  ],
  definition: createConsensusDefinition({
    metadata: {
      id: "26-cons-stale-leader",
      name: "Stale Leader Fencing & Stale Read Anomaly",
      description: "Deposed partitioned leader demonstrates STALE_LOCAL_READ anomaly before higher-term fencing."
    },
    seed: "paradox-cons-lab-26-v1",
    termination: {
      maxVirtualTimeMs: 2_800,
      stopWhenIdle: false
    },
    limits: {
      maxVirtualTimeMs: 12_000,
      maxSimulationEvents: 200_000,
      maxPendingEvents: 15_000,
      maxTraceEvents: 35_000,
      maxTrackedRequestLatencies: 15_000
    },
    nodes: [
      ...clusterNodes,
      {
        id: "client-stale",
        kind: "client",
        label: "Stale Reader Client (raft-1)",
        position: { x: 75, y: 110 },
        config: {
          targetId: "raft-1",
          consensusPeerIds: ["raft-1"],
          raftReadConsistency: "STALE_LOCAL_READ",
          arrivalPattern: "finite_batch",
          rateRps: 18,
          maxRequests: 24,
          requestTimeoutMs: 650,
          readRatio: 0.75,
          keySpaceSize: 1
        }
      },
      {
        id: "client-quorum",
        kind: "client",
        label: "Majority Writer Client (raft-2/3)",
        position: { x: 75, y: 245 },
        config: {
          targetId: "raft-2",
          consensusPeerIds: ["raft-2", "raft-3"],
          raftReadConsistency: "READ_AS_LOG_ENTRY",
          arrivalPattern: "finite_batch",
          rateRps: 18,
          maxRequests: 26,
          requestTimeoutMs: 750,
          readRatio: 0,
          keySpaceSize: 1
        }
      }
    ],
    links: [
      ...clusterLinks,
      createBidirectionalLink("link-cstale-r1", "client-stale", "raft-1", 2),
      createBidirectionalLink("link-cquorum-r2", "client-quorum", "raft-2", 2),
      createBidirectionalLink("link-cquorum-r3", "client-quorum", "raft-3", 2)
    ],
    faults: [
      { id: "fault-skew-r1-t1", atTimeMs: 10, type: "CLOCK_SKEW", targetId: "raft-1", offsetMs: 250 },
      { id: "fault-cut-12", atTimeMs: 320, type: "LINK_DISCONNECT", targetId: "link-raft-1-raft-2", direction: "BOTH" },
      { id: "fault-cut-13", atTimeMs: 320, type: "LINK_DISCONNECT", targetId: "link-raft-1-raft-3", direction: "BOTH" },
      { id: "fault-skew-r2-t2", atTimeMs: 450, type: "CLOCK_SKEW", targetId: "raft-2", offsetMs: 250 },
      { id: "fault-heal-12", atTimeMs: 1_450, type: "LINK_RECONNECT", targetId: "link-raft-1-raft-2", direction: "BOTH" },
      { id: "fault-heal-13", atTimeMs: 1_450, type: "LINK_RECONNECT", targetId: "link-raft-1-raft-3", direction: "BOTH" }
    ]
  })
};
