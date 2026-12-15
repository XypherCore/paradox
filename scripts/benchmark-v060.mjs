import { Buffer } from "node:buffer";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import process, { stderr, stdout } from "node:process";
import { fileURLToPath } from "node:url";
import { deepCloneJson } from "../packages/core/dist/index.js";
import {
  BranchManager,
  CheckpointManager,
  TraceLineageStore,
  captureSnapshotV2,
  createBranchComparisonSession,
  verifyAndRestoreSnapshotV2
} from "../packages/branching/dist/index.js";
import {
  LAB_CONS_HEALTHY_CONSENSUS,
  LAB_HEALTHY_THREE_TIER,
  LAB_REPL_HEALTHY_BASELINE,
  LAB_RESIL_RETRY_STORM_BACKOFF
} from "../packages/labs/dist/index.js";
import { hydrateExperiment } from "../packages/schema/dist/index.js";
import { computeTraceDigest } from "../packages/trace/dist/index.js";
import {
  createSimulationSession,
  parseWorkspaceBundleJson,
  runExperiment,
  runExperimentAsync
} from "../packages/sdk/dist/index.js";
import { getLab } from "../packages/sdk/dist/labs.js";
import { packStagedArtifacts, stageCliDist, stageSdkDist } from "./lib/dist-staging.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..");
const workspaceCliBin = join(repoRoot, "packages/cli/dist/bin.js");

function median(sorted) {
  if (sorted.length === 0) return 0;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

function summarizeMs(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  const p95Idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * 0.95) - 1));
  return {
    count: sorted.length,
    minMs: Number(sorted[0].toFixed(2)),
    medianMs: Number(median(sorted).toFixed(2)),
    meanMs: Number((sum / sorted.length).toFixed(2)),
    p95Ms: Number(sorted[p95Idx].toFixed(2)),
    maxMs: Number(sorted[sorted.length - 1].toFixed(2))
  };
}

function timeSubprocessRuns(execArgs, iterations, cwd = repoRoot) {
  const durations = [];
  for (let i = 0; i < iterations; i += 1) {
    const t0 = performance.now();
    const res = spawnSync(process.execPath, execArgs, { cwd, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
    const dt = performance.now() - t0;
    if (res.status !== 0) {
      throw new Error(`Benchmark subprocess failed: ${execArgs.join(" ")} -> ${res.stderr}`);
    }
    durations.push(dt);
  }
  return summarizeMs(durations);
}

function build100kWorkloads() {
  const coreDef = deepCloneJson(LAB_HEALTHY_THREE_TIER.definition);
  coreDef.metadata.id = "bench-core-100k";
  coreDef.limits = {
    maxVirtualTimeMs: 120_000,
    maxSimulationEvents: 500_000,
    maxPendingEvents: 60_000,
    maxTraceEvents: 100_000,
    maxTrackedRequestLatencies: 50_000
  };
  coreDef.termination = { maxVirtualTimeMs: 45_000, stopWhenIdle: true };
  coreDef.nodes = coreDef.nodes.map((n) => {
    if (n.kind === "client") {
      return { ...n, config: { ...n.config, arrivalPattern: "constant", rateRps: 500, maxRequests: 17_500 } };
    }
    if (n.kind === "app_server") {
      return { ...n, config: { ...n.config, maxConcurrency: 32, maxQueueDepth: 128 } };
    }
    if (n.kind === "database") {
      return { ...n, config: { ...n.config, maxConnections: 32, maxQueueDepth: 128 } };
    }
    return n;
  });

  const replDef = deepCloneJson(LAB_REPL_HEALTHY_BASELINE.definition);
  replDef.metadata.id = "bench-repl-100k";
  replDef.limits = {
    maxVirtualTimeMs: 120_000,
    maxSimulationEvents: 500_000,
    maxPendingEvents: 60_000,
    maxTraceEvents: 100_000,
    maxTrackedRequestLatencies: 50_000
  };
  replDef.termination = { maxVirtualTimeMs: 45_000, stopWhenIdle: true };
  replDef.nodes = replDef.nodes.map((n) => {
    if (n.kind === "client") {
      return { ...n, config: { ...n.config, arrivalPattern: "constant", rateRps: 360, maxRequests: 13_500 } };
    }
    return n;
  });

  const resilDef = deepCloneJson(LAB_RESIL_RETRY_STORM_BACKOFF.definition);
  resilDef.metadata.id = "bench-resilience-100k";
  resilDef.limits = {
    maxVirtualTimeMs: 120_000,
    maxSimulationEvents: 500_000,
    maxPendingEvents: 60_000,
    maxTraceEvents: 100_000,
    maxTrackedRequestLatencies: 50_000
  };
  resilDef.termination = { maxVirtualTimeMs: 45_000, stopWhenIdle: true };
  resilDef.nodes = resilDef.nodes.map((n) => {
    if (n.kind === "client") {
      return { ...n, config: { ...n.config, arrivalPattern: "constant", rateRps: 400, maxRequests: 16_000 } };
    }
    if (n.kind === "app_server") {
      return { ...n, config: { ...n.config, maxConcurrency: 32, maxQueueDepth: 128 } };
    }
    if (n.kind === "database") {
      return { ...n, config: { ...n.config, maxConnections: 32, maxQueueDepth: 128 } };
    }
    return n;
  });

  const consDef = deepCloneJson(LAB_CONS_HEALTHY_CONSENSUS.definition);
  consDef.metadata.id = "bench-cons-100k";
  consDef.termination = { maxVirtualTimeMs: 65_000, stopWhenIdle: false };
  consDef.limits = {
    maxVirtualTimeMs: 80_000,
    maxSimulationEvents: 600_000,
    maxPendingEvents: 60_000,
    maxTraceEvents: 100_000,
    maxTrackedRequestLatencies: 40_000
  };
  consDef.nodes = consDef.nodes.map((n) => {
    if (n.kind === "client") {
      return {
        ...n,
        config: { ...n.config, arrivalPattern: "constant", rateRps: 78, maxRequests: 3_950, requestTimeoutMs: 1_500 }
      };
    }
    if (n.kind === "raft_node") {
      return {
        ...n,
        config: {
          ...n.config,
          heartbeatIntervalMs: 8,
          electionTimeoutMinMs: 90,
          electionTimeoutMaxMs: 155,
          diskFlushLatencyMs: 1,
          maxLogEntries: 4_096,
          maxPendingPersistenceOpsPerNode: 32
        }
      };
    }
    return n;
  });

  return [
    { name: "Core 3-Tier (100k+)", definition: coreDef },
    { name: "Replication (100k+)", definition: replDef },
    { name: "Resilience (100k+)", definition: resilDef },
    { name: "Consensus 3-Node (100k+)", definition: consDef }
  ];
}

function measureDirectVsSdk(label, definition, asyncOpts = { maxSliceEvents: 2_000, maxSliceWallMs: 8 }) {
  // Warm up JIT once for fair steady-state runtime comparison on 100k runs? We also run un-warmed lab-01 separately.
  const tDirect0 = performance.now();
  const sim = hydrateExperiment(definition);
  const directOut = sim.engine.runToCompletion();
  const directDigest = computeTraceDigest(sim.trace);
  sim.metrics.getSummary(directOut.virtualTimeUs);
  const directTotalMs = performance.now() - tDirect0;

  const tSdkEnd0 = performance.now();
  const sdkRes = runExperiment(definition);
  const sdkEndToEndMs = performance.now() - tSdkEnd0;

  // Isolate SDK execution phase (post session creation)
  const sess = createSimulationSession(definition);
  const tSessRun0 = performance.now();
  const sessRunRes = sess.runToCompletion();
  const sdkRunOnlyMs = performance.now() - tSessRun0;
  sess.dispose();

  if (
    sdkRes.canonicalStateHash !== directOut.canonicalStateHash ||
    sessRunRes.canonicalStateHash !== directOut.canonicalStateHash ||
    sdkRes.traceDigest.digest !== directDigest
  ) {
    throw new Error(`Hash/digest parity error in benchmark "${label}"`);
  }

  return (async () => {
    const tAsync0 = performance.now();
    const asyncRes = await runExperimentAsync(definition, asyncOpts);
    const sdkAsyncMs = performance.now() - tAsync0;
    if (asyncRes.canonicalStateHash !== directOut.canonicalStateHash) {
      throw new Error(`Async hash mismatch in benchmark "${label}"`);
    }

    const events = directOut.eventsProcessed;
    const overheadPct = ((sdkEndToEndMs - directTotalMs) / directTotalMs) * 100;
    const execOnlyOverheadPct = ((sdkRunOnlyMs - directTotalMs) / directTotalMs) * 100;
    const asyncOverheadPct = ((sdkAsyncMs - sdkEndToEndMs) / sdkEndToEndMs) * 100;

    return {
      label,
      eventsProcessed: events,
      directMs: Number(directTotalMs.toFixed(2)),
      directEventsPerSec: Math.round((events * 1000) / directTotalMs),
      sdkEndToEndMs: Number(sdkEndToEndMs.toFixed(2)),
      sdkEventsPerSec: Math.round((events * 1000) / sdkEndToEndMs),
      sdkEndToEndOverheadPct: Number(overheadPct.toFixed(2)),
      sdkExecPhaseMs: Number(sdkRunOnlyMs.toFixed(2)),
      sdkExecPhaseOverheadPct: Number(execOnlyOverheadPct.toFixed(2)),
      sdkAsyncMs: Number(sdkAsyncMs.toFixed(2)),
      sdkAsyncSlices: asyncRes.executionTelemetry.slicesExecuted,
      sdkAsyncOverheadVsSyncPct: Number(asyncOverheadPct.toFixed(2))
    };
  })();
}

async function measureComparisonSlicing() {
  // 1. Lab 29 Consensus counterfactual comparison via BranchComparisonSession & SDK compareBranchesAsync
  const consLab = getLab("29-cons-counterfactual-comparison");
  const lineage = new TraceLineageStore();
  const ckpts = new CheckpointManager(lineage);
  const branches = new BranchManager(ckpts, lineage);
  const { sim: trunkSim } = branches.initTrunkWorkspace(consLab.definition);
  trunkSim.engine.initialize();
  while (trunkSim.engine.getVirtualTimeUs() < 650_000) {
    if (!trunkSim.engine.step().executed) break;
  }
  const ckpt = branches.recordCheckpointOnBranch({
    sim: trunkSim,
    effectiveConfig: consLab.definition,
    branchId: "trunk",
    kind: "MANUAL",
    label: "Pre-failover",
    pinned: true,
    createdAtIso: "2026-12-15T00:00:00.000Z"
  });
  trunkSim.engine.runToCompletion();
  branches.syncBranchProgress("trunk", trunkSim);

  const forked = branches.forkBranch({
    parentCheckpointId: ckpt.checkpointId,
    name: "fast-election",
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
    ],
    createdAtIso: "2026-12-15T00:00:01.000Z"
  });
  forked.sim.engine.runToCompletion();
  branches.syncBranchProgress(forked.branch.branchId, forked.sim);

  const hydratedMap = new Map([
    ["trunk", trunkSim],
    [forked.branch.branchId, forked.sim]
  ]);

  const init0 = performance.now();
  const cmpSession = createBranchComparisonSession({
    baseExperiment: consLab.definition,
    branchIdA: "trunk",
    branchIdB: forked.branch.branchId,
    windowMode: "SHARED_HORIZON",
    branchManager: branches,
    checkpointManager: ckpts,
    traceLineage: lineage,
    hydratedBranches: hydratedMap
  });
  const initMs = performance.now() - init0;
  const sliceTimes = [];
  let done = false;
  let report = null;
  while (!done) {
    const s0 = performance.now();
    const res = cmpSession.stepSlice(8, () => performance.now());
    sliceTimes.push(performance.now() - s0);
    done = res.done;
    if (res.report) report = res.report;
  }

  // 2. SDK compareBranchesAsync on larger scaled 1000-req lab
  const replBase = deepCloneJson(getLab("lab-01-healthy-three-tier").definition);
  replBase.nodes = replBase.nodes.map((n) =>
    n.kind === "client" ? { ...n, config: { ...n.config, arrivalPattern: "constant", rateRps: 250, maxRequests: 1_000 } } : n
  );
  replBase.termination = { maxVirtualTimeMs: 8_000, stopWhenIdle: true };
  const sdkSess = createSimulationSession(replBase);
  sdkSess.step(50);
  const sdkCkpt = sdkSess.captureCheckpoint({ label: "fork-1000" });
  sdkSess.runToCompletion();
  sdkSess.forkBranch({
    fromCheckpointId: sdkCkpt.checkpointId,
    name: "scale-app-1",
    mutations: [{ kind: "UPDATE_NODE_CAPACITY", targetId: "app-1", maxConcurrency: 12 }]
  });
  sdkSess.runToCompletion();
  const cmpAsync0 = performance.now();
  const sdkCmp = await sdkSess.compareBranchesAsync({
    branchIdA: "trunk",
    branchIdB: sdkSess.activeBranchId,
    windowMode: "SHARED_HORIZON",
    maxSliceWallMs: 8
  });
  const cmpAsyncMs = performance.now() - cmpAsync0;
  sdkSess.dispose();

  return {
    lab29BranchComparison: {
      initMs: Number(initMs.toFixed(2)),
      sliceStats: summarizeMs(sliceTimes),
      totalSlicesMs: Number(sliceTimes.reduce((a, b) => a + b, 0).toFixed(2)),
      deltasSummary: {
        completedDelta: report.deltas.completedRequestsDelta,
        failedDelta: report.deltas.failedRequestsDelta
      }
    },
    scaled1000ReqSdkCompareAsyncMs: Number(cmpAsyncMs.toFixed(2)),
    scaled1000ReqEventsDivergenceChecked: sdkCmp.tracesIdenticalPostFork === false
  };
}

function measureBatchInIsolatedSubprocess() {
  const childScript = `
import { runLabBatchAsync } from ${JSON.stringify(join(repoRoot, "packages/sdk/dist/labs.js"))};

const baselineRssBytes = process.memoryUsage().rss;
let peakSampledRssBytes = baselineRssBytes;
let peakHeapUsedBytes = process.memoryUsage().heapUsed;

const batchSpec = {
  batchSchemaVersion: "1.0.0",
  name: "bench-32-run-consensus-batch",
  source: { kind: "LAB", labId: "20-cons-healthy-consensus" },
  seedSpec: { mode: "RANGE", startSeed: 1, count: 16, step: 1 },
  sweepAxes: [
    {
      kind: "CONSENSUS_ELECTION_TIMEOUT_MS",
      clusterId: "raft-cluster-1",
      minValues: [90, 110],
      maxValues: [155, 190]
    }
  ],
  runLimits: {
    maxRunsPerBatch: 32,
    maxTotalEventsPerBatch: 2000000
  },
  assertions: [
    {
      id: "cons-safe",
      target: { kind: "CONSENSUS_INVARIANT", check: "ZERO_VIOLATIONS", clusterId: "raft-cluster-1" }
    }
  ],
  aggregateAssertions: [
    {
      id: "all-safe",
      scope: "ALL_RUNS",
      target: { kind: "CONSENSUS_INVARIANT", check: "ZERO_VIOLATIONS", clusterId: "raft-cluster-1" },
      comparator: { op: "eq", value: true },
      minCompletedRunsFraction: 1
    }
  ]
};

const t0 = performance.now();
const report = await runLabBatchAsync(batchSpec, {
  maxSliceEvents: 2000,
  maxSliceWallMs: 8,
  onProgress: () => {
    const mem = process.memoryUsage();
    if (mem.rss > peakSampledRssBytes) peakSampledRssBytes = mem.rss;
    if (mem.heapUsed > peakHeapUsedBytes) peakHeapUsedBytes = mem.heapUsed;
  }
});
const wallMs = performance.now() - t0;
const endMem = process.memoryUsage();
if (endMem.rss > peakSampledRssBytes) peakSampledRssBytes = endMem.rss;
if (endMem.heapUsed > peakHeapUsedBytes) peakHeapUsedBytes = endMem.heapUsed;

const totalEvents = report.totalEventsExecuted;
const serializedBytes = Buffer.byteLength(JSON.stringify(report), "utf8");
const osMaxRssKiB = process.resourceUsage().maxRSS;

process.stdout.write(JSON.stringify({
  status: report.status,
  runsCompleted: report.completedRunCount,
  runsScheduled: report.scheduledRunCount,
  totalEvents,
  wallMs: Number(wallMs.toFixed(2)),
  runsPerSec: Number(((report.completedRunCount * 1000) / wallMs).toFixed(2)),
  eventsPerSec: Math.round((totalEvents * 1000) / wallMs),
  baselineRssMiB: Number((baselineRssBytes / (1024 * 1024)).toFixed(2)),
  peakSampledRssMiB: Number((peakSampledRssBytes / (1024 * 1024)).toFixed(2)),
  peakHeapUsedMiB: Number((peakHeapUsedBytes / (1024 * 1024)).toFixed(2)),
  osMaxRssMiB: Number((osMaxRssKiB / 1024).toFixed(2)),
  serializedReportBytes: serializedBytes,
  batchDigest: report.batchDigest,
  allAssertionsPassed: report.overallAssertionsPassed
}));
`;

  const res = spawnSync(process.execPath, ["--input-type=module", "-e", childScript], {
    cwd: repoRoot,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024
  });
  if (res.status !== 0) {
    throw new Error(`32-run consensus batch subprocess failed: ${res.stderr}`);
  }
  return JSON.parse(res.stdout);
}

function measureSnapshotsAndBundles() {
  const cases = [
    "lab-01-healthy-three-tier",
    "lab-19-resil-counterfactual-comparison",
    "29-cons-counterfactual-comparison"
  ];
  const out = [];
  for (const labId of cases) {
    const lab = getLab(labId);
    const sess = createSimulationSession(lab.definition);
    sess.step(40);
    const tCap0 = performance.now();
    const ckpt = sess.captureCheckpoint({ label: "bench-ckpt" });
    const capMs = performance.now() - tCap0;

    sess.runToCompletion();
    const tExp0 = performance.now();
    const bundle = sess.exportWorkspaceBundle("2026-12-15T00:00:00.000Z");
    const bundleJson = JSON.stringify(bundle);
    const exportMs = performance.now() - tExp0;

    const tParse0 = performance.now();
    const parsed = parseWorkspaceBundleJson(bundleJson);
    if (!parsed.valid || !parsed.bundle) {
      throw new Error(`Invalid bundle in bench for ${labId}`);
    }
    const parseMs = performance.now() - tParse0;

    const tLoad0 = performance.now();
    sess.loadWorkspaceBundle(parsed.bundle, "trunk");
    const loadMs = performance.now() - tLoad0;

    // Also measure raw restoreCheckpoint round-trip
    const tRest0 = performance.now();
    sess.restoreCheckpoint(ckpt.checkpointId);
    const restoreMs = performance.now() - tRest0;

    sess.dispose();

    // Direct verifyAndRestoreSnapshotV2 baseline via BranchManager for snapshot-only speed
    const lineage = new TraceLineageStore();
    const mgr = new CheckpointManager(lineage);
    const bm = new BranchManager(mgr, lineage);
    const { sim } = bm.initTrunkWorkspace(lab.definition);
    sim.engine.initialize();
    const snapCap = captureSnapshotV2({
      sim,
      effectiveConfig: lab.definition,
      experimentId: lab.definition.metadata.id,
      branchId: "trunk",
      parentCheckpointId: null,
      branchMutationsApplied: []
    });
    const rawRest0 = performance.now();
    verifyAndRestoreSnapshotV2(snapCap.snapshot);
    const rawRestoreMs = performance.now() - rawRest0;

    out.push({
      labId,
      snapshotByteSize: ckpt.snapshotByteSize,
      sdkCaptureMs: Number(capMs.toFixed(2)),
      sdkRestoreMs: Number(restoreMs.toFixed(2)),
      rawVerifyRestoreMs: Number(rawRestoreMs.toFixed(2)),
      bundleByteSize: Buffer.byteLength(bundleJson, "utf8"),
      bundleExportSerializeMs: Number(exportMs.toFixed(2)),
      bundleValidateParseMs: Number(parseMs.toFixed(2)),
      bundleSessionLoadMs: Number(loadMs.toFixed(2))
    });
  }
  return out;
}

function measureDistAndStudioSizes(tmpRoot) {
  const sdkStageDir = join(tmpRoot, "sdk");
  const cliStageDir = join(tmpRoot, "cli");
  const tarballsDir = join(tmpRoot, "tarballs");
  const sdkStats = stageSdkDist({ repoRoot, stageDir: sdkStageDir });
  const cliStats = stageCliDist({ repoRoot, stageDir: cliStageDir });
  const tarballs = packStagedArtifacts({ repoRoot, sdkStageDir, cliStageDir, tarballsDir });

  // Also measure staged consumer cold start!
  const consumerDir = join(tmpRoot, "consumer");
  execFileSync("mkdir", ["-p", consumerDir]);
  execFileSync(
    "npm",
    ["init", "-y"],
    { cwd: consumerDir, stdio: "pipe" }
  );
  execFileSync(
    "npm",
    ["install", "--offline", "--no-audit", "--no-fund", "--cache", join(tmpRoot, ".npm-cache"), tarballs.zodTgz, tarballs.sdkTgz, tarballs.cliTgz],
    { cwd: consumerDir, stdio: "pipe" }
  );

  const installedCliBin = join(consumerDir, "node_modules/@xyphercore/paradox-cli/dist/bin.js");
  const bundledCliVersion = timeSubprocessRuns([installedCliBin, "--version", "--json"], 5, consumerDir);
  const bundledCliLab01 = timeSubprocessRuns([installedCliBin, "labs", "run", "lab-01-healthy-three-tier", "--json", "--quiet"], 3, consumerDir);

  const studioAssetsDir = join(repoRoot, "packages/studio/dist/assets");
  const studioAssets = readdirSync(studioAssetsDir)
    .map((name) => ({
      name,
      bytes: statSync(join(studioAssetsDir, name)).size,
      role: name.startsWith("simulation.worker-") ? "worker" : name.endsWith(".js") ? "client-js" : "other"
    }))
    .sort((a, b) => b.bytes - a.bytes);

  return {
    bundledArtifacts: {
      sdkIndexBytes: sdkStats.indexEntryBytes,
      sdkLabsBytes: sdkStats.labsEntryBytes,
      sdkTgzBytes: statSync(tarballs.sdkTgz).size,
      sdkTarEntries: tarballs.sdkTarEntries,
      cliBinBytes: cliStats.binBytes,
      cliTgzBytes: statSync(tarballs.cliTgz).size,
      cliTarEntries: tarballs.cliTarEntries
    },
    bundledCliColdStart: {
      versionJsonMs: bundledCliVersion,
      lab01RunMs: bundledCliLab01
    },
    studioAssets
  };
}

function measureCore100kPhaseBreakdown(definition) {
  const th0 = performance.now();
  const simDirect = hydrateExperiment(definition);
  const th1 = performance.now();
  const outDirect = simDirect.engine.runToCompletion();
  const tRun1 = performance.now();
  computeTraceDigest(simDirect.trace);
  const tDigest1 = performance.now();
  simDirect.metrics.getSummary(outDirect.virtualTimeUs);
  const tMetrics1 = performance.now();

  const lineage = new TraceLineageStore();
  const ck = new CheckpointManager(lineage);
  const bm = new BranchManager(ck, lineage);
  const { sim: simSdkLoop } = bm.initTrunkWorkspace(definition);
  const tl0 = performance.now();
  simSdkLoop.engine.initialize();
  simSdkLoop.engine.markRunning();
  while (simSdkLoop.engine.getRunStatus() === "RUNNING") {
    simSdkLoop.engine.stepBatch({ maxEvents: 2_000, maxWallClockMs: 8, nowMs: () => performance.now() });
  }
  const tl1 = performance.now();
  bm.syncBranchProgress("trunk", simSdkLoop);
  const tSync1 = performance.now();

  const directSimMs = tRun1 - th1;
  const sdkLoopMs = tl1 - tl0;
  return {
    eventsProcessed: outDirect.eventsProcessed,
    hydrateMs: Number((th1 - th0).toFixed(2)),
    directSimMs: Number(directSimMs.toFixed(2)),
    directTraceDigestMs: Number((tDigest1 - tRun1).toFixed(2)),
    directMetricsMs: Number((tMetrics1 - tDigest1).toFixed(2)),
    sdkStepBatchLoopMs: Number(sdkLoopMs.toFixed(2)),
    sdkLoopOnlyOverheadPct: Number((((sdkLoopMs - directSimMs) / directSimMs) * 100).toFixed(2)),
    branchSyncSealSegmentMs: Number((tSync1 - tl1).toFixed(2))
  };
}

async function main() {
  const tmpRoot = mkdtempSync(join(tmpdir(), "paradox-bench-v060-"));
  try {
    const workspaceCliVersion = timeSubprocessRuns([workspaceCliBin, "--version", "--json"], 5);
    const workspaceCliLab01 = timeSubprocessRuns([workspaceCliBin, "labs", "run", "lab-01-healthy-three-tier", "--json", "--quiet"], 3);

    const lab01Overview = await measureDirectVsSdk(
      "Lab 01 Standard (3,280 events)",
      getLab("lab-01-healthy-three-tier").definition
    );

    const highScaleResults = [];
    for (const item of build100kWorkloads()) {
      highScaleResults.push(await measureDirectVsSdk(item.name, item.definition));
    }

    // Small slice async overhead check + isolated phase breakdown on 100k Core
    const core100kDef = build100kWorkloads()[0].definition;
    const core100kPhaseBreakdown = measureCore100kPhaseBreakdown(core100kDef);
    const tSyncSmall0 = performance.now();
    const syncSmall = runExperiment(core100kDef);
    const syncSmallMs = performance.now() - tSyncSmall0;
    const tAsyncFine0 = performance.now();
    const asyncFine = await runExperimentAsync(core100kDef, { maxSliceEvents: 200, maxSliceWallMs: 2 });
    const asyncFineMs = performance.now() - tAsyncFine0;
    if (syncSmall.canonicalStateHash !== asyncFine.canonicalStateHash) {
      throw new Error("Core 100k fine-slice hash mismatch");
    }

    const comparisonSlicing = await measureComparisonSlicing();
    const batch32Consensus = measureBatchInIsolatedSubprocess();
    const snapshotsAndBundles = measureSnapshotsAndBundles();
    const packagingAndStudio = measureDistAndStudioSizes(tmpRoot);

    stdout.write(
      `${JSON.stringify(
        {
          benchmarkVersion: "0.6.0",
          nodeVersion: process.version,
          platform: `${process.platform}/${process.arch}`,
          cliPerformance: {
            workspaceCli: {
              versionJsonMs: workspaceCliVersion,
              lab01RunMs: workspaceCliLab01
            },
            bundledInstalledCli: packagingAndStudio.bundledCliColdStart
          },
          sdkVsDirect: {
            shortLab01: lab01Overview,
            highScale100k: highScaleResults,
            core100kPhaseBreakdown,
            fineSliceAsyncOnCore100k: {
              syncMs: Number(syncSmallMs.toFixed(2)),
              asyncSlice200Events2Ms: Number(asyncFineMs.toFixed(2)),
              slicesExecuted: asyncFine.executionTelemetry.slicesExecuted,
              overheadPct: Number((((asyncFineMs - syncSmallMs) / syncSmallMs) * 100).toFixed(2))
            }
          },
          comparisonSlicing,
          batch32Consensus,
          snapshotsAndBundles,
          bundledArtifacts: packagingAndStudio.bundledArtifacts,
          studioAssets: packagingAndStudio.studioAssets
        },
        null,
        2
      )}\n`
    );
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  stderr.write(`${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
  process.exitCode = 1;
});
