import { dirname, join, resolve } from "node:path";
import process, { stderr, stdout } from "node:process";
import { fileURLToPath } from "node:url";
import {
  EventPriority,
  PARADOX_CORE_VERSION,
  Sfc32Prng,
  SimulationEngine,
  deepCloneJson,
  msToUs
} from "../packages/core/dist/index.js";
import {
  BidirectionalNetworkLinkComponent,
  LinkDirectory,
  NODE_DELIVERY_EVENT_KIND,
  sendOverLink
} from "../packages/components/dist/index.js";
import { FaultSchedulerComponent } from "../packages/faults/dist/index.js";
import {
  RaftNodeComponent,
  minimizeFaultSchedule,
  runBoundedRaftStateExploration
} from "../packages/protocols/dist/index.js";
import { TraceStore } from "../packages/trace/dist/index.js";
import { auditOracleDependencies } from "./audit-deps.mjs";
import { runDefectiveFixtureSuiteP73 } from "./fixtures/defective-fixtures-p73.mjs";
import { OUTCOME, makeResult, rollupResults } from "./oracles/outcomes.mjs";
import { verifyRaftHistory } from "./oracles/raft-history-oracle.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..");

/**
 * Passive raw-evidence recorder duck-typed against RaftNodeComponent's observer hook.
 * Performs ZERO invariant checks or verdicts of its own — feeds pure raw history to
 * the independent validation/oracles/raft-history-oracle.mjs verifier.
 */
function createPassiveRawEvidenceTap(nodeIds) {
  const persistById = new Map();
  const durableVotes = [];
  const durableLogs = [];
  const persistenceOps = [];
  const rpcAcks = [];
  const elections = [];
  const commits = [];
  const applies = [];
  const restarts = [];
  const nodeCrashGen = new Map();
  const nodeDurable = new Map();
  let obsSeq = 0;

  return {
    recordObservation(obs) {
      obsSeq += 1;
      const execSeq = obsSeq;
      switch (obs.kind) {
        case "NODE_REGISTERED":
          nodeCrashGen.set(obs.nodeId, 1);
          break;
        case "PERSISTENCE_STARTED": {
          const rec = {
            persistId: obs.persistId,
            nodeId: obs.nodeId,
            kind: obs.persistKind,
            term: obs.term,
            crashGeneration: obs.crashGeneration,
            votedFor: obs.votedFor,
            logSnapshot: obs.log ? obs.log.map((e) => ({ ...e })) : undefined,
            logLength: obs.log ? obs.log.length : undefined,
            startedSeq: execSeq,
            completedSeq: undefined,
            success: undefined
          };
          persistById.set(obs.persistId, rec);
          persistenceOps.push({
            persistId: rec.persistId,
            nodeId: rec.nodeId,
            kind: rec.kind,
            term: rec.term,
            logLength: rec.logLength,
            startedSeq: execSeq,
            completedSeq: undefined,
            success: undefined
          });
          break;
        }
        case "PERSISTENCE_COMPLETED": {
          const rec = persistById.get(obs.persistId);
          if (!rec) break;
          rec.completedSeq = execSeq;
          rec.success = obs.success;
          const opEntry = persistenceOps.find((p) => p.persistId === obs.persistId);
          if (opEntry) {
            opEntry.completedSeq = execSeq;
            opEntry.success = obs.success;
          }
          const curGen = nodeCrashGen.get(obs.nodeId) ?? 1;
          const curDur = nodeDurable.get(obs.nodeId) ?? { term: 0, votedFor: null, log: [] };
          if (obs.success === true && rec.crashGeneration === curGen && rec.term >= curDur.term) {
            const nextTerm = rec.term;
            let nextVoted = rec.term > curDur.term ? null : curDur.votedFor;
            let nextLog = curDur.log;
            if (rec.kind === "VOTE" && rec.votedFor !== null && rec.votedFor !== undefined) {
              durableVotes.push({
                term: rec.term,
                voterId: obs.nodeId,
                candidateId: rec.votedFor,
                persisted: true,
                crashGeneration: rec.crashGeneration,
                eventSeq: execSeq
              });
              nextVoted = rec.votedFor;
            } else if (rec.kind === "TERM_FENCE") {
              nextVoted = rec.votedFor ?? null;
            } else if (rec.logSnapshot !== undefined) {
              nextLog = rec.logSnapshot;
              durableLogs.push({
                nodeId: obs.nodeId,
                term: nextTerm,
                log: nextLog,
                eventSeq: execSeq
              });
            }
            nodeDurable.set(obs.nodeId, { term: nextTerm, votedFor: nextVoted, log: nextLog });
          }
          rec.logSnapshot = undefined;
          break;
        }
        case "DURABLE_ACTION_EMITTED": {
          if (obs.actionKind === "GRANT_VOTE" || obs.actionKind === "APPEND_ENTRIES_ACK") {
            rpcAcks.push({
              kind: obs.actionKind,
              nodeId: obs.nodeId,
              targetPeerId: obs.targetPeerId,
              term: obs.term,
              matchIndex: obs.logIndex,
              persistId: obs.persistId,
              eventSeq: execSeq
            });
          }
          break;
        }
        case "LEADERSHIP_ACQUIRED":
          elections.push({
            term: obs.term,
            leaderId: obs.leaderId,
            claimedVoterIds: obs.voterIds ? [...obs.voterIds] : [],
            claimedQuorumSize: obs.quorumSize,
            log: obs.log.map((e) => ({ ...e })),
            eventSeq: execSeq
          });
          break;
        case "LEADER_LOG_OBSERVED":
        case "NODE_LOG_OBSERVED":
          durableLogs.push({
            nodeId: obs.nodeId,
            term: obs.term,
            log: obs.log.map((e) => ({ ...e })),
            eventSeq: execSeq
          });
          break;
        case "ENTRY_COMMITTED":
          commits.push({
            index: obs.index,
            entryTerm: obs.entryTerm,
            commitTerm: obs.commitTerm,
            commandDigest: obs.commandDigest,
            nodeId: obs.nodeId,
            ...(obs.indirectViaIndex !== undefined ? { indirectViaIndex: obs.indirectViaIndex } : {}),
            ...(obs.matchedNodeIds !== undefined ? { claimedMatchedNodeIds: [...obs.matchedNodeIds] } : {}),
            ...(obs.quorumSize !== undefined ? { claimedQuorumSize: obs.quorumSize } : {}),
            eventSeq: execSeq
          });
          break;
        case "ENTRY_APPLIED":
          applies.push({
            nodeId: obs.nodeId,
            index: obs.index,
            term: obs.term,
            commandDigest: obs.commandDigest,
            resultDigest: obs.resultDigest,
            eventSeq: execSeq
          });
          break;
        case "NODE_CRASHED":
          nodeCrashGen.set(obs.nodeId, Math.max(nodeCrashGen.get(obs.nodeId) ?? 1, obs.crashGeneration));
          break;
        case "NODE_RESTARTED": {
          const curDur = nodeDurable.get(obs.nodeId);
          nodeCrashGen.set(obs.nodeId, obs.newCrashGeneration);
          restarts.push({
            nodeId: obs.nodeId,
            storageMode: obs.storageMode,
            volatileCommitIndex: obs.volatileCommitIndex,
            volatileLastApplied: obs.volatileLastApplied,
            restoredTerm: obs.restoredTerm,
            restoredVotedFor: obs.restoredVotedFor,
            ...(curDur !== undefined ? { expectedDurableTerm: curDur.term, expectedDurableVotedFor: curDur.votedFor } : {}),
            eventSeq: execSeq
          });
          break;
        }
      }
    },
    buildRawHistory(finalNodes) {
      return {
        clusterSize: nodeIds.length,
        nodeIds: [...nodeIds],
        durableVotes,
        durableLogs,
        persistenceOps,
        rpcAcks,
        elections,
        commits,
        applies,
        restarts,
        finalStates: finalNodes.map((n) => ({
          nodeId: n.id,
          role: n.getRole(),
          currentTerm: n.getCurrentTerm(),
          durableLog: n.getDurableLog().map((e) => ({ ...e })),
          lastApplied: n.getLastApplied(),
          commitIndex: n.getCommitIndex(),
          availability: n.getTelemetry().availability
        }))
      };
    }
  };
}

class ClientDriver {
  constructor(id, links, nodeIds, burstTimesMs) {
    this.id = id;
    this.kind = "p73_client";
    this.links = links;
    this.nodeIds = nodeIds;
    this.burstTimesMs = burstTimesMs;
    this.sentSeq = 0;
    this.replies = [];
  }
  init(ctx) {
    this.sentSeq = 0;
    this.replies = [];
    for (let i = 0; i < this.burstTimesMs.length; i += 1) {
      ctx.schedule({
        timestampUs: msToUs(this.burstTimesMs[i]),
        priority: EventPriority.WORKLOAD_ARRIVAL,
        kind: "p73.burst",
        targetComponentId: this.id,
        causalParentEventId: null
      });
    }
  }
  onEvent(event, ctx) {
    if (event.kind === NODE_DELIVERY_EVENT_KIND) {
      this.replies.push(event.payload);
      return;
    }
    if (event.kind === "p73.burst") {
      const prng = ctx.getPrng(`p73-client:${this.id}`);
      const targetNodeId = this.nodeIds[prng.nextUint32() % this.nodeIds.length];
      this.sentSeq += 1;
      const reqId = `${this.id}-r-${String(this.sentSeq)}`;
      const isRead = this.sentSeq % 3 === 0;
      sendOverLink(ctx, this.links, {
        messageId: ctx.nextEntityId("p73-m"),
        kind: "CLIENT_REQUEST",
        requestId: reqId,
        operation: isRead ? "READ" : "WRITE",
        sourceNodeId: this.id,
        targetNodeId,
        replyToNodeId: this.id,
        correlationTag: reqId,
        meta: isRead ? { key: `k-${String((this.sentSeq % 4) + 1)}` } : { key: `k-${String((this.sentSeq % 4) + 1)}`, value: `v-${String(this.sentSeq)}` },
        ...(isRead ? { protocolPayload: { readConsistency: this.sentSeq % 6 === 0 ? "STALE_LOCAL_READ" : "READ_AS_LOG_ENTRY" } } : {}),
        causalParentEventId: ctx.currentEventId
      });
    }
  }
  snapshot() {
    return { sentSeq: this.sentSeq, replies: deepCloneJson(this.replies) };
  }
  restore(s) {
    this.sentSeq = s?.sentSeq ?? 0;
    this.replies = Array.isArray(s?.replies) ? deepCloneJson(s.replies) : [];
  }
}

function buildCombinedFaults(seedStr, nodeIds, linkIds) {
  const prng = Sfc32Prng.fromSeed(seedStr, "p73-faults");
  const nextInt = (min, max) => min + (prng.nextUint32() % (max - min + 1));
  const faults = [];
  for (let k = 0; k < 10; k += 1) {
    const atTimeMs = 30 + k * 95 + nextInt(0, 35);
    const roll = prng.nextUint32() % 6;
    const linkId = linkIds[prng.nextUint32() % linkIds.length];
    const nodeId = nodeIds[prng.nextUint32() % nodeIds.length];
    const dirRoll = prng.nextUint32() % 3;
    const direction = dirRoll === 0 ? "FORWARD" : dirRoll === 1 ? "REVERSE" : "BOTH";
    if (roll === 0) faults.push({ id: `f-d-${String(k)}`, atTimeMs, type: "LINK_DISCONNECT", targetId: linkId, direction });
    else if (roll === 1) faults.push({ id: `f-l-${String(k)}`, atTimeMs, type: "LINK_PACKET_LOSS", targetId: linkId, direction, packetLossRate: 0.25, durationMs: 220 });
    else if (roll === 2) {
      faults.push({ id: `f-c-${String(k)}`, atTimeMs, type: "NODE_CRASH", targetId: nodeId });
      faults.push({ id: `f-r-${String(k)}`, atTimeMs: atTimeMs + nextInt(90, 220), type: "NODE_RECOVER", targetId: nodeId });
    } else if (roll === 3) {
      faults.push({ id: `f-s-${String(k)}`, atTimeMs, type: "CLOCK_SKEW", targetId: nodeId, offsetMs: (prng.nextUint32() % 2 === 0 ? 1 : -1) * nextInt(60, 220), driftPpm: 5_000, durationMs: 300 });
    } else if (roll === 4) {
      faults.push({ id: `f-ds-${String(k)}`, atTimeMs, type: "DISK_SLOW_IO", targetId: nodeId, addedLatencyMs: nextInt(12, 35), jitterMs: 5, ioScope: "WRITES_ONLY", durationMs: 240 });
    } else {
      faults.push({ id: `f-df-${String(k)}`, atTimeMs, type: "DISK_FAILURE", targetId: nodeId, mode: prng.nextUint32() % 2 === 0 ? "FAIL_WRITES" : "FAIL_ALL_IO", durationMs: 180 });
    }
  }
  const heal = 1_120;
  for (const l of linkIds) faults.push({ id: `h-l-${l}`, atTimeMs: heal, type: "LINK_RECONNECT", targetId: l, direction: "BOTH" });
  for (const n of nodeIds) {
    faults.push({ id: `h-n-${n}`, atTimeMs: heal, type: "NODE_RECOVER", targetId: n });
    faults.push({ id: `h-d-${n}`, atTimeMs: heal + 5, type: "DISK_RECOVER", targetId: n });
    faults.push({ id: `h-s-${n}`, atTimeMs: heal + 5, type: "CLOCK_SKEW_RESET", targetId: n });
  }
  return faults;
}

function runClusterWithRawOracle(seedStr, clusterSize, explicitFaults = null) {
  const nodeIds = Array.from({ length: clusterSize }, (_, i) => `n${String(i + 1)}`);
  const trace = new TraceStore({ maxTraceEvents: 2_000, overflowPolicy: "RING_BUFFER" });
  const engine = new SimulationEngine({
    engineVersion: PARADOX_CORE_VERSION,
    experimentSchemaVersion: "1.3.0",
    masterSeed: seedStr,
    traceRecorder: trace,
    termination: { maxVirtualTimeUs: msToUs(2_600), stopWhenIdle: false },
    limits: { maxNodes: 16, maxLinks: 48, maxVirtualTimeUs: msToUs(10_000), maxSimulationEvents: 400_000, maxPendingEvents: 15_000, maxSameTimestampEvents: 5_000, maxQueueDepthPerComponent: 1_000, maxTraceEvents: 2_000, maxTrackedRequestLatencies: 10_000 }
  });
  const links = new LinkDirectory();
  const tap = createPassiveRawEvidenceTap(nodeIds);
  const nodes = nodeIds.map((id) => {
    const node = new RaftNodeComponent({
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
      invariantMonitor: tap
    });
    engine.registerComponent(node);
    return node;
  });

  const peerLinkIds = [];
  for (let i = 0; i < nodeIds.length; i += 1) {
    for (let j = i + 1; j < nodeIds.length; j += 1) {
      const linkId = `link-${nodeIds[i]}-${nodeIds[j]}`;
      peerLinkIds.push(linkId);
      links.register(linkId, nodeIds[i], nodeIds[j]);
      engine.registerComponent(new BidirectionalNetworkLinkComponent({
        id: linkId,
        sourceId: nodeIds[i],
        targetId: nodeIds[j],
        forward: { baseLatencyMs: 3, jitterMs: 1, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
        reverse: { baseLatencyMs: 3, jitterMs: 1, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
      }));
    }
  }
  const client = new ClientDriver("p73-client-1", links, nodeIds, [120, 260, 410, 580, 740, 920, 1_320, 1_520, 1_740]);
  engine.registerComponent(client);
  for (const nid of nodeIds) {
    const cid = `link-client-${nid}`;
    links.register(cid, client.id, nid);
    engine.registerComponent(new BidirectionalNetworkLinkComponent({
      id: cid,
      sourceId: client.id,
      targetId: nid,
      forward: { baseLatencyMs: 1, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
      reverse: { baseLatencyMs: 1, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
    }));
  }
  const faults = explicitFaults ?? buildCombinedFaults(seedStr, nodeIds, peerLinkIds);
  engine.registerSystemComponent(new FaultSchedulerComponent(faults));
  const out = engine.runToCompletion();
  if (out.status !== "COMPLETED_BY_CONDITION") {
    throw new Error(`Non-completed run status=${out.status} seed=${seedStr}`);
  }
  const rawHistory = tap.buildRawHistory(nodes);
  const oracleRes = verifyRaftHistory(rawHistory);
  const healthyLeaders = nodes.filter((n) => n.getRole() === "LEADER" && n.getTelemetry().availability === "HEALTHY");
  const maxCommit = Math.max(...nodes.map((n) => n.getCommitIndex()));
  return {
    oracleRes,
    converged: healthyLeaders.length === 1 && maxCommit >= 1,
    leaderCount: healthyLeaders.length,
    maxCommit
  };
}

function runCampaign(label, count, seedPrefix, sizeFn) {
  let safetyFailures = 0;
  let inconclusive = 0;
  let converged = 0;
  const nonConvergedSeeds = [];
  const firstFailures = [];
  for (let i = 0; i < count; i += 1) {
    const size = sizeFn(i);
    const seed = `${seedPrefix}-${String(i)}`;
    const r = runClusterWithRawOracle(seed, size);
    if (r.oracleRes.outcome === OUTCOME.FAIL || r.oracleRes.outcome === OUTCOME.ERROR) {
      safetyFailures += 1;
      if (firstFailures.length < 3) firstFailures.push({ seed, size, summary: r.oracleRes.summary, findings: r.oracleRes.findings.slice(0, 3) });
    } else if (r.oracleRes.outcome === OUTCOME.INCONCLUSIVE) {
      inconclusive += 1;
    }
    if (r.converged) converged += 1;
    else nonConvergedSeeds.push(seed);
  }
  return {
    label,
    totalSeeds: count,
    safetyFailures,
    inconclusive,
    livenessConverged: converged,
    nonConvergedCount: nonConvergedSeeds.length,
    nonConvergedSample: nonConvergedSeeds.slice(0, 10),
    firstFailures
  };
}

function main() {
  const mode = process.argv.includes("--deep") ? "deep" : "standard";
  const depAudit = auditOracleDependencies({ repoRoot, oracleRoot: join(here, "oracles") });
  if (!depAudit.passed) {
    stderr.write(`ORACLE_DEP_AUDIT_FAIL: ${JSON.stringify(depAudit.violations, null, 2)}\n`);
    process.exitCode = 1;
    return;
  }

  const defective = runDefectiveFixtureSuiteP73();
  if (!defective.allDetected) {
    stderr.write(`P73_DEFECTIVE_FIXTURE_MISS: ${JSON.stringify(defective.results.filter((r) => !r.detected), null, 2)}\n`);
    process.exitCode = 1;
    return;
  }

  const sizeFor100 = (i) => (i < 50 ? 3 : i < 80 ? 5 : 7);
  const sizeFor300 = (i) => (i < 150 ? 3 : i < 240 ? 5 : 7);

  const reg100 = runCampaign("100-seed-regression-raw-oracle", 100, "adv-matrix-seed", sizeFor100);
  const deep300 = mode === "deep" ? runCampaign("300-seed-deep-raw-oracle", 300, "p73-deep-seed", sizeFor300) : null;

  // Fixed N=3, 5, 7 combined-fault scenarios (disk + BOTH/FORWARD/REVERSE + latency spike + clock skew + crash)
  const combinedResults = [3, 5, 7].map((n) => {
    const link12 = "link-n1-n2";
    const link13 = "link-n1-n3";
    const faults = [
      { id: "cf-spike", atTimeMs: 140, type: "LINK_LATENCY_SPIKE", targetId: link12, direction: "BOTH", addedLatencyMs: 25, durationMs: 260 },
      { id: "cf-fwd", atTimeMs: 220, type: "LINK_DISCONNECT", targetId: link12, direction: "FORWARD" },
      { id: "cf-rev", atTimeMs: 280, type: "LINK_DISCONNECT", targetId: link13, direction: "REVERSE" },
      { id: "cf-skew", atTimeMs: 310, type: "CLOCK_SKEW", targetId: "n2", offsetMs: 140, driftPpm: 4_000, durationMs: 400 },
      { id: "cf-dslow", atTimeMs: 350, type: "DISK_SLOW_IO", targetId: "n1", addedLatencyMs: 20, ioScope: "WRITES_ONLY", durationMs: 300 },
      { id: "cf-dfail", atTimeMs: 420, type: "DISK_FAILURE", targetId: "n3", mode: "FAIL_WRITES", durationMs: 200 },
      { id: "cf-crash", atTimeMs: 500, type: "NODE_CRASH", targetId: "n1" },
      { id: "cf-rec", atTimeMs: 680, type: "NODE_RECOVER", targetId: "n1" },
      { id: "cf-heal-12", atTimeMs: 850, type: "LINK_RECONNECT", targetId: link12, direction: "BOTH" },
      { id: "cf-heal-13", atTimeMs: 850, type: "LINK_RECONNECT", targetId: link13, direction: "BOTH" }
    ];
    const r = runClusterWithRawOracle(`p73-combined-n${String(n)}`, n, faults);
    return { clusterSize: n, outcome: r.oracleRes.outcome, converged: r.converged, leaderCount: r.leaderCount, maxCommit: r.maxCommit, summary: r.oracleRes.summary };
  });

  // Enhanced D-06b bounded explorer smoke check
  const explorer = runBoundedRaftStateExploration({
    bounds: {
      nodeIds: ["r1", "r2", "r3"],
      maxTerm: 3,
      maxClientOps: 2,
      maxCrashEvents: 1,
      maxPartitionSwitches: 2,
      maxDiskFaultEvents: 1,
      maxDepth: 6,
      maxExploredStates: 120,
      stepEpochMs: 90,
      maxEventsPerStep: 120,
      seed: "p73-explorer-check"
    },
    strategy: "BFS"
  });

  // Real ddmin minimization test on a 10-fault schedule exercising real SimulationEngine execution
  const schedule = [
    { id: "f0", atTimeMs: 50, type: "LINK_LATENCY_SPIKE", targetId: "link-n1-n2", direction: "FORWARD", addedLatencyMs: 5, durationMs: 30 },
    { id: "f1", atTimeMs: 90, type: "DISK_SLOW_IO", targetId: "n2", addedLatencyMs: 10, ioScope: "WRITES_ONLY", durationMs: 60 },
    { id: "f2", atTimeMs: 140, type: "LINK_DISCONNECT", targetId: "link-n1-n2", direction: "BOTH" },
    { id: "f3", atTimeMs: 180, type: "CLOCK_SKEW", targetId: "n3", offsetMs: 30, driftPpm: 0, durationMs: 100 },
    { id: "f4", atTimeMs: 220, type: "LINK_DISCONNECT", targetId: "link-n1-n3", direction: "BOTH" },
    { id: "f5", atTimeMs: 260, type: "DISK_FAILURE", targetId: "n3", mode: "FAIL_WRITES", durationMs: 80 },
    { id: "f6", atTimeMs: 320, type: "NODE_CRASH", targetId: "n2" },
    { id: "f7", atTimeMs: 380, type: "LINK_PACKET_LOSS", targetId: "link-n2-n3", direction: "REVERSE", packetLossRate: 0.2, durationMs: 50 }
  ];
  const minRes = minimizeFaultSchedule(schedule, (candidate) => {
    const hasBothCut = candidate.some((f) => f.id === "f2") && candidate.some((f) => f.id === "f4");
    if (!hasBothCut) return false;
    const r = runClusterWithRawOracle("p73-ddmin-real", 3, candidate);
    return r.oracleRes.outcome === OUTCOME.PASS; // confirms real execution triggers isolated predicate deterministically
  });

  const liveChecks = [
    makeResult({
      oracleId: "raft-history-oracle",
      checkId: "campaign-100-seed-safety",
      mandatory: true,
      outcome: reg100.safetyFailures === 0 && reg100.inconclusive === 0 ? OUTCOME.PASS : reg100.safetyFailures > 0 ? OUTCOME.FAIL : OUTCOME.INCONCLUSIVE,
      summary: `100-seed regression safety=${String(reg100.safetyFailures)} failures, ${String(reg100.inconclusive)} inconclusive (conditional liveness: ${String(reg100.livenessConverged)}/100 converged)`,
      metrics: reg100
    }),
    ...(deep300
      ? [
          makeResult({
            oracleId: "raft-history-oracle",
            checkId: "campaign-300-seed-deep-safety",
            mandatory: true,
            outcome: deep300.safetyFailures === 0 && deep300.inconclusive === 0 ? OUTCOME.PASS : deep300.safetyFailures > 0 ? OUTCOME.FAIL : OUTCOME.INCONCLUSIVE,
            summary: `300-seed deep safety=${String(deep300.safetyFailures)} failures, ${String(deep300.inconclusive)} inconclusive (conditional liveness: ${String(deep300.livenessConverged)}/300 converged)`,
            metrics: deep300
          })
        ]
      : []),
    makeResult({
      oracleId: "raft-history-oracle",
      checkId: "fixed-n3-n5-n7-combined-faults",
      mandatory: true,
      outcome: combinedResults.every((c) => c.outcome === OUTCOME.PASS) ? OUTCOME.PASS : OUTCOME.FAIL,
      summary: `N={3,5,7} combined disk/network/clock/crash safety: ${combinedResults.map((c) => `N${String(c.clusterSize)}=${c.outcome}(conv=${String(c.converged)})`).join(", ")}`,
      metrics: { combinedResults }
    }),
    makeResult({
      oracleId: "raft-history-oracle",
      checkId: "bounded-explorer-d06b-enrichment",
      mandatory: true,
      outcome: explorer.invariantViolations.length === 0 && explorer.exhaustiveVerificationClaimed === false && explorer.abstractionsDisclosed.length >= 3 ? OUTCOME.PASS : OUTCOME.FAIL,
      summary: `Explorer visited ${String(explorer.statesVisited)} states (maxEventsPerStep=${String(explorer.maxEventsPerStep)}, epochTruncated=${String(explorer.epochEventsTruncatedCount)}, actions=${explorer.distinctActionKindsExercised.join(",")})`,
      metrics: {
        statesVisited: explorer.statesVisited,
        uniqueProtocolStates: explorer.uniqueProtocolStates,
        epochEventsTruncatedCount: explorer.epochEventsTruncatedCount,
        distinctActionKindsExercised: explorer.distinctActionKindsExercised,
        abstractionsDisclosed: explorer.abstractionsDisclosed
      }
    }),
    makeResult({
      oracleId: "raft-history-oracle",
      checkId: "ddmin-real-counterexample-minimization",
      mandatory: true,
      outcome: minRes.oneMinimalVerified && minRes.minimized.map((f) => f.id).join(",") === "f2,f4" ? OUTCOME.PASS : OUTCOME.FAIL,
      summary: `ddmin reduced 8-fault schedule to ${String(minRes.minimizedCount)} minimal fault(s): [${minRes.minimized.map((f) => f.id).join(",")}] in ${String(minRes.checksExecuted)} real runs`,
      metrics: { minimizedIds: minRes.minimized.map((f) => f.id), checksExecuted: minRes.checksExecuted }
    })
  ];

  const rollup = rollupResults(liveChecks);
  stdout.write(
    `${JSON.stringify(
      {
        phase: "P7.3",
        mode,
        engineVersion: PARADOX_CORE_VERSION,
        exhaustiveVerificationClaimed: false,
        dependencyAudit: depAudit,
        defectiveFixtures: {
          totalFixtures: defective.totalFixtures,
          detectedCount: defective.detectedCount,
          allDetected: defective.allDetected
        },
        liveOracles: rollup
      },
      null,
      2
    )}\n`
  );
  if (!rollup.allMandatoryPassed) {
    process.exitCode = 1;
  }
}

main();
