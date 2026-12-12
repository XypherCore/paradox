import type { ReferenceLab } from "../types.js";
import { createBidirectionalLink } from "./replication-helpers.js";
import {
  buildRaftClusterNodesAndMeshLinks,
  createConsensusDefinition
} from "./consensus-helpers.js";

const { nodes: clusterNodes, links: clusterLinks } = buildRaftClusterNodesAndMeshLinks({
  nodeIds: ["raft-1", "raft-2", "raft-3"],
  heartbeatIntervalMs: 85,
  electionTimeoutMinMs: 340,
  electionTimeoutMaxMs: 560,
  diskFlushLatencyMs: 18,
  readConsistency: "READ_AS_LOG_ENTRY"
});

export const LAB_CONS_COUNTERFACTUAL_COMPARISON: ReferenceLab = {
  id: "29-cons-counterfactual-comparison",
  slug: "cons-counterfactual-comparison",
  title: "29 — Consensus: Counterfactual Timeout & Read-Policy Comparison",
  difficulty: "Intermediate",
  summary:
    "Conservative consensus election timers (340–560ms) and 18ms fsync latency delay failover after initial leader crash; branching with UPDATE_CONSENSUS_CONFIG recovers faster under identical workload and fault timing.",
  learningObjectives: [
    "Branch an active consensus simulation using UPDATE_CONSENSUS_CONFIG before an expected leader outage.",
    "Quantify counterfactual deltas across failover time, timeout rate, commit index progress, and invariant parity.",
    "Verify branch isolation preserves independent RaftInvariantMonitor ledgers across trunk and counterfactual branches."
  ],
  expectedObservations: [
    "Trunk sluggish election window experiences multiple client timeouts during leader failover recovery.",
    "Tightening heartbeatIntervalMs, electionTimeoutMinMs/MaxMs, and diskFlushLatencyMs accelerates failover recovery cleanly.",
    "BranchConsensusComparison exposes divergence timestamp, commit/application deltas, and zero safety violations."
  ],
  definition: createConsensusDefinition({
    metadata: {
      id: "29-cons-counterfactual-comparison",
      name: "Counterfactual Raft Timeout Tuning Comparison",
      description: "Baseline sluggish consensus timeouts designed for UPDATE_CONSENSUS_CONFIG counterfactual branching."
    },
    seed: "paradox-cons-lab-29-v1",
    termination: {
      maxVirtualTimeMs: 3_400,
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
        label: "Workload Client",
        position: { x: 80, y: 165 },
        config: {
          targetId: "raft-1",
          consensusPeerIds: ["raft-1", "raft-2", "raft-3"],
          raftReadConsistency: "READ_AS_LOG_ENTRY",
          arrivalPattern: "finite_batch",
          rateRps: 15,
          maxRequests: 40,
          requestTimeoutMs: 750,
          readRatio: 0.3,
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
      // Trigger raft-1 to lead initially so crash hits the elected Term 1 leader cleanly
      { id: "fault-skew-r1", atTimeMs: 10, type: "CLOCK_SKEW", targetId: "raft-1", offsetMs: 420 },
      { id: "fault-crash-r1", atTimeMs: 750, type: "NODE_CRASH", targetId: "raft-1" },
      { id: "fault-rec-r1", atTimeMs: 2_050, type: "NODE_RECOVER", targetId: "raft-1" }
    ]
  })
};
