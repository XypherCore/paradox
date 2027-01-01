import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import process, { stderr, stdout } from "node:process";
import { fileURLToPath } from "node:url";

import {
  LAB_CONS_COUNTERFACTUAL_COMPARISON,
  LAB_CONS_HEALTHY_CONSENSUS,
  LAB_HEALTHY_THREE_TIER,
  LAB_REPL_HEALTHY_BASELINE,
  LAB_RESIL_RETRY_STORM_BACKOFF
} from "../../packages/labs/dist/index.js";
import { createSimulationSession, runBatch } from "../../packages/sdk/dist/index.js";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../..");

const REQUIRED_FULL_SOAK_MS = 7_200_000; // 2 hours
const WARMUP_MS = 900_000; // 15 minutes
const MAX_SLOPE_MIB_PER_MIN = 0.25;
const MAX_POST_WARMUP_GROWTH_MIB = 64;
const MAX_PEAK_RSS_MIB = 768;

function argNum(name, fallback) {
  const idx = process.argv.indexOf(name);
  if (idx < 0 || !process.argv[idx + 1]) return fallback;
  const n = Number(process.argv[idx + 1]);
  if (!Number.isFinite(n) || n <= 0) {
    throw new Error(`Invalid numeric value for ${name}: ${process.argv[idx + 1]}`);
  }
  return n;
}

function linearSlopePerMin(points) {
  if (points.length < 2) return 0;
  const n = points.length;
  let sx = 0, sy = 0, sxx = 0, sxy = 0;
  for (const p of points) {
    const x = p.elapsedMs / 60_000;
    const y = p.heapUsedMiB;
    sx += x; sy += y; sxx += x * x; sxy += x * y;
  }
  const denom = n * sxx - sx * sx;
  return denom === 0 ? 0 : (n * sxy - sx * sy) / denom;
}

function detectCommitSha() {
  const idx = process.argv.indexOf("--commit");
  if (idx >= 0 && process.argv[idx + 1]) return process.argv[idx + 1];
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoRoot, encoding: "utf8" }).trim();
  } catch {
    return "unknown";
  }
}

function sample(activeWorkloadMs, totalWallMs, cycle, totalEvents, failures, suspendedGapCount) {
  if (typeof globalThis.gc === "function") {
    globalThis.gc();
  }
  const m = process.memoryUsage();
  const maxRssBytes = process.resourceUsage().maxRSS * 1024;
  return {
    ts: new Date().toISOString(),
    elapsedMs: Number(activeWorkloadMs.toFixed(0)),
    activeWorkloadMs: Number(activeWorkloadMs.toFixed(0)),
    totalWallMs: Number(totalWallMs.toFixed(0)),
    cycle,
    totalEvents,
    failures,
    suspendedGapCount,
    rssMiB: Number((m.rss / 1048576).toFixed(2)),
    heapUsedMiB: Number((m.heapUsed / 1048576).toFixed(2)),
    heapTotalMiB: Number((m.heapTotal / 1048576).toFixed(2)),
    externalMiB: Number((m.external / 1048576).toFixed(2)),
    arrayBuffersMiB: Number((m.arrayBuffers / 1048576).toFixed(2)),
    maxRssMiB: Number((maxRssBytes / 1048576).toFixed(2)),
    activeResources: process.getActiveResourcesInfo().length,
    throughputEvPerSec: activeWorkloadMs > 0 ? Math.round((totalEvents / activeWorkloadMs) * 1000) : 0
  };
}

function runCycle(cycleIndex) {
  const workloads = [
    LAB_HEALTHY_THREE_TIER.definition,
    LAB_REPL_HEALTHY_BASELINE.definition,
    LAB_RESIL_RETRY_STORM_BACKOFF.definition,
    LAB_CONS_HEALTHY_CONSENSUS.definition
  ];
  let events = 0;
  for (const def of workloads) {
    const s = createSimulationSession(def);
    const res = s.runToCompletion();
    events += res.termination.eventsProcessed;
    s.dispose();
  }

  // Fork / mutate / compare / bundle round-trip / delete cycle
  const bSes = createSimulationSession(LAB_CONS_COUNTERFACTUAL_COMPARISON.definition);
  bSes.step(2);
  const ckpt = bSes.captureCheckpoint({ label: `soak-${cycleIndex}` });
  bSes.runToCompletion();
  const forked = bSes.forkBranch({ fromCheckpointId: ckpt.checkpointId, name: `soak-f-${cycleIndex}`, mutations: [] });
  const fRes = bSes.runToCompletion();
  events += fRes.termination.eventsProcessed;
  bSes.compareBranches({ branchIdA: "trunk", branchIdB: forked.branch.branchId, windowMode: "FULL_RUN" });
  bSes.exportWorkspaceBundle("2026-12-29T00:00:00.000Z");
  bSes.switchBranch("trunk");
  bSes.deleteBranch(forked.branch.branchId, true);
  bSes.dispose();

  // 16-run bounded batch sweep
  const batch = runBatch({
    batchSchemaVersion: "1.0.0",
    name: `soak-batch-${cycleIndex}`,
    source: { kind: "EXPERIMENT", experiment: LAB_HEALTHY_THREE_TIER.definition },
    seedSpec: { mode: "RANGE", startSeed: 1 + (cycleIndex * 16), count: 16 },
    axes: []
  });
  events += batch.totalEventsExecuted;
  return events;
}

function main() {
  const durationMs = argNum("--duration-ms", REQUIRED_FULL_SOAK_MS);
  const intervalMs = argNum("--sample-interval-ms", 60_000);
  const verifyHarnessOnly = process.argv.includes("--verify-harness");
  const outIdx = process.argv.indexOf("--out");
  const outPath = resolve(
    repoRoot,
    outIdx >= 0 && process.argv[outIdx + 1]
      ? process.argv[outIdx + 1]
      : verifyHarnessOnly
        ? "validation/evidence/v0.8.0-soak-harness-check.jsonl"
        : "validation/evidence/v0.8.0-soak-samples.jsonl"
  );
  const summaryIdx = process.argv.indexOf("--out-summary");
  const summaryPath =
    summaryIdx >= 0 && process.argv[summaryIdx + 1]
      ? resolve(repoRoot, process.argv[summaryIdx + 1])
      : verifyHarnessOnly
        ? null
        : resolve(repoRoot, "validation/evidence/v0.8.0-soak-summary.json");
  const commitSha = detectCommitSha();

  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, "", "utf8");

  const startWallMs = Date.now();
  let activeWorkloadMs = 0;
  let nextSampleAt = intervalMs;
  let cycle = 0;
  let totalEvents = 0;
  let failures = 0;
  let suspendedGapCount = 0;
  let maxCycleGapMs = 0;
  const recentCycleDurations = [];
  const samples = [];

  const initial = sample(0, 0, 0, 0, 0, 0);
  samples.push(initial);
  appendFileSync(outPath, `${JSON.stringify(initial)}\n`, "utf8");

  // Run strictly until ACTUAL active workload execution reaches durationMs,
  // excluding any suspended-host / sleep jumps detected via Date.now() vs cycle baseline.
  while (activeWorkloadMs < durationMs) {
    cycle += 1;
    const cycleWall0 = Date.now();
    const cyclePerf0 = performance.now();
    try {
      totalEvents += runCycle(cycle);
    } catch (err) {
      failures += 1;
      stderr.write(`SOAK_CYCLE_FAILURE cycle=${String(cycle)}: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
      break;
    }
    const cyclePerfDt = Math.max(0, performance.now() - cyclePerf0);
    const cycleWallDt = Math.max(0, Date.now() - cycleWall0);
    const wallSkew = Math.max(0, cycleWallDt - cyclePerfDt);

    let effectiveActiveDt = cyclePerfDt;
    // Detect host sleep: either wall clock jumped > 10s past monotonic perf clock,
    // or a single cycle took > 10x the median warmup cycle AND > 15s.
    const medianCycleMs =
      recentCycleDurations.length >= 5
        ? [...recentCycleDurations].sort((a, b) => a - b)[Math.floor(recentCycleDurations.length / 2)]
        : 0;
    const isSleepAnomaly =
      wallSkew > 10_000 || (medianCycleMs > 0 && cyclePerfDt > Math.max(15_000, medianCycleMs * 10));

    if (isSleepAnomaly) {
      suspendedGapCount += 1;
      const gap = Math.max(wallSkew, Math.max(0, cyclePerfDt - medianCycleMs));
      if (gap > maxCycleGapMs) maxCycleGapMs = gap;
      // Do NOT count suspended host gap toward active workload time.
      effectiveActiveDt = medianCycleMs > 0 ? Math.min(cyclePerfDt, medianCycleMs) : Math.min(cyclePerfDt, 1_500);
    } else {
      if (recentCycleDurations.length < 30) recentCycleDurations.push(cyclePerfDt);
      if (cycleWallDt > maxCycleGapMs) maxCycleGapMs = cycleWallDt;
    }

    activeWorkloadMs += effectiveActiveDt;
    const totalWallMs = Date.now() - startWallMs;
    if (activeWorkloadMs >= nextSampleAt || activeWorkloadMs >= durationMs) {
      const s = sample(activeWorkloadMs, totalWallMs, cycle, totalEvents, failures, suspendedGapCount);
      samples.push(s);
      appendFileSync(outPath, `${JSON.stringify(s)}\n`, "utf8");
      nextSampleAt = activeWorkloadMs + intervalMs;
    }
  }

  const totalWallMs = Date.now() - startWallMs;
  const twoHourSoakCompleted =
    !verifyHarnessOnly && failures === 0 && activeWorkloadMs >= REQUIRED_FULL_SOAK_MS;
  const peakRssMiB = Math.max(...samples.map((s) => s.maxRssMiB));
  const postWarmup = samples.filter((s) => s.activeWorkloadMs >= WARMUP_MS);
  const slopeMiBPerMin = linearSlopePerMin(postWarmup);
  const warmupBaseline = postWarmup[0] ?? initial;
  const finalSample = samples[samples.length - 1] ?? initial;
  const postWarmupGrowthMiB = Number((finalSample.heapUsedMiB - warmupBaseline.heapUsedMiB).toFixed(2));
  const handleDelta = finalSample.activeResources - initial.activeResources;

  const summary = {
    schemaVersion: "1.1.0",
    phase: "P8.2/P8.6",
    commitSha,
    mode: verifyHarnessOnly ? "HARNESS_VERIFICATION_ONLY" : "WALL_CLOCK_SOAK",
    twoHourSoakCompleted,
    requiredDurationMs: REQUIRED_FULL_SOAK_MS,
    activeWorkloadMs: Number(activeWorkloadMs.toFixed(0)),
    totalWallMs: Number(totalWallMs.toFixed(0)),
    suspendedGapCount,
    maxCycleGapMs: Number(maxCycleGapMs.toFixed(0)),
    cyclesCompleted: cycle,
    failures,
    totalEvents,
    gcExposed: typeof globalThis.gc === "function",
    sampleCount: samples.length,
    samplesPath: relative(repoRoot, outPath),
    peakRssMiB,
    postWarmupSamples: postWarmup.length,
    slopeMiBPerMin: Number(slopeMiBPerMin.toFixed(4)),
    postWarmupGrowthMiB,
    handleDelta,
    criteria: {
      maxSlopeMiBPerMin: MAX_SLOPE_MIB_PER_MIN,
      maxPostWarmupGrowthMiB: MAX_POST_WARMUP_GROWTH_MIB,
      maxPeakRssMiB: MAX_PEAK_RSS_MIB,
      maxHandleDelta: 2,
      maxFailures: 0
    },
    passedCriteria:
      failures === 0 &&
      peakRssMiB < MAX_PEAK_RSS_MIB &&
      handleDelta <= 2 &&
      (!twoHourSoakCompleted ||
        (slopeMiBPerMin <= MAX_SLOPE_MIB_PER_MIN && postWarmupGrowthMiB <= MAX_POST_WARMUP_GROWTH_MIB)),
    note: twoHourSoakCompleted
      ? "Actual active 2-hour soak completed (suspended host gaps excluded). Finite soak does not prove universal absence of memory leaks."
      : "HARNESS_VERIFICATION_ONLY / INCOMPLETE — NOT a substitute for the required 2-hour active soak (UQ-040)."
  };

  if (summaryPath) {
    mkdirSync(dirname(summaryPath), { recursive: true });
    writeFileSync(summaryPath, `${JSON.stringify(summary, null, 2)}\n`, "utf8");
  }
  stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  if (!summary.passedCriteria) {
    stderr.write("SOAK_CRITERIA_FAILED\n");
    process.exitCode = 1;
  } else if (!verifyHarnessOnly && !twoHourSoakCompleted) {
    process.exitCode = 2;
  }
}

main();
