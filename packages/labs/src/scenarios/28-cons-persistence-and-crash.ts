import type { ReferenceLab } from "../types.js";
import { createBidirectionalLink } from "./replication-helpers.js";
import {
  buildRaftClusterNodesAndMeshLinks,
  createConsensusDefinition
} from "./consensus-helpers.js";

const { nodes: clusterNodesBase, links: clusterLinks } = buildRaftClusterNodesAndMeshLinks({
  nodeIds: ["raft-1", "raft-2", "raft-3"],
  heartbeatIntervalMs: 55,
  electionTimeoutMinMs: 180,
  electionTimeoutMaxMs: 300,
  diskFlushLatencyMs: 6,
  readConsistency: "READ_AS_LOG_ENTRY"
});

const clusterNodes = clusterNodesBase.map((n) =>
  n.kind === "raft_node"
    ? {
        ...n,
        config: {
          ...n.config,
          maxPendingPersistenceOpsPerNode: 32
        }
      }
    : n
);

export const LAB_CONS_PERSISTENCE_AND_CRASH: ReferenceLab = {
  id: "28-cons-persistence-and-crash",
  slug: "cons-persistence-and-crash",
  title: "28 — Consensus: Fsync Latency, Disk Failure & Crash Recovery",
  difficulty: "Failure Analysis",
  summary:
    "Combines DISK_SLOW_IO, transient DISK_FAILURE (FAIL_WRITES), local CLOCK_SKEW, and NODE_CRASH/NODE_RECOVER under strict DURABLE_ATOMIC_FSYNC enforcement.",
  learningObjectives: [
    "Observe durable-before-response semantics blocking RequestVote/AppendEntries ACKs on fsync errors.",
    "Verify local-clock timer rescheduling under positive clock skew offsets and drift.",
    "Confirm recovered nodes restore exact fsynced currentTerm, votedFor, and log without PersistenceBoundary violations."
  ],
  expectedObservations: [
    "Disk IO errors prevent unpersisted state from corrupting votes or logs on restart.",
    "Surviving majority maintains availability across single-node disk outage and node crash.",
    "All 5 safety properties + PERSISTENCE_BOUNDARY maintain zero violations after crash recovery."
  ],
  definition: createConsensusDefinition({
    metadata: {
      id: "28-cons-persistence-and-crash",
      name: "Durable Persistence Faults & Crash Recovery",
      description: "Exercises disk latency, disk write failure, clock skew, and atomic fsync crash recovery."
    },
    seed: "paradox-cons-lab-28-v1",
    termination: {
      maxVirtualTimeMs: 3_200,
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
        id: "client-1",
        kind: "client",
        label: "Durable Client",
        position: { x: 80, y: 165 },
        config: {
          targetId: "raft-1",
          consensusPeerIds: ["raft-1", "raft-2", "raft-3"],
          raftReadConsistency: "READ_AS_LOG_ENTRY",
          arrivalPattern: "finite_batch",
          rateRps: 10,
          maxRequests: 24,
          requestTimeoutMs: 950,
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
      { id: "fault-skew-r1", atTimeMs: 10, type: "CLOCK_SKEW", targetId: "raft-1", offsetMs: 360 },
      { id: "fault-diskslow-r2", atTimeMs: 350, type: "DISK_SLOW_IO", targetId: "raft-2", addedLatencyMs: 16, jitterMs: 4, ioScope: "WRITES_ONLY", durationMs: 650 },
      { id: "fault-clockskew-r3", atTimeMs: 500, type: "CLOCK_SKEW", targetId: "raft-3", offsetMs: 140, driftPpm: 8_000, durationMs: 600 },
      { id: "fault-diskfail-r1", atTimeMs: 700, type: "DISK_FAILURE", targetId: "raft-1", mode: "FAIL_WRITES", durationMs: 450 },
      { id: "fault-crash-r1", atTimeMs: 900, type: "NODE_CRASH", targetId: "raft-1" },
      { id: "fault-diskrec-r1", atTimeMs: 1_220, type: "DISK_RECOVER", targetId: "raft-1" },
      { id: "fault-rec-r1", atTimeMs: 1_250, type: "NODE_RECOVER", targetId: "raft-1" }
    ]
  })
};
