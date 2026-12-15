import { describe, expect, it } from "vitest";
import {
  ParadoxSdkError,
  createExperimentBuilder,
  createMacrotaskYieldScheduler,
  createSimulationSession,
  runExperiment,
  runExperimentAsync,
  type CooperativeYieldScheduler
} from "../src/index.js";

function makeDeterministicExperiment(maxRequests = 40, rateRps = 200, maxVirtualTimeMs = 1_500) {
  return createExperimentBuilder({
    id: "sdk-async-test",
    name: "SDK Async & Lifecycle Test",
    seed: 12345
  })
    .withTermination({ maxVirtualTimeMs, stopWhenIdle: true })
    .addNode({
      id: "c1",
      kind: "client",
      label: "Client",
      position: { x: 0, y: 0 },
      config: {
        targetId: "app1",
        arrivalPattern: "finite_batch",
        rateRps,
        maxRequests,
        requestTimeoutMs: 250,
        readRatio: 0.5
      }
    })
    .addNode({
      id: "app1",
      kind: "app_server",
      label: "App",
      position: { x: 100, y: 0 },
      config: {
        serviceTimeMs: 3,
        maxConcurrency: 2,
        maxQueueDepth: 16,
        downstreamTargetId: "db1",
        downstreamTimeoutMs: 150
      }
    })
    .addNode({
      id: "db1",
      kind: "database",
      label: "DB",
      position: { x: 200, y: 0 },
      config: {
        readLatencyMs: 2,
        writeLatencyMs: 4,
        maxConnections: 2,
        maxQueueDepth: 16
      }
    })
    .addLink({
      id: "l1",
      sourceId: "c1",
      targetId: "app1",
      forward: { baseLatencyMs: 1, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
      reverse: { baseLatencyMs: 1, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
    })
    .addLink({
      id: "l2",
      sourceId: "app1",
      targetId: "db1",
      forward: { baseLatencyMs: 1, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
      reverse: { baseLatencyMs: 1, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
    })
    .build();
}

describe("@paradox/sdk SimulationSession lifecycle, ownership, cooperative async & cancellation", () => {
  it("hides internal engine objects and enforces input/output defensive cloning", () => {
    const exp = makeDeterministicExperiment(12);
    const session = createSimulationSession(exp);
    try {
      // Mutating caller definition post-session creation must have no effect
      (exp.nodes[0]!.position as { x: number }).x = 9999;
      expect(session.getEffectiveConfig().nodes[0]!.position.x).toBe(0);

      // No internal SimulationEngine / PrngRegistry / Heap references exposed on instance properties
      for (const propName of [...Object.keys(session), ...Object.getOwnPropertyNames(session)]) {
        const val = (session as unknown as Record<string, unknown>)[propName];
        expect(propName).not.toMatch(/^(?:engine|prng|heap|branchManager|checkpointManager|traceLineage|hydrated)$/i);
        if (val && typeof val === "object") {
          expect(val.constructor?.name).not.toBe("SimulationEngine");
        }
      }

      const stepOut = session.step(3);
      expect(stepOut.stepsExecuted).toBe(3);
      expect(session.getState()).toBe("PAUSED");

      const cfgCopy = session.getEffectiveConfig();
      (cfgCopy.nodes[0]!.position as { x: number }).x = 777;
      expect(session.getEffectiveConfig().nodes[0]!.position.x).toBe(0);

      const final = session.runToCompletion();
      expect(final.complete).toBe(true);
      expect(final.termination.status).toBe("COMPLETED_BY_CONDITION");

      // Mutating returned metrics/trace/result copies must not change subsequent reads
      (final.metrics as { completedRequests: number }).completedRequests = -999;
      expect(session.getResult().metrics.completedRequests).toBeGreaterThan(0);

      const tracePage = session.queryTrace();
      expect(tracePage.totalMatched).toBeGreaterThan(0);
      if (tracePage.events[0]) {
        (tracePage.events[0] as { type: string }).type = "MUTATED_BY_CALLER";
        expect(session.queryTrace().events[0]!.type).not.toBe("MUTATED_BY_CALLER");
      }
    } finally {
      session.dispose();
    }
    expect(session.getState()).toBe("DISPOSED");
    expect(() => session.getMetrics()).toThrowError(ParadoxSdkError);
  });

  it("yields genuinely to the host event loop between bounded slices with bit-for-bit deterministic parity", async () => {
    const exp = makeDeterministicExperiment(30, 150, 2_000);
    const syncRes = runExperiment(exp);
    expect(syncRes.complete).toBe(true);

    let hostMacrotaskRanBetweenSlices = false;
    let slicesYielded = 0;
    const baseScheduler = createMacrotaskYieldScheduler();
    const observableScheduler: CooperativeYieldScheduler = {
      async yieldSlice(signal) {
        slicesYielded += 1;
        await baseScheduler.yieldSlice(signal);
      }
    };

    const gTimer = (
      globalThis as unknown as {
        readonly setTimeout: (fn: () => void, ms?: number) => unknown;
      }
    ).setTimeout;
    const runPromise = runExperimentAsync(exp, {
      maxSliceEvents: 7,
      scheduler: observableScheduler,
      onProgress() {
        if (!hostMacrotaskRanBetweenSlices) {
          gTimer(() => {
            hostMacrotaskRanBetweenSlices = true;
          }, 0);
        }
      }
    });

    const smallSliceRes = await runPromise;
    const bigSliceRes = await runExperimentAsync(exp, { maxSliceEvents: 100 });

    expect(slicesYielded).toBeGreaterThan(3);
    expect(hostMacrotaskRanBetweenSlices).toBe(true);
    expect(smallSliceRes.canonicalStateHash).toBe(syncRes.canonicalStateHash);
    expect(bigSliceRes.canonicalStateHash).toBe(syncRes.canonicalStateHash);
    expect(smallSliceRes.traceDigest.digest).toBe(syncRes.traceDigest.digest);
    expect(smallSliceRes.termination.eventsProcessed).toBe(syncRes.termination.eventsProcessed);
    expect(smallSliceRes.termination.virtualTimeUs).toBe(syncRes.termination.virtualTimeUs);
  });

  it("handles pre-aborted signals, mid-flight cancellation, and wall-clock timeouts cleanly without false completion", async () => {
    const exp = makeDeterministicExperiment(40, 150, 2_000);

    type HostAbortController = {
      readonly signal: { readonly aborted: boolean; readonly reason?: unknown };
      abort(reason?: unknown): void;
    };
    const AbortCtrl = (
      globalThis as unknown as {
        readonly AbortController: new () => HostAbortController;
      }
    ).AbortController;

    // 1. Pre-aborted signal -> 0 steps executed
    const preAborted = new AbortCtrl();
    preAborted.abort("prior");
    const preRes = await runExperimentAsync(exp, { signal: preAborted.signal });
    expect(preRes.complete).toBe(false);
    expect(preRes.termination.status).toBe("ABORTED_USER_CANCEL");
    expect(preRes.termination.deterministic).toBe(false);
    expect(preRes.termination.eventsProcessed).toBe(0);

    // 2. Mid-flight AbortController triggered via async yield
    const midAbort = new AbortCtrl();
    const session = createSimulationSession(exp);
    try {
      let progressCalls = 0;
      const cancelRes = await session.runToCompletionAsync({
        maxSliceEvents: 5,
        signal: midAbort.signal,
        onProgress() {
          progressCalls += 1;
          if (progressCalls === 2) {
            midAbort.abort("stop-now");
          }
        }
      });
      expect(cancelRes.complete).toBe(false);
      expect(cancelRes.termination.status).toBe("ABORTED_USER_CANCEL");
      expect(cancelRes.termination.deterministic).toBe(false);
      expect(cancelRes.termination.eventsProcessed).toBeGreaterThanOrEqual(5);
      expect(session.getState()).toBe("ABORTED_USER_CANCEL");
    } finally {
      session.dispose();
    }

    // 3. Synthetic wall-clock timeout -> ABORTED_SAFETY_TIMEOUT
    let fakeNow = 100;
    const timeoutRes = await runExperimentAsync(exp, {
      maxSliceEvents: 4,
      maxWallClockMs: 15,
      nowMs: () => fakeNow,
      scheduler: {
        yieldSlice() {
          fakeNow += 10;
          return Promise.resolve();
        }
      }
    });
    expect(timeoutRes.complete).toBe(false);
    expect(timeoutRes.termination.status).toBe("ABORTED_SAFETY_TIMEOUT");
    expect(timeoutRes.termination.deterministic).toBe(false);
  });

  it("rejects concurrent mutations while running and releases lock on callback or scheduler failure and mid-run dispose", async () => {
    const exp = makeDeterministicExperiment(30, 150, 2_000);
    const baseline = runExperiment(exp);

    // 1. Concurrent operation rejection without corrupting active run
    const sConcurrent = createSimulationSession(exp);
    try {
      let sawConcurrentRejection = false;
      const pausedScheduler: CooperativeYieldScheduler = {
        async yieldSlice() {
          await expect(sConcurrent.runToCompletionAsync()).rejects.toThrowError(ParadoxSdkError);
          expect(() => sConcurrent.step(1)).toThrowError(ParadoxSdkError);
          expect(() => sConcurrent.captureCheckpoint()).toThrowError(ParadoxSdkError);
          expect(() => sConcurrent.injectFault({ type: "NODE_CRASH", targetId: "db1" })).toThrowError(ParadoxSdkError);
          try {
            sConcurrent.step(1);
          } catch (e) {
            expect((e as ParadoxSdkError).code).toBe("OPERATION_IN_PROGRESS");
            sawConcurrentRejection = true;
          }
          await createMacrotaskYieldScheduler().yieldSlice();
        }
      };

      const doneRes = await sConcurrent.runToCompletionAsync({
        maxSliceEvents: 8,
        scheduler: pausedScheduler
      });
      expect(sawConcurrentRejection).toBe(true);
      expect(doneRes.canonicalStateHash).toBe(baseline.canonicalStateHash);
    } finally {
      sConcurrent.dispose();
    }

    // 2. Callback failure -> FAILED_INTERNAL, lock released, checkpoints forbidden
    const sCallbackFail = createSimulationSession(exp);
    try {
      await expect(
        sCallbackFail.runToCompletionAsync({
          maxSliceEvents: 5,
          onProgress() {
            throw new Error("boom-in-progress");
          }
        })
      ).rejects.toThrowError(ParadoxSdkError);
      expect(sCallbackFail.getState()).toBe("FAILED_INTERNAL");
      expect(sCallbackFail.getResult().complete).toBe(false);
      expect(sCallbackFail.getResult().termination.status).toBe("FAILED_INTERNAL");
      expect(() => sCallbackFail.captureCheckpoint()).toThrowError(ParadoxSdkError);
    } finally {
      sCallbackFail.dispose();
    }

    // 3. Scheduler rejection -> FAILED_INTERNAL & lock released cleanly
    const sSchedFail = createSimulationSession(exp);
    try {
      await expect(
        sSchedFail.runToCompletionAsync({
          maxSliceEvents: 5,
          scheduler: {
            yieldSlice() {
              return Promise.reject(new Error("scheduler-died"));
            }
          }
        })
      ).rejects.toThrowError(ParadoxSdkError);
      expect(sSchedFail.getState()).toBe("FAILED_INTERNAL");
    } finally {
      sSchedFail.dispose();
    }

    // 4. Mid-run dispose() transitions cleanly to DISPOSED and rejects pending async operation with CANCELLED
    const sDispose = createSimulationSession(exp);
    let releaseYield!: () => void;
    const asyncPromise = sDispose.runToCompletionAsync({
      maxSliceEvents: 4,
      scheduler: {
        yieldSlice() {
          return new Promise<void>((resolve) => {
            releaseYield = resolve;
          });
        }
      }
    });
    // Wait a macrotask so first slice yields
    await createMacrotaskYieldScheduler().yieldSlice();
    sDispose.dispose();
    releaseYield();

    await expect(asyncPromise).rejects.toMatchObject({ code: "CANCELLED" });
    expect(sDispose.getState()).toBe("DISPOSED");
    expect(() => sDispose.getMetrics()).toThrowError(ParadoxSdkError);
  });
});
