import { describe, expect, it } from "vitest";
import {
  PARADOX_CORE_VERSION,
  Sfc32Prng,
  SimulationEngine,
  asSimTimeUs,
  msToUs
} from "@paradox/core";
import { BidirectionalNetworkLinkComponent, LinkDirectory } from "@paradox/components";
import { FaultSchedulerComponent, type ScheduledFault } from "@paradox/faults";
import { TraceStore } from "@paradox/trace";
import {
  RaftInvariantMonitor,
  RaftNodeComponent,
  computeRaftCommandDigest,
  runBoundedRaftStateExploration,
  type RaftLogEntry
} from "../src/index.js";

const tUs = (ms: number) => asSimTimeUs(ms * 1000);

const makeEntry = (index: number, term: number, key: string, value: string): RaftLogEntry => ({
  index,
  term,
  entryKind: "WRITE",
  key,
  value,
  requestId: `req-${String(index)}`,
  commandDigest: computeRaftCommandDigest("WRITE", key, value, `req-${String(index)}`)
});

describe("v0.7.0 P7.3 D-05b monitor hardening & D-06b explorer enrichment", () => {
  it("rejects forged quorumSize, unverified durable voters, and unverified commit peers (D-05b)", () => {
    const mon = new RaftInvariantMonitor();
    const e1 = makeEntry(1, 1, "k1", "v1");

    // Register 3 nodes
    for (const id of ["n1", "n2", "n3"]) {
      mon.recordObservation({
        kind: "NODE_REGISTERED",
        clusterId: "c1",
        branchId: "trunk",
        nodeId: id,
        storageMode: "DURABLE_ATOMIC_FSYNC",
        timestampUs: tUs(0),
        eventSeq: 1
      });
    }

    // n1 durably votes for n1; n2 durably votes for n3 (NOT n1!)
    mon.recordObservation({ kind: "PERSISTENCE_STARTED", clusterId: "c1", branchId: "trunk", nodeId: "n1", persistId: "p1", persistKind: "VOTE", term: 1, crashGeneration: 1, votedFor: "n1", timestampUs: tUs(1), eventSeq: 2 });
    mon.recordObservation({ kind: "PERSISTENCE_COMPLETED", clusterId: "c1", branchId: "trunk", nodeId: "n1", persistId: "p1", success: true, crashGeneration: 1, timestampUs: tUs(2), eventSeq: 3 });
    mon.recordObservation({ kind: "PERSISTENCE_STARTED", clusterId: "c1", branchId: "trunk", nodeId: "n2", persistId: "p2", persistKind: "VOTE", term: 1, crashGeneration: 1, votedFor: "n3", timestampUs: tUs(1), eventSeq: 4 });
    mon.recordObservation({ kind: "PERSISTENCE_COMPLETED", clusterId: "c1", branchId: "trunk", nodeId: "n2", persistId: "p2", success: true, crashGeneration: 1, timestampUs: tUs(2), eventSeq: 5 });

    // Forged quorumSize=1 AND unverified voter n2
    const electionViols = mon.recordObservation({
      kind: "LEADERSHIP_ACQUIRED",
      clusterId: "c1",
      branchId: "trunk",
      leaderId: "n1",
      term: 1,
      log: [e1],
      voterIds: ["n1", "n2"],
      quorumSize: 1,
      timestampUs: tUs(3),
      eventSeq: 6
    });
    expect(electionViols.map((v) => v.code)).toContain("FORGED_QUORUM_SIZE");
    expect(electionViols.map((v) => v.code)).toContain("UNVERIFIED_QUORUM_VOTER");

    // n2 durably has an EMPTY log; n1 commits claiming n2 matched
    mon.recordObservation({ kind: "PERSISTENCE_STARTED", clusterId: "c1", branchId: "trunk", nodeId: "n2", persistId: "p3", persistKind: "LOG_APPEND", term: 1, crashGeneration: 1, log: [], timestampUs: tUs(4), eventSeq: 7 });
    mon.recordObservation({ kind: "PERSISTENCE_COMPLETED", clusterId: "c1", branchId: "trunk", nodeId: "n2", persistId: "p3", success: true, crashGeneration: 1, timestampUs: tUs(5), eventSeq: 8 });
    const commitViols = mon.recordObservation({
      kind: "ENTRY_COMMITTED",
      clusterId: "c1",
      branchId: "trunk",
      nodeId: "n1",
      index: 1,
      entryTerm: 1,
      commitTerm: 1,
      commandDigest: e1.commandDigest,
      matchedNodeIds: ["n1", "n2"],
      quorumSize: 2,
      timestampUs: tUs(6),
      eventSeq: 9
    });
    expect(commitViols.map((v) => v.code)).toContain("UNVERIFIED_COMMIT_MATCH");
  });

  it("marks evicted committedEntries apply as incompleteEvidence instead of false-positive UNCOMMITTED_ENTRY_APPLIED (D-05b)", () => {
    const mon = new RaftInvariantMonitor({ maxHistoryEntries: 2 });
    const e1 = makeEntry(1, 1, "k", "1");
    const e2 = makeEntry(2, 1, "k", "2");
    const e3 = makeEntry(3, 1, "k", "3");

    for (const [idx, e] of [[1, e1], [2, e2], [3, e3]] as const) {
      mon.recordObservation({
        kind: "ENTRY_COMMITTED",
        clusterId: "c1",
        branchId: "trunk",
        nodeId: "n1",
        index: idx,
        entryTerm: 1,
        commitTerm: 1,
        commandDigest: e.commandDigest,
        timestampUs: tUs(idx),
        eventSeq: idx
      });
    }

    // Index 1 was evicted when index 3 committed (maxHistoryEntries=2)
    const applyViols = mon.recordObservation({
      kind: "ENTRY_APPLIED",
      clusterId: "c1",
      branchId: "trunk",
      nodeId: "n2",
      index: 1,
      term: 1,
      commandDigest: e1.commandDigest,
      resultDigest: "res-1",
      timestampUs: tUs(4),
      eventSeq: 4
    });
    expect(applyViols.map((v) => v.code)).not.toContain("UNCOMMITTED_ENTRY_APPLIED");
    const cluster = mon.getReport().clusters[0];
    expect(cluster?.incompleteEvidence).toBe(true);
    expect(cluster?.evidenceGaps).toContain("COMMIT_HISTORY_EVICTED_FOR_APPLY");
  });

  it("discloses maxEventsPerStep, explicit abstractions, and read actions in bounded explorer (D-06b)", () => {
    const report = runBoundedRaftStateExploration({
      bounds: {
        nodeIds: ["r1", "r2", "r3"],
        maxTerm: 3,
        maxClientOps: 2,
        maxDepth: 6,
        maxExploredStates: 100,
        stepEpochMs: 90,
        maxEventsPerStep: 120,
        seed: "p73-explorer-unit"
      },
      strategy: "BFS"
    });
    expect(report.exhaustiveVerificationClaimed).toBe(false);
    expect(report.maxEventsPerStep).toBe(120);
    expect(report.abstractionsDisclosed.length).toBeGreaterThanOrEqual(3);
    expect(report.invariantViolations).toEqual([]);
  });

  it("prevents p73-deep-seed-44 election-time volatileLog/durableState divergence (D-15 regression)", () => {
    // Promoted from the P7.3 300-seed deep campaign to a permanent regression case:
    // CLOCK_SKEW triggered n3 term-2 election while term-1 LOG_APPEND was in-flight on disk.
    const nodeIds = ["n1", "n2", "n3"];
    const trace = new TraceStore({ maxTraceEvents: 2_000 });
    const engine = new SimulationEngine({
      engineVersion: PARADOX_CORE_VERSION,
      experimentSchemaVersion: "1.3.0",
      masterSeed: "p73-deep-seed-44",
      traceRecorder: trace,
      termination: { maxVirtualTimeUs: msToUs(2_600), stopWhenIdle: false }
    });
    const links = new LinkDirectory();
    const monitor = new RaftInvariantMonitor();
    engine.registerSystemComponent(monitor);

    for (const id of nodeIds) {
      engine.registerComponent(
        new RaftNodeComponent({
          id,
          clusterId: "p73-cluster",
          branchId: "trunk",
          clusterNodeIds: nodeIds,
          storageMode: "DURABLE_ATOMIC_FSYNC",
          readConsistency: "READ_AS_LOG_ENTRY",
          heartbeatIntervalMs: 30,
          electionTimeoutMinMs: 90,
          electionTimeoutMaxMs: 170,
          diskFlushLatencyMs: 1,
          links,
          invariantMonitor: monitor
        })
      );
    }

    const peerLinkIds: string[] = [];
    for (let i = 0; i < nodeIds.length; i += 1) {
      for (let j = i + 1; j < nodeIds.length; j += 1) {
        const lid = `link-${nodeIds[i]!}-${nodeIds[j]!}`;
        peerLinkIds.push(lid);
        links.register(lid, nodeIds[i]!, nodeIds[j]!);
        engine.registerComponent(
          new BidirectionalNetworkLinkComponent({
            id: lid,
            sourceId: nodeIds[i]!,
            targetId: nodeIds[j]!,
            forward: { baseLatencyMs: 3, jitterMs: 1, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
            reverse: { baseLatencyMs: 3, jitterMs: 1, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
          })
        );
      }
    }

    const prng = Sfc32Prng.fromSeed("p73-deep-seed-44", "p73-faults");
    const nextInt = (a: number, b: number) => a + (prng.nextUint32() % (b - a + 1));
    const faults: ScheduledFault[] = [];
    for (let k = 0; k < 10; k += 1) {
      const atTimeMs = 30 + k * 95 + nextInt(0, 35);
      const roll = prng.nextUint32() % 6;
      const linkId = peerLinkIds[prng.nextUint32() % peerLinkIds.length]!;
      const nodeId = nodeIds[prng.nextUint32() % nodeIds.length]!;
      const dir = (["FORWARD", "REVERSE", "BOTH"] as const)[prng.nextUint32() % 3]!;
      if (roll === 0) faults.push({ id: `d${String(k)}`, atTimeMs, type: "LINK_DISCONNECT", targetId: linkId, direction: dir });
      else if (roll === 1) faults.push({ id: `l${String(k)}`, atTimeMs, type: "LINK_PACKET_LOSS", targetId: linkId, direction: dir, packetLossRate: 0.25, durationMs: 220 });
      else if (roll === 2) {
        faults.push({ id: `c${String(k)}`, atTimeMs, type: "NODE_CRASH", targetId: nodeId });
        faults.push({ id: `r${String(k)}`, atTimeMs: atTimeMs + nextInt(90, 220), type: "NODE_RECOVER", targetId: nodeId });
      } else if (roll === 3) {
        faults.push({ id: `s${String(k)}`, atTimeMs, type: "CLOCK_SKEW", targetId: nodeId, offsetMs: (prng.nextUint32() % 2 === 0 ? 1 : -1) * nextInt(60, 220), driftPpm: 5_000, durationMs: 300 });
      } else if (roll === 4) {
        faults.push({ id: `ds${String(k)}`, atTimeMs, type: "DISK_SLOW_IO", targetId: nodeId, addedLatencyMs: nextInt(12, 35), jitterMs: 5, ioScope: "WRITES_ONLY", durationMs: 240 });
      } else {
        faults.push({ id: `df${String(k)}`, atTimeMs, type: "DISK_FAILURE", targetId: nodeId, mode: prng.nextUint32() % 2 === 0 ? "FAIL_WRITES" : "FAIL_ALL_IO", durationMs: 180 });
      }
    }
    engine.registerSystemComponent(new FaultSchedulerComponent(faults));
    const res = engine.runToCompletion();
    expect(res.status).toBe("COMPLETED_BY_CONDITION");
    expect(monitor.getReport().totalViolations).toBe(0);
  });
});
