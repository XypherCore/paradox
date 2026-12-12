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
  electionTimeoutMaxMs: 160,
  diskFlushLatencyMs: 2,
  readConsistency: "READ_AS_LOG_ENTRY"
});

export const LAB_CONS_MAJORITY_RECOVERY: ReferenceLab = {
  id: "24-cons-majority-recovery",
  slug: "cons-majority-recovery",
  title: "24 — Consensus: Partition Healing & Log Convergence",
  difficulty: "Intermediate",
  summary:
    "Full cluster partition temporarily halts all consensus progress without a quorum; healing two links restores majority connectivity, enabling re-election and catch-up convergence.",
  learningObjectives: [
    "Observe complete write unavailability when no partition contains a majority quorum (1-1-1 isolation).",
    "Distinguish safety preservation during total outage from conditional liveness after quorum restoration.",
    "Verify full AppendEntries catch-up and identical replicated logs once all links heal."
  ],
  expectedObservations: [
    "During total isolation [450ms..1350ms], no node can elect or commit entries.",
    "After links reconnect at t=1350ms, one node wins a new term election and commits queued client writes.",
    "All 3 cluster members converge to identical commitIndex, lastApplied, and durable log entries."
  ],
  definition: createConsensusDefinition({
    metadata: {
      id: "24-cons-majority-recovery",
      name: "Total Partition & Majority Quorum Recovery",
      description: "All nodes isolated into singletons, then healed back into a converging majority quorum."
    },
    seed: "paradox-cons-lab-24-v1",
    termination: {
      maxVirtualTimeMs: 3_000,
      stopWhenIdle: false
    },
    limits: {
      maxVirtualTimeMs: 12_000,
      maxSimulationEvents: 200_000,
      maxPendingEvents: 15_000,
      maxTraceEvents: 30_000,
      maxTrackedRequestLatencies: 15_000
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
          rateRps: 18,
          maxRequests: 42,
          requestTimeoutMs: 750,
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
      // Break all 3 links at 450ms -> zero quorum anywhere -> heal all links at 1350ms
      { id: "fault-iso-12", atTimeMs: 450, type: "LINK_DISCONNECT", targetId: "link-raft-1-raft-2", direction: "BOTH" },
      { id: "fault-iso-13", atTimeMs: 450, type: "LINK_DISCONNECT", targetId: "link-raft-1-raft-3", direction: "BOTH" },
      { id: "fault-iso-23", atTimeMs: 450, type: "LINK_DISCONNECT", targetId: "link-raft-2-raft-3", direction: "BOTH" },
      { id: "fault-heal-12", atTimeMs: 1_350, type: "LINK_RECONNECT", targetId: "link-raft-1-raft-2", direction: "BOTH" },
      { id: "fault-heal-13", atTimeMs: 1_350, type: "LINK_RECONNECT", targetId: "link-raft-1-raft-3", direction: "BOTH" },
      { id: "fault-heal-23", atTimeMs: 1_350, type: "LINK_RECONNECT", targetId: "link-raft-2-raft-3", direction: "BOTH" }
    ]
  })
};
