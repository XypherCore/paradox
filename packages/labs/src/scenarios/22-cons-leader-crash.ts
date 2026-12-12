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

export const LAB_CONS_LEADER_CRASH: ReferenceLab = {
  id: "22-cons-leader-crash",
  slug: "cons-leader-crash",
  title: "22 — Consensus: 5-Node Failover & Leader Re-Election",
  difficulty: "Failure Analysis",
  summary:
    "A 5-node Raft cluster elects an initial leader via an ApplicationServer gateway, loses two peers sequentially (including the leader), re-elects a survivor, and finishes commits cleanly.",
  learningObjectives: [
    "Observe 5-node fault tolerance (f = 2) continuing quorum progress when survivors retain >= 3 nodes.",
    "Trace Leader election re-triggering on followers after heartbeat silence crosses randomized election timeouts.",
    "Verify recovering crashed nodes restore durable term, vote, and log entries from fsync storage before rejoining."
  ],
  expectedObservations: [
    "Cluster advances from Term 1 into Term >= 2 upon scheduled crash of active nodes.",
    "At least 3 remaining healthy nodes commit subsequent operations routed through ApplicationServer.",
    "Recovered node catches up commitIndex and lastApplied without any Leader Completeness violation."
  ],
  definition: createConsensusDefinition({
    metadata: {
      id: "22-cons-leader-crash",
      name: "5-Node Raft Leader Crash & Failover",
      description: "Leader crash during active client traffic handled cleanly by 5-node quorum re-election."
    },
    seed: "paradox-cons-lab-22-v1",
    termination: {
      maxVirtualTimeMs: 3_200,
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
        id: "app-1",
        kind: "app_server",
        label: "Consensus Gateway",
        position: { x: 220, y: 165 },
        config: {
          serviceTimeMs: 2,
          maxConcurrency: 16,
          maxQueueDepth: 32,
          downstreamTargetId: "raft-1",
          downstreamConsensusTargets: [...nodeIds],
          downstreamTimeoutMs: 750,
          raftReadConsistency: "READ_AS_LOG_ENTRY"
        }
      },
      {
        id: "client-1",
        kind: "client",
        label: "Workload Client",
        position: { x: 60, y: 165 },
        config: {
          targetId: "app-1",
          arrivalPattern: "finite_batch",
          rateRps: 20,
          maxRequests: 40,
          requestTimeoutMs: 900,
          readRatio: 0.3,
          keySpaceSize: 6
        }
      }
    ],
    links: [
      ...clusterLinks,
      createBidirectionalLink("link-c-app", "client-1", "app-1", 1),
      ...nodeIds.map((id) => createBidirectionalLink(`link-app-${id}`, "app-1", id, 2))
    ],
    faults: [
      // Sequential crashes guarantee killing whichever of raft-1..raft-5 leads initially while preserving >= 3 nodes quorum, wait: crash 1 node at 650ms, recover at 1500ms, crash another at 1750ms, recover at 2350ms
      { id: "fault-crash-r1", atTimeMs: 650, type: "NODE_CRASH", targetId: "raft-1" },
      { id: "fault-crash-r2", atTimeMs: 700, type: "NODE_CRASH", targetId: "raft-2" },
      { id: "fault-recover-r1", atTimeMs: 1_550, type: "NODE_RECOVER", targetId: "raft-1" },
      { id: "fault-recover-r2", atTimeMs: 1_650, type: "NODE_RECOVER", targetId: "raft-2" },
      { id: "fault-crash-r3", atTimeMs: 1_850, type: "NODE_CRASH", targetId: "raft-3" },
      { id: "fault-recover-r3", atTimeMs: 2_350, type: "NODE_RECOVER", targetId: "raft-3" }
    ]
  })
};
