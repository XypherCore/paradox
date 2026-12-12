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
  readConsistency: "READ_AS_LOG_ENTRY"
});

export const LAB_CONS_CONFLICTING_LOGS: ReferenceLab = {
  id: "25-cons-conflicting-logs",
  slug: "cons-conflicting-logs",
  title: "25 — Consensus: Uncommitted Log Conflict Reconciliation",
  difficulty: "Failure Analysis",
  summary:
    "Isolating Term 1 leader raft-1 while client traffic continues creates divergent uncommitted Term 1 suffixes on raft-1 vs committed Term 2 entries on the majority; healing triggers safe suffix truncation.",
  learningObjectives: [
    "See how an isolated old leader can still append uncommitted entries to its local log without violating Safety.",
    "Trace AppendEntries prevLogIndex/prevLogTerm conflict detection on a stale former leader.",
    "Verify deterministic suffix overwrite (RAFT_LOG_TRUNCATED) aligning uncommitted diverged entries to committed majority truth."
  ],
  expectedObservations: [
    "Isolated raft-1 appends uncommitted Term 1 writes that never commit.",
    "Majority [raft-2, raft-3] elects raft-2 in Term >= 2 and commits new writes.",
    "After link heal at t=1250ms, raft-1 truncates conflicting uncommitted entries (RAFT_LOG_TRUNCATED) and converges."
  ],
  definition: createConsensusDefinition({
    metadata: {
      id: "25-cons-conflicting-logs",
      name: "Conflicting Uncommitted Log Suffix Reconciliation",
      description: "Diverged uncommitted Term 1 leader log safely truncated upon Term 2+ leader AppendEntries reconciliation."
    },
    seed: "paradox-cons-lab-25-v1",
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
        id: "client-isolated",
        kind: "client",
        label: "Partitioned Client (raft-1)",
        position: { x: 75, y: 110 },
        config: {
          targetId: "raft-1",
          consensusPeerIds: ["raft-1"],
          raftReadConsistency: "READ_AS_LOG_ENTRY",
          arrivalPattern: "finite_batch",
          rateRps: 14,
          maxRequests: 14,
          requestTimeoutMs: 650,
          readRatio: 0,
          keySpaceSize: 3
        }
      },
      {
        id: "client-quorum",
        kind: "client",
        label: "Majority Client (raft-2/3)",
        position: { x: 75, y: 245 },
        config: {
          targetId: "raft-2",
          consensusPeerIds: ["raft-2", "raft-3"],
          raftReadConsistency: "READ_AS_LOG_ENTRY",
          arrivalPattern: "finite_batch",
          rateRps: 16,
          maxRequests: 24,
          requestTimeoutMs: 750,
          readRatio: 0,
          keySpaceSize: 3
        }
      }
    ],
    links: [
      ...clusterLinks,
      createBidirectionalLink("link-ciso-r1", "client-isolated", "raft-1", 2),
      createBidirectionalLink("link-cmaj-r2", "client-quorum", "raft-2", 2),
      createBidirectionalLink("link-cmaj-r3", "client-quorum", "raft-3", 2)
    ],
    faults: [
      // Guarantee raft-1 wins Term 1 cleanly before partition
      { id: "fault-skew-r1-t1", atTimeMs: 10, type: "CLOCK_SKEW", targetId: "raft-1", offsetMs: 250 },
      // Partition raft-1 away from majority before divergent Term 1 writes arrive
      { id: "fault-cut-12", atTimeMs: 260, type: "LINK_DISCONNECT", targetId: "link-raft-1-raft-2", direction: "BOTH" },
      { id: "fault-cut-13", atTimeMs: 260, type: "LINK_DISCONNECT", targetId: "link-raft-1-raft-3", direction: "BOTH" },
      // Promote raft-2 in Term 2 on the [raft-2, raft-3] majority side
      { id: "fault-skew-r2-t2", atTimeMs: 380, type: "CLOCK_SKEW", targetId: "raft-2", offsetMs: 250 },
      // Heal links so Term 2 leader reconciles raft-1 and triggers suffix truncation
      { id: "fault-heal-12", atTimeMs: 1_250, type: "LINK_RECONNECT", targetId: "link-raft-1-raft-2", direction: "BOTH" },
      { id: "fault-heal-13", atTimeMs: 1_250, type: "LINK_RECONNECT", targetId: "link-raft-1-raft-3", direction: "BOTH" }
    ]
  })
};
