import { Buffer } from "node:buffer";
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import process, { stderr, stdout } from "node:process";
import { clearTimeout, setTimeout } from "node:timers";
import { fileURLToPath } from "node:url";

import {
  SimulationEngine,
  asSimTimeUs,
  EventPriority
} from "../../packages/core/dist/index.js";
import {
  LAB_CONS_COUNTERFACTUAL_COMPARISON,
  LAB_HEALTHY_THREE_TIER
} from "../../packages/labs/dist/index.js";
import {
  createSimulationSession,
  runBatch
} from "../../packages/sdk/dist/index.js";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../..");

function memSnapshot() {
  const m = process.memoryUsage();
  const maxRssBytes = process.resourceUsage().maxRSS * 1024;
  return {
    rssMiB: Number((m.rss / 1048576).toFixed(2)),
    heapUsedMiB: Number((m.heapUsed / 1048576).toFixed(2)),
    heapTotalMiB: Number((m.heapTotal / 1048576).toFixed(2)),
    maxRssMiB: Number((maxRssBytes / 1048576).toFixed(2)),
    activeResources: process.getActiveResourcesInfo().length
  };
}

function maybeGc() {
  if (typeof globalThis.gc === "function") {
    globalThis.gc();
  }
}

async function runSubprocessChurn(cycles) {
  const cliBin = join(repoRoot, "packages/cli/dist/bin.js");
  let spawned = 0;
  let cleanlyExited = 0;
  for (let i = 0; i < cycles; i += 1) {
    spawned += 1;
    const args =
      i % 2 === 0
        ? [cliBin, "--version", "--json"]
        : [cliBin, "labs", "run", LAB_HEALTHY_THREE_TIER.id, "--json", "--quiet"];
    await new Promise((res, rej) => {
      const child = spawn(process.execPath, args, { stdio: ["ignore", "ignore", "ignore"] });
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
      }, 10_000);
      const sigtermTimer =
        i === 5
          ? // Deliberate abort mid-run to verify termination & zero zombie handles
            setTimeout(() => {
              child.kill("SIGTERM");
            }, 25)
          : null;
      child.on("error", (err) => {
        clearTimeout(timer);
        if (sigtermTimer) clearTimeout(sigtermTimer);
        rej(err);
      });
      child.on("close", (code, sig) => {
        clearTimeout(timer);
        if (sigtermTimer) clearTimeout(sigtermTimer);
        if (code === 0 || (i === 5 && (sig === "SIGTERM" || code === 4 || code === 143))) {
          cleanlyExited += 1;
        }
        res();
      });
    });
  }
  return { spawned, cleanlyExited, ok: spawned === cleanlyExited };
}

async function main() {
  const t0 = performance.now();
  const checks = [];
  const startMem = memSnapshot();

  function record(id, ok, details) {
    checks.push({ id, ok, details });
    if (!ok) {
      stderr.write(`STRESS_FAIL ${id}: ${JSON.stringify(details)}\n`);
    }
  }

  // 1. Deterministic zero-time cycle guard
  {
    const engine = new SimulationEngine({
      engineVersion: "0.8.0",
      experimentSchemaVersion: "1.0.0",
      masterSeed: "stress-cycle",
      limits: { maxSameTimestampEvents: 50, maxSimulationEvents: 1000 }
    });
    engine.registerComponent({
      id: "looper",
      kind: "probe",
      init(ctx) {
        ctx.schedule({ timestampUs: ctx.virtualTimeUs, priority: EventPriority.COMPONENT_WORK, targetComponentId: "looper", kind: "LOOP", payload: {} });
      },
      onEvent(ev, ctx) {
        if (ev.kind === "LOOP") {
          ctx.schedule({ timestampUs: ctx.virtualTimeUs, priority: EventPriority.COMPONENT_WORK, targetComponentId: "looper", kind: "LOOP", payload: {} });
        }
      },
      snapshot() { return {}; },
      restore() {},
      isIdle() { return false; }
    });
    engine.initialize();
    const res = engine.runToCompletion();
    const errCode = res.error?.code ?? null;
    record("zero-time-cycle-guard", res.status === "ABORTED_LIMIT_EXCEEDED" && errCode === "ZERO_TIME_CYCLE_LIMIT_EXCEEDED", {
      status: res.status,
      eventsProcessed: res.eventsProcessed,
      errCode
    });
  }

  // 2. Deterministic event-queue / pending ceiling
  {
    const engine = new SimulationEngine({
      engineVersion: "0.8.0",
      experimentSchemaVersion: "1.0.0",
      masterSeed: "stress-pending",
      limits: { maxPendingEvents: 100, maxSimulationEvents: 5000 }
    });
    engine.registerComponent({
      id: "flooder",
      kind: "probe",
      init(ctx) {
        for (let i = 0; i < 150; i += 1) {
          ctx.schedule({ timestampUs: asSimTimeUs(1000 + i), priority: EventPriority.COMPONENT_WORK, targetComponentId: "flooder", kind: "PING", payload: { i } });
        }
      },
      onEvent() {},
      snapshot() { return {}; },
      restore() {},
      isIdle() { return false; }
    });
    let errCode = null;
    try {
      engine.initialize();
    } catch (err) {
      errCode = err && typeof err === "object" && "code" in err ? String(err.code) : String(err);
    }
    record("event-queue-pending-ceiling", errCode === "RESOURCE_LIMIT_EXCEEDED", { errCode });
  }

  // 3. Trace retention RING_BUFFER vs HALT_ON_LIMIT
  {
    const base = JSON.parse(JSON.stringify(LAB_HEALTHY_THREE_TIER.definition));
    base.limits = { ...(base.limits ?? {}), maxTraceEvents: 200 };
    const ringSes = createSimulationSession(base, { traceOverflowPolicy: "RING_BUFFER" });
    const ringRes = ringSes.runToCompletion();
    ringSes.dispose();

    const haltSes = createSimulationSession(base, { traceOverflowPolicy: "HALT_ON_LIMIT" });
    const haltRes = haltSes.runToCompletion();
    haltSes.dispose();

    record(
      "trace-retention-ring-vs-halt",
      ringRes.termination.status === "COMPLETED_BY_CONDITION" &&
        ringRes.traceDigest.traceTruncated === true &&
        ringRes.traceDigest.traceEvictedCount > 0 &&
        haltRes.termination.status === "ABORTED_LIMIT_EXCEEDED",
      {
        ringStatus: ringRes.termination.status,
        ringTruncated: ringRes.traceDigest.traceTruncated,
        ringEvicted: ringRes.traceDigest.traceEvictedCount,
        haltStatus: haltRes.termination.status
      }
    );
  }

  // 4. Auto-checkpoint maxAuto=20 FIFO protecting pinned manual/base + default branch ceiling (16; hard ceiling 32)
  {
    const ses = createSimulationSession(LAB_HEALTHY_THREE_TIER.definition, {
      autoCheckpointPolicy: { mode: "INTERVAL_EVENTS", everyEvents: 1, maxRetainedAuto: 20 }
    });
    ses.step(1);
    const manual = ses.captureCheckpoint({ label: "pinned-anchor", pinned: true });
    let hitBranchCap = false;
    try {
      for (let i = 0; i < 35; i += 1) {
        ses.forkBranch({ fromCheckpointId: manual.checkpointId, name: `b-${i}`, mutations: [] });
      }
    } catch (err) {
      hitBranchCap = Boolean(err && typeof err === "object" && "code" in err && String(err.code).includes("LIMIT"));
    }
    const ckpts = ses.listCheckpoints();
    const branches = ses.listBranches();
    const pinnedStillPresent = ckpts.some((c) => c.checkpointId === manual.checkpointId);
    ses.dispose();
    record("checkpoint-and-branch-ceilings", hitBranchCap && pinnedStillPresent && branches.length <= 32, {
      hitBranchCap,
      pinnedStillPresent,
      branchCount: branches.length,
      checkpointCount: ckpts.length
    });
  }

  // 5. Batch expansion limit (>128 rejected) + exact 128-run sweep RSS/trace retention
  {
    let rejected129 = false;
    try {
      runBatch({
        batchSchemaVersion: "1.0.0",
        name: "over-128",
        source: { kind: "EXPERIMENT", experiment: LAB_HEALTHY_THREE_TIER.definition },
        seedSpec: { mode: "RANGE", startSeed: 1, count: 129 },
        axes: []
      });
    } catch {
      rejected129 = true;
    }

    const tiny = JSON.parse(JSON.stringify(LAB_HEALTHY_THREE_TIER.definition));
    tiny.termination = { maxVirtualTimeMs: 300, stopWhenIdle: true };
    const report128 = runBatch(
      {
        batchSchemaVersion: "1.0.0",
        name: "stress-128",
        source: { kind: "EXPERIMENT", experiment: tiny },
        seedSpec: { mode: "RANGE", startSeed: 1, count: 128 },
        axes: []
      },
      { maxRunsOverride: 128 }
    );
    const snapAfter128 = memSnapshot();
    const zeroTraceRetained = report128.runs.every((r) => !("events" in r) && !("trace" in r));
    record(
      "batch-128-ceiling-and-no-trace-retention",
      rejected129 && report128.completedRunCount === 128 && zeroTraceRetained && snapAfter128.maxRssMiB < 512,
      {
        rejected129,
        completedRunCount: report128.completedRunCount,
        zeroTraceRetained,
        maxRssMiB: snapAfter128.maxRssMiB,
        reportBytes: Buffer.byteLength(JSON.stringify(report128), "utf8")
      }
    );
  }

  // 6. Async single-flight, cancellation, timeout, internal failure & lock release
  {
    const ses = createSimulationSession(LAB_HEALTHY_THREE_TIER.definition);
    const ac = new globalThis.AbortController();
    const p1 = ses.runToCompletionAsync({
      signal: ac.signal,
      maxSliceEvents: 2,
      async onProgress() {
        await Promise.resolve();
      }
    });
    let lockErr = null;
    try {
      ses.step();
    } catch (err) {
      lockErr = err && typeof err === "object" && "code" in err ? String(err.code) : String(err);
    }
    ac.abort();
    const r1 = await p1;
    ses.dispose();

    const sTmo = createSimulationSession(LAB_HEALTHY_THREE_TIER.definition);
    let clockTick = 0;
    const rTmo = await sTmo.runToCompletionAsync({
      maxWallClockMs: 5,
      maxSliceEvents: 5,
      nowMs: () => {
        clockTick += 10;
        return clockTick;
      }
    });
    sTmo.dispose();

    const sFail = createSimulationSession(LAB_HEALTHY_THREE_TIER.definition);
    let failErr = null;
    try {
      await sFail.runToCompletionAsync({
        maxSliceEvents: 2,
        onProgress() {
          throw new Error("CALLBACK_BOOM");
        }
      });
    } catch (err) {
      failErr = err && typeof err === "object" && "code" in err ? String(err.code) : String(err);
    }
    // Session must remain inspectable/disposable (lock released)
    const disposedLockReleased = sFail.getState() === "FAILED_INTERNAL";
    sFail.dispose();

    record(
      "async-lock-cancel-timeout-failure",
      lockErr === "OPERATION_IN_PROGRESS" &&
        r1.termination.status === "ABORTED_USER_CANCEL" &&
        rTmo.termination.status === "ABORTED_SAFETY_TIMEOUT" &&
        failErr === "INTERNAL_ERROR" &&
        disposedLockReleased,
      { lockErr, cancelStatus: r1.termination.status, timeoutStatus: rTmo.termination.status, failErr, disposedLockReleased }
    );
  }

  // 7. 100 rapid run/fork/compare/delete + deferred lazy trace sealing cycles (R-03)
  {
    let warmupHeap = 0;
    const beforeHandles = process.getActiveResourcesInfo().length;
    for (let i = 0; i < 100; i += 1) {
      const def = i % 2 === 0 ? LAB_HEALTHY_THREE_TIER.definition : LAB_CONS_COUNTERFACTUAL_COMPARISON.definition;
      const ses = createSimulationSession(def);
      ses.step(2);
      const ckpt = ses.captureCheckpoint({ label: `c-${i}` });
      ses.runToCompletion();
      const forked = ses.forkBranch({
        fromCheckpointId: ckpt.checkpointId,
        name: `f-${i}`,
        mutations: []
      });
      ses.runToCompletion();
      ses.compareBranches({ branchIdA: "trunk", branchIdB: forked.branch.branchId, windowMode: "FULL_RUN" });
      ses.switchBranch("trunk");
      ses.deleteBranch(forked.branch.branchId, true);
      ses.dispose();
      if (i === 19) {
        maybeGc();
        warmupHeap = process.memoryUsage().heapUsed / 1048576;
      }
    }
    maybeGc();
    const endHeap = process.memoryUsage().heapUsed / 1048576;
    const afterHandles = process.getActiveResourcesInfo().length;
    const postWarmupGrowthMiB = Number((endHeap - warmupHeap).toFixed(2));
    record("branch-churn-100-deferred-sealing", postWarmupGrowthMiB < 64 && afterHandles <= beforeHandles + 2, {
      warmupHeapMiB: Number(warmupHeap.toFixed(2)),
      endHeapMiB: Number(endHeap.toFixed(2)),
      postWarmupGrowthMiB,
      beforeHandles,
      afterHandles
    });
  }

  // 8. Worker-like subprocess lifecycle churn
  {
    const sub = await runSubprocessChurn(10);
    record("subprocess-lifecycle-churn", sub.ok, sub);
  }

  const endMem = memSnapshot();
  const allPassed = checks.every((c) => c.ok);
  const report = {
    schemaVersion: "1.0.0",
    phase: "P8.2",
    durationMs: Number((performance.now() - t0).toFixed(2)),
    gcExposed: typeof globalThis.gc === "function",
    startMem,
    endMem,
    allPassed,
    checks
  };

  const outIdx = process.argv.indexOf("--out");
  const outPath = outIdx >= 0 && process.argv[outIdx + 1] ? resolve(repoRoot, process.argv[outIdx + 1]) : null;
  const text = `${JSON.stringify(report, null, 2)}\n`;
  if (outPath) {
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, text, "utf8");
  }
  stdout.write(text);
  if (!allPassed) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  stderr.write(`${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
  process.exitCode = 1;
});
