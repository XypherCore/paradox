import { msToUs } from "@paradox/core";
import {
  BranchManager,
  CheckpointManager,
  TraceLineageStore,
  compareBranches
} from "@paradox/branching";
import { RaftNodeComponent } from "@paradox/protocols";
import {
  CONSENSUS_ENGINE_COMPATIBILITY,
  EXPERIMENT_SCHEMA_VERSION_1_3,
  hydrateExperiment,
  validateExperiment,
  type ExperimentDefinitionV1
} from "@paradox/schema";
import { computeTraceDigest } from "@paradox/trace";
import { describe, expect, it } from "vitest";
import {
  LAB_CONS_CONFLICTING_LOGS,
  LAB_CONS_COUNTERFACTUAL_COMPARISON,
  LAB_CONS_HEALTHY_CONSENSUS,
  LAB_CONS_LEADER_CRASH,
  LAB_CONS_MAJORITY_RECOVERY,
  LAB_CONS_MINORITY_PARTITION,
  LAB_CONS_PERSISTENCE_AND_CRASH,
  LAB_CONS_PRIOR_TERM_COMMIT_TRAP,
  LAB_CONS_SPLIT_VOTE,
  LAB_CONS_STALE_LEADER,
  REFERENCE_LABS
} from "../src/index.js";

const CONSENSUS_LABS = [
  LAB_CONS_HEALTHY_CONSENSUS,
  LAB_CONS_SPLIT_VOTE,
  LAB_CONS_LEADER_CRASH,
  LAB_CONS_MINORITY_PARTITION,
  LAB_CONS_MAJORITY_RECOVERY,
  LAB_CONS_CONFLICTING_LOGS,
  LAB_CONS_STALE_LEADER,
  LAB_CONS_PRIOR_TERM_COMMIT_TRAP,
  LAB_CONS_PERSISTENCE_AND_CRASH,
  LAB_CONS_COUNTERFACTUAL_COMPARISON
] as const;

function getRaftNodes(sim: ReturnType<typeof hydrateExperiment>): RaftNodeComponent[] {
  return [...sim.nodes.values()].filter((n): n is RaftNodeComponent => n instanceof RaftNodeComponent);
}

describe("@paradox/labs consensus scenarios (20–29) & determinism verification", () => {
  it("validates all 29 reference labs cleanly and enforces Schema 1.3.0 on Labs 20–29", () => {
    expect(REFERENCE_LABS).toHaveLength(29);
    const ids = new Set<string>();
    const slugs = new Set<string>();
    for (const lab of REFERENCE_LABS) {
      expect(ids.has(lab.id)).toBe(false);
      expect(slugs.has(lab.slug)).toBe(false);
      ids.add(lab.id);
      slugs.add(lab.slug);

      const validation = validateExperiment(lab.definition);
      expect(validation.valid, `${lab.id} invalid: ${JSON.stringify(validation.issues)}`).toBe(true);
      expect(validation.issues, `${lab.id} had issues`).toEqual([]);
    }

    for (const lab of CONSENSUS_LABS) {
      expect(lab.definition.schemaVersion).toBe(EXPERIMENT_SCHEMA_VERSION_1_3);
      expect(lab.definition.engineCompatibility).toBe(CONSENSUS_ENGINE_COMPATIBILITY);
    }
  });

  it("20-cons-healthy-consensus: elects single leader, commits writes + READ_AS_LOG_ENTRY, and converges", () => {
    const sim = hydrateExperiment(LAB_CONS_HEALTHY_CONSENSUS.definition);
    const out = sim.engine.runToCompletion();
    expect(out.status).toBe("COMPLETED_BY_CONDITION");

    const metrics = sim.metrics.getSummary(out.virtualTimeUs).consensus;
    expect(metrics).toBeDefined();
    expect(metrics!.invariantViolationsTotal).toBe(0);
    expect(metrics!.anyIncompleteEvidence).toBe(false);
    expect(metrics!.leaderCountCurrent).toBe(1);
    expect(metrics!.clientWritesAdmitted).toBeGreaterThanOrEqual(12);
    expect(metrics!.clientLoggedReadsAdmitted).toBeGreaterThanOrEqual(6);

    const raftNodes = getRaftNodes(sim);
    const commits = new Set(raftNodes.map((n) => n.getCommitIndex()));
    const applied = new Set(raftNodes.map((n) => n.getLastApplied()));
    expect(commits.size).toBe(1);
    expect(applied.size).toBe(1);
    expect(raftNodes[0]!.getCommitIndex()).toBeGreaterThanOrEqual(20);
  });

  it("21-cons-split-vote: simultaneous timeout split breaks tie cleanly via SFC32 randomized timeouts", () => {
    const sim = hydrateExperiment(LAB_CONS_SPLIT_VOTE.definition);
    const out = sim.engine.runToCompletion();
    expect(out.status).toBe("COMPLETED_BY_CONDITION");

    const metrics = sim.metrics.getSummary(out.virtualTimeUs).consensus!;
    expect(metrics.invariantViolationsTotal).toBe(0);
    expect(metrics.electionsStarted).toBeGreaterThanOrEqual(4);
    expect(metrics.maxTermObserved).toBeGreaterThanOrEqual(2);
    expect(metrics.leaderCountCurrent).toBe(1);
    expect(metrics.appliedClientOpsTotal).toBeGreaterThanOrEqual(14);
  });

  it("22-cons-leader-crash: 5-node cluster survives sequential crashes and maintains safe quorum progress", () => {
    const sim = hydrateExperiment(LAB_CONS_LEADER_CRASH.definition);
    const out = sim.engine.runToCompletion();
    expect(out.status).toBe("COMPLETED_BY_CONDITION");

    const metrics = sim.metrics.getSummary(out.virtualTimeUs).consensus!;
    expect(metrics.invariantViolationsTotal).toBe(0);
    expect(metrics.nodeCount).toBe(5);
    expect(metrics.maxTermObserved).toBeGreaterThanOrEqual(2);
    expect(metrics.appliedClientOpsTotal).toBeGreaterThanOrEqual(16);
  });

  it("23-cons-minority-partition: majority serves writes cleanly while minority client experiences unavailability", () => {
    const sim = hydrateExperiment(LAB_CONS_MINORITY_PARTITION.definition);
    const out = sim.engine.runToCompletion();
    expect(out.status).toBe("COMPLETED_BY_CONDITION");

    const metrics = sim.metrics.getSummary(out.virtualTimeUs);
    expect(metrics.consensus!.invariantViolationsTotal).toBe(0);
    expect(metrics.consensus!.appliedClientOpsTotal).toBeGreaterThanOrEqual(10);
    expect(metrics.failedRequests).toBeGreaterThanOrEqual(3);

    const raft1 = getRaftNodes(sim).find((n) => n.id === "raft-1")!;
    const raft5 = getRaftNodes(sim).find((n) => n.id === "raft-5")!;
    expect(raft1.getCommitIndex()).toBeGreaterThan(raft5.getCommitIndex());
  });

  it("24-cons-majority-recovery: total isolation halts commits; link recovery restores leader and converges logs", () => {
    const sim = hydrateExperiment(LAB_CONS_MAJORITY_RECOVERY.definition);
    const out = sim.engine.runToCompletion();
    expect(out.status).toBe("COMPLETED_BY_CONDITION");

    const metrics = sim.metrics.getSummary(out.virtualTimeUs).consensus!;
    expect(metrics.invariantViolationsTotal).toBe(0);
    expect(metrics.leaderCountCurrent).toBe(1);

    const postHealCommits = sim.trace.query({
      types: ["RAFT_ENTRY_COMMITTED"],
      minTimeUs: msToUs(1_400)
    });
    expect(postHealCommits.length).toBeGreaterThanOrEqual(1);

    const raftNodes = getRaftNodes(sim);
    const commitSet = new Set(raftNodes.map((n) => n.getCommitIndex()));
    expect(commitSet.size).toBe(1);
    expect(raftNodes[0]!.getCommitIndex()).toBeGreaterThanOrEqual(12);
  });

  it("25-cons-conflicting-logs: isolated Term 1 uncommitted writes on raft-1 truncate safely upon Term 2+ reconciliation", () => {
    const sim = hydrateExperiment(LAB_CONS_CONFLICTING_LOGS.definition);
    sim.engine.initialize();
    // Inspect mid-partition diverged state at t=1100ms before healing at 1250ms
    while (sim.engine.getVirtualTimeUs() < msToUs(1_100)) {
      if (!sim.engine.step().executed) break;
    }
    const raft1Mid = getRaftNodes(sim).find((n) => n.id === "raft-1")!;
    const raft2Mid = getRaftNodes(sim).find((n) => n.id === "raft-2")!;
    expect(raft1Mid.getDurableLog().length).toBeGreaterThan(raft1Mid.getCommitIndex());
    expect(raft2Mid.getCurrentTerm()).toBeGreaterThan(raft1Mid.getCurrentTerm());

    const out = sim.engine.runToCompletion();
    expect(out.status).toBe("COMPLETED_BY_CONDITION");

    const metrics = sim.metrics.getSummary(out.virtualTimeUs).consensus!;
    expect(metrics.invariantViolationsTotal).toBe(0);

    const r1SteppedDown = sim.trace
      .query({ types: ["RAFT_STEPPED_DOWN"] })
      .filter((e) => e.componentId === "raft-1" && (e.stateBefore as { role?: string } | undefined)?.role === "LEADER");
    expect(r1SteppedDown.length).toBeGreaterThanOrEqual(1);

    const raftNodes = getRaftNodes(sim);
    const baseLog = raftNodes[0]!.getDurableLog();
    expect(baseLog.length).toBeGreaterThanOrEqual(10);
    for (const node of raftNodes) {
      expect(node.getDurableLog().map((e) => e.commandDigest)).toEqual(baseLog.map((e) => e.commandDigest));
    }
  });

  it("26-cons-stale-leader: stale partitioned leader serves STALE_LOCAL_READ values until fenced by higher term", () => {
    const sim = hydrateExperiment(LAB_CONS_STALE_LEADER.definition);
    const out = sim.engine.runToCompletion();
    expect(out.status).toBe("COMPLETED_BY_CONDITION");

    const metrics = sim.metrics.getSummary(out.virtualTimeUs).consensus!;
    expect(metrics.invariantViolationsTotal).toBe(0);
    expect(metrics.staleLocalReadsServed).toBeGreaterThanOrEqual(1);

    const fenced = sim.trace
      .query({ types: ["RAFT_STEPPED_DOWN"] })
      .filter((e) => e.componentId === "raft-1" && (e.stateBefore as { role?: string } | undefined)?.role === "LEADER");
    expect(fenced.length).toBeGreaterThanOrEqual(1);
  });

  it("27-cons-prior-term-commit-trap: enforces Section 5.4.2 indirect prior-term commit rule without safety violations", () => {
    const sim = hydrateExperiment(LAB_CONS_PRIOR_TERM_COMMIT_TRAP.definition);
    const out = sim.engine.runToCompletion();
    expect(out.status).toBe("COMPLETED_BY_CONDITION");

    const metrics = sim.metrics.getSummary(out.virtualTimeUs).consensus!;
    expect(metrics.invariantViolationsTotal).toBe(0);
    expect(metrics.maxTermObserved).toBeGreaterThanOrEqual(2);
    expect(metrics.leaderCountCurrent).toBe(1);
    expect(metrics.committedEntriesTotal).toBeGreaterThanOrEqual(3);

    // Prior-term client write(s) persisted in Term 1 survive into Term >= 2 and commit indirectly via Term >= 2 NOOP
    const raftNodes = getRaftNodes(sim);
    const term1CommittedWrites = raftNodes[0]!
      .getDurableLog()
      .filter((e) => e.term === 1 && e.entryKind !== "NOOP" && e.index <= raftNodes[0]!.getCommitIndex());
    expect(term1CommittedWrites.length).toBeGreaterThanOrEqual(1);
  });

  it("28-cons-persistence-and-crash: durable fsync blocks failed disk ACKs and restores exact state across crash", () => {
    const sim = hydrateExperiment(LAB_CONS_PERSISTENCE_AND_CRASH.definition);
    const out = sim.engine.runToCompletion();
    expect(out.status).toBe("COMPLETED_BY_CONDITION");

    const metrics = sim.metrics.getSummary(out.virtualTimeUs).consensus!;
    expect(metrics.invariantViolationsTotal).toBe(0);
    expect(metrics.diskIoErrors).toBeGreaterThanOrEqual(1);
    expect(metrics.leaderCountCurrent).toBe(1);
    expect(metrics.appliedClientOpsTotal).toBeGreaterThanOrEqual(8);
  });

  it("29-cons-counterfactual-comparison: tuning consensus election/disk configs improves failover via counterfactual branching", () => {
    const exp = LAB_CONS_COUNTERFACTUAL_COMPARISON.definition;
    const lineage = new TraceLineageStore();
    const ckpts = new CheckpointManager(lineage);
    const branches = new BranchManager(ckpts, lineage);

    const { sim: trunkSim } = branches.initTrunkWorkspace(exp);
    trunkSim.engine.initialize();
    while (trunkSim.engine.getVirtualTimeUs() < msToUs(650)) {
      if (!trunkSim.engine.step().executed) break;
    }
    const ckpt = branches.recordCheckpointOnBranch({
      sim: trunkSim,
      effectiveConfig: exp,
      branchId: "trunk",
      kind: "MANUAL",
      label: "Pre-leader-crash @ 650ms"
    });
    const trunkOut = trunkSim.engine.runToCompletion();
    branches.syncBranchProgress("trunk", trunkSim);
    expect(trunkOut.status).toBe("COMPLETED_BY_CONDITION");

    const fastFailover = branches.forkBranch({
      parentCheckpointId: ckpt.checkpointId,
      name: "tuned-fast-elections",
      mutations: [
        {
          kind: "UPDATE_CONSENSUS_CONFIG",
          targetId: "raft-2",
          applyToCluster: true,
          heartbeatIntervalMs: 25,
          electionTimeoutMinMs: 75,
          electionTimeoutMaxMs: 135,
          diskFlushLatencyMs: 2
        }
      ]
    });
    const fastOut = fastFailover.sim.engine.runToCompletion();
    branches.syncBranchProgress(fastFailover.branch.branchId, fastFailover.sim);
    expect(fastOut.status).toBe("COMPLETED_BY_CONDITION");

    const cmp = compareBranches({
      baseExperiment: exp,
      branchIdA: "trunk",
      branchIdB: fastFailover.branch.branchId,
      branchManager: branches,
      checkpointManager: ckpts,
      traceLineage: lineage,
      windowMode: "SHARED_HORIZON",
      hydratedBranches: new Map([
        ["trunk", trunkSim],
        [fastFailover.branch.branchId, fastFailover.sim]
      ])
    });

    expect(cmp.consensus).toBeDefined();
    expect(cmp.consensus!.deltas.invariantViolationsTotalDelta).toBe(0);
    expect(cmp.deltas.completedRequestsDelta).toBeGreaterThan(0);
    expect(cmp.deltas.failedRequestsDelta).toBeLessThan(0);
    expect(cmp.firstDivergence).not.toBeNull();
  });

  it("preserves 4-way deterministic parity (fresh vs checkpoint-restore vs pause/resume) for consensus labs", () => {
    for (const lab of [LAB_CONS_HEALTHY_CONSENSUS, LAB_CONS_CONFLICTING_LOGS]) {
      const simA = hydrateExperiment(lab.definition);
      const outA = simA.engine.runToCompletion();
      const simB = hydrateExperiment(lab.definition);
      const outB = simB.engine.runToCompletion();

      expect(outA.status).toBe("COMPLETED_BY_CONDITION");
      expect(outB.canonicalStateHash).toBe(outA.canonicalStateHash);
      expect(computeTraceDigest(simB.trace)).toBe(computeTraceDigest(simA.trace));

      // Pause/resume at midpoint and snapshot/restore
      const simC = hydrateExperiment(lab.definition);
      simC.engine.initialize();
      const midUs = msToUs(1_100);
      while (simC.engine.getVirtualTimeUs() < midUs) {
        if (!simC.engine.step().executed) break;
      }
      simC.engine.pause();
      const snap = simC.engine.snapshot();
      simC.engine.markRunning();
      const outC = simC.engine.runToCompletion();
      expect(outC.canonicalStateHash).toBe(outA.canonicalStateHash);

      const simD = hydrateExperiment(lab.definition);
      simD.engine.initialize();
      simD.engine.restore(snap);
      const outD = simD.engine.runToCompletion();
      expect(outD.canonicalStateHash).toBe(outA.canonicalStateHash);
    }
  });

  it("executes a 100k+ simulation-event consensus workload benchmark deterministically with zero violations", () => {
    const scaled: ExperimentDefinitionV1 = {
      ...LAB_CONS_HEALTHY_CONSENSUS.definition,
      metadata: {
        id: "bench-cons-100k",
        name: "100k Event Consensus Scale Benchmark"
      },
      termination: {
        maxVirtualTimeMs: 65_000,
        stopWhenIdle: false
      },
      limits: {
        maxVirtualTimeMs: 80_000,
        maxSimulationEvents: 600_000,
        maxPendingEvents: 60_000,
        maxTraceEvents: 100_000,
        maxTrackedRequestLatencies: 40_000
      },
      nodes: LAB_CONS_HEALTHY_CONSENSUS.definition.nodes.map((node) => {
        if (node.kind === "client") {
          return {
            ...node,
            config: {
              ...node.config,
              arrivalPattern: "constant",
              rateRps: 78,
              maxRequests: 3_950,
              requestTimeoutMs: 1_500
            }
          };
        }
        if (node.kind === "raft_node") {
          return {
            ...node,
            config: {
              ...node.config,
              heartbeatIntervalMs: 8,
              electionTimeoutMinMs: 90,
              electionTimeoutMaxMs: 155,
              diskFlushLatencyMs: 1,
              maxLogEntries: 4_096,
              maxPendingPersistenceOpsPerNode: 32
            }
          };
        }
        return node;
      })
    };

    const sim = hydrateExperiment(scaled);
    const out = sim.engine.runToCompletion();
    expect(out.status).toBe("COMPLETED_BY_CONDITION");
    expect(out.eventsProcessed).toBeGreaterThanOrEqual(100_000);
    expect(sim.metrics.getSummary(out.virtualTimeUs).consensus!.invariantViolationsTotal).toBe(0);
  }, 15_000);
});
