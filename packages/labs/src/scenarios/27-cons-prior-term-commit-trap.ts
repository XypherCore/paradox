import type { ReferenceLab } from "../types.js";
import { createBidirectionalLink } from "./replication-helpers.js";
import {
  buildRaftClusterNodesAndMeshLinks,
  createConsensusDefinition
} from "./consensus-helpers.js";

const nodeIds = ["raft-1", "raft-2", "raft-3", "raft-4", "raft-5"] as const;
const { nodes: clusterNodes, links: clusterLinks } = buildRaftClusterNodesAndMeshLinks({
  nodeIds,
  heartbeatIntervalMs: 40,
  electionTimeoutMinMs: 280,
  electionTimeoutMaxMs: 420,
  diskFlushLatencyMs: 2,
  readConsistency: "READ_AS_LOG_ENTRY"
});

export const LAB_CONS_PRIOR_TERM_COMMIT_TRAP: ReferenceLab = {
  id: "27-cons-prior-term-commit-trap",
  slug: "cons-prior-term-commit-trap",
  title: "27 — Consensus: Ongaro Figure 8 Indirect Commit Rule",
  difficulty: "Failure Analysis",
  summary:
    "Models Ongaro & Ousterhout Figure 8: Term 1 entries replicated to a minority pair before leader crash survive on raft-2's log, win Term 2 election by log freshness, and commit only indirectly when Term 2's own log entry reaches majority quorum.",
  learningObjectives: [
    "Understand why a Raft leader must never commit prior-term entries purely by counting replicas.",
    "Observe how log freshness restrictions guarantee the new leader carries surviving prior-term entries.",
    "Verify that current-term NOOP/entry commitment indirectly commits older-term prefixes safely."
  ],
  expectedObservations: [
    "Partitioned pair [raft-1, raft-2] replicates an uncommitted Term 1 write without reaching quorum 3.",
    "After raft-1 crashes and raft-2 heals into [raft-2, raft-3, raft-4, raft-5], raft-2 wins Term 2 via longer Term 1 log.",
    "Term 1 entries commit indirectly across the cluster once Term 2's NOOP reaches majority quorum."
  ],
  definition: createConsensusDefinition({
    metadata: {
      id: "27-cons-prior-term-commit-trap",
      name: "Prior-Term Commit Trap (Figure 8)",
      description: "Demonstrates Raft Section 5.4.2 indirect commitment of surviving prior-term entries."
    },
    seed: "paradox-cons-lab-27-v1",
    termination: {
      maxVirtualTimeMs: 3_000,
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
        id: "client-fig8",
        kind: "client",
        label: "Figure-8 Workload Client",
        position: { x: 75, y: 165 },
        config: {
          targetId: "raft-1",
          consensusPeerIds: [...nodeIds],
          raftReadConsistency: "READ_AS_LOG_ENTRY",
          arrivalPattern: "finite_batch",
          rateRps: 20,
          maxRequests: 24,
          requestTimeoutMs: 900,
          readRatio: 0.1,
          keySpaceSize: 4
        }
      }
    ],
    links: [
      ...clusterLinks,
      ...nodeIds.map((id) => createBidirectionalLink(`link-c-${id}`, "client-fig8", id, 2))
    ],
    faults: [
      // 1. Elect raft-1 rapidly in Term 1 via large forward local skew
      { id: "fault-skew-r1", atTimeMs: 10, type: "CLOCK_SKEW", targetId: "raft-1", offsetMs: 500 },
      // 2. Partition {raft-1, raft-2} from {raft-3, raft-4, raft-5} before minority Term 1 writes arrive
      { id: "fault-cut-13", atTimeMs: 160, type: "LINK_DISCONNECT", targetId: "link-raft-1-raft-3", direction: "BOTH" },
      { id: "fault-cut-14", atTimeMs: 160, type: "LINK_DISCONNECT", targetId: "link-raft-1-raft-4", direction: "BOTH" },
      { id: "fault-cut-15", atTimeMs: 160, type: "LINK_DISCONNECT", targetId: "link-raft-1-raft-5", direction: "BOTH" },
      { id: "fault-cut-23", atTimeMs: 160, type: "LINK_DISCONNECT", targetId: "link-raft-2-raft-3", direction: "BOTH" },
      { id: "fault-cut-24", atTimeMs: 160, type: "LINK_DISCONNECT", targetId: "link-raft-2-raft-4", direction: "BOTH" },
      { id: "fault-cut-25", atTimeMs: 160, type: "LINK_DISCONNECT", targetId: "link-raft-2-raft-5", direction: "BOTH" },
      // 3. Crash raft-1 at 340ms (with Term 1 writes stored only on raft-1 and raft-2, uncommitted!)
      { id: "fault-crash-r1", atTimeMs: 340, type: "NODE_CRASH", targetId: "raft-1" },
      // 4. Heal raft-2 connectivity and trigger raft-2 Term 2 candidacy BEFORE 3/4/5 time out
      { id: "fault-heal-23", atTimeMs: 350, type: "LINK_RECONNECT", targetId: "link-raft-2-raft-3", direction: "BOTH" },
      { id: "fault-heal-24", atTimeMs: 350, type: "LINK_RECONNECT", targetId: "link-raft-2-raft-4", direction: "BOTH" },
      { id: "fault-heal-25", atTimeMs: 350, type: "LINK_RECONNECT", targetId: "link-raft-2-raft-5", direction: "BOTH" },
      { id: "fault-skew-r2", atTimeMs: 360, type: "CLOCK_SKEW", targetId: "raft-2", offsetMs: 500 },
      // 5. Heal remaining cluster links and recover raft-1 at 1300ms
      { id: "fault-heal-13", atTimeMs: 1_300, type: "LINK_RECONNECT", targetId: "link-raft-1-raft-3", direction: "BOTH" },
      { id: "fault-heal-14", atTimeMs: 1_300, type: "LINK_RECONNECT", targetId: "link-raft-1-raft-4", direction: "BOTH" },
      { id: "fault-heal-15", atTimeMs: 1_300, type: "LINK_RECONNECT", targetId: "link-raft-1-raft-5", direction: "BOTH" },
      { id: "fault-rec-r1", atTimeMs: 1_320, type: "NODE_RECOVER", targetId: "raft-1" }
    ]
  })
};
