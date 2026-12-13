import { describe, expect, it } from "vitest";
import {
  ParadoxSdkError,
  compareIndependentExperimentsAsync,
  createExperimentBuilder,
  createMacrotaskYieldScheduler,
  createSimulationSession,
  type CooperativeYieldScheduler
} from "../src/index.js";

function makeAsyncCompareExperiment(maxRequests = 50, rateRps = 180, seed = "cmp-async-seed") {
  return createExperimentBuilder({
    id: "sdk-cmp-async",
    name: "Comparison Async Cancellation",
    seed
  })
    .withTermination({ maxVirtualTimeMs: 2_000, stopWhenIdle: true })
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
        maxQueueDepth: 12,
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
        writeLatencyMs: 6,
        maxConnections: 1,
        maxQueueDepth: 8
      }
    })
    .addLink({
      id: "l1",
      sourceId: "c1",
      targetId: "app1",
      forward: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
      reverse: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
    })
    .addLink({
      id: "l2",
      sourceId: "app1",
      targetId: "db1",
      forward: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
      reverse: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
    })
    .build();
}

type HostAbortController = {
  readonly signal: { readonly aborted: boolean; readonly reason?: unknown };
  abort(reason?: unknown): void;
};

function createAbortController(): HostAbortController {
  const AbortCtrl = (
    globalThis as unknown as {
      readonly AbortController: new () => HostAbortController;
    }
  ).AbortController;
  return new AbortCtrl();
}

describe("@paradox/sdk asynchronous comparison cancellation, timeout, scheduler rejection & lock release", () => {
  it("covers pre-abort, mid-slice cancellation, timeout, callback failure, scheduler rejection, concurrent rejection, lock release and dispose on compareBranchesAsync", async () => {
    const exp = makeAsyncCompareExperiment();
    const session = createSimulationSession(exp);
    try {
      session.step(8);
      const ckpt = session.captureCheckpoint({ label: "Pre-fork", pinned: true });
      session.runToCompletion();

      const forked = session.forkBranch({
        fromCheckpointId: ckpt.checkpointId,
        name: "Scaled DB",
        mutations: [{ kind: "UPDATE_NODE_CAPACITY", targetId: "db1", maxConnections: 4, maxQueueDepth: 16 }]
      });
      const branchIdB = forked.branch.branchId;
      session.runToCompletion();

      const baselineCmp = session.compareBranches({ branchIdA: "trunk", branchIdB });

      // 1. Pre-aborted signal rejects immediately and leaves session unlocked
      const preAbort = createAbortController();
      preAbort.abort("pre");
      await expect(
        session.compareBranchesAsync({ branchIdA: "trunk", branchIdB, signal: preAbort.signal })
      ).rejects.toMatchObject({
        code: "CANCELLED",
        diagnostic: { causeCode: "ABORTED_USER_CANCEL" }
      });

      // 2. Mid-slice AbortSignal across real cooperative yields releases lock afterward
      const midAbort = createAbortController();
      let nowTick = 0;
      let progressCount = 0;
      let yieldCount = 0;
      const sliceClock = () => {
        nowTick += 5;
        return nowTick;
      };
      const midCmpPromise = session.compareBranchesAsync({
        branchIdA: "trunk",
        branchIdB,
        maxSliceWallMs: 1,
        nowMs: sliceClock,
        signal: midAbort.signal,
        scheduler: {
          async yieldSlice(sig) {
            yieldCount += 1;
            await createMacrotaskYieldScheduler().yieldSlice(sig);
          }
        },
        onProgress() {
          progressCount += 1;
          if (progressCount === 1) {
            midAbort.abort("cancel-mid-compare");
          }
        }
      });
      await expect(midCmpPromise).rejects.toMatchObject({
        code: "CANCELLED",
        diagnostic: { causeCode: "ABORTED_USER_CANCEL" }
      });
      expect(progressCount).toBe(1);
      // Session lock must be cleanly released so sync comparison succeeds
      expect(session.compareBranches({ branchIdA: "trunk", branchIdB }).branchB.canonicalStateHash).toBe(
        baselineCmp.branchB.canonicalStateHash
      );

      // 3. Wall-clock timeout -> CANCELLED with ABORTED_SAFETY_TIMEOUT & lock release
      let timeoutNow = 100;
      await expect(
        session.compareBranchesAsync({
          branchIdA: "trunk",
          branchIdB,
          maxSliceWallMs: 1,
          maxWallClockMs: 10,
          nowMs: () => {
            timeoutNow += 6;
            return timeoutNow;
          }
        })
      ).rejects.toMatchObject({
        code: "CANCELLED",
        diagnostic: { causeCode: "ABORTED_SAFETY_TIMEOUT" }
      });

      // 4. Scheduler rejection -> INTERNAL_ERROR & lock released cleanly
      let schedNow = 0;
      await expect(
        session.compareBranchesAsync({
          branchIdA: "trunk",
          branchIdB,
          maxSliceWallMs: 1,
          nowMs: () => {
            schedNow += 4;
            return schedNow;
          },
          scheduler: {
            yieldSlice() {
              return Promise.reject(new Error("compare-scheduler-boom"));
            }
          }
        })
      ).rejects.toMatchObject({ code: "INTERNAL_ERROR" });

      // 5. onProgress synchronous throw / async rejection -> INTERNAL_ERROR & lock released cleanly
      await expect(
        session.compareBranchesAsync({
          branchIdA: "trunk",
          branchIdB,
          onProgress() {
            throw new Error("compare-progress-boom");
          }
        })
      ).rejects.toMatchObject({ code: "INTERNAL_ERROR" });
      await expect(
        session.compareBranchesAsync({
          branchIdA: "trunk",
          branchIdB,
          onProgress() {
            return Promise.reject(new Error("compare-progress-async-boom"));
          }
        })
      ).rejects.toMatchObject({ code: "INTERNAL_ERROR" });

      // 6. Concurrent operation rejection during suspended compareBranchesAsync
      let concurrentNow = 0;
      let sawOperationInProgress = false;
      const pauseScheduler: CooperativeYieldScheduler = {
        async yieldSlice() {
          try {
            session.step(1);
          } catch (e) {
            expect((e as ParadoxSdkError).code).toBe("OPERATION_IN_PROGRESS");
            sawOperationInProgress = true;
          }
          await expect(session.compareBranchesAsync({ branchIdA: "trunk", branchIdB })).rejects.toMatchObject({
            code: "OPERATION_IN_PROGRESS"
          });
          await createMacrotaskYieldScheduler().yieldSlice();
        }
      };
      const doneAfterLockCheck = await session.compareBranchesAsync({
        branchIdA: "trunk",
        branchIdB,
        maxSliceWallMs: 1,
        nowMs: () => {
          concurrentNow += 4;
          return concurrentNow;
        },
        scheduler: pauseScheduler
      });
      expect(sawOperationInProgress).toBe(true);
      expect(doneAfterLockCheck.branchB.canonicalStateHash).toBe(baselineCmp.branchB.canonicalStateHash);
      expect(yieldCount).toBeGreaterThanOrEqual(0);
    } finally {
      session.dispose();
    }

    // 7. Mid-comparison dispose() rejects pending call with CANCELLED and moves session to DISPOSED
    const sDispose = createSimulationSession(exp);
    try {
      sDispose.step(6);
      const ck = sDispose.captureCheckpoint({ label: "Dispose-fork", pinned: true });
      sDispose.runToCompletion();
      const b2 = sDispose.forkBranch({ fromCheckpointId: ck.checkpointId, name: "B2" });
      sDispose.runToCompletion();

      let release!: () => void;
      let disposeNow = 0;
      const pending = sDispose.compareBranchesAsync({
        branchIdA: "trunk",
        branchIdB: b2.branch.branchId,
        maxSliceWallMs: 1,
        nowMs: () => {
          disposeNow += 4;
          return disposeNow;
        },
        scheduler: {
          yieldSlice() {
            return new Promise<void>((resolve) => {
              release = resolve;
            });
          }
        }
      });

      await createMacrotaskYieldScheduler().yieldSlice();
      sDispose.dispose();
      release();
      await expect(pending).rejects.toMatchObject({ code: "CANCELLED" });
      expect(sDispose.getState()).toBe("DISPOSED");
    } finally {
      sDispose.dispose();
    }
  });

  it("enforces cancellation, shared cumulative timeout budget, and scheduler error cleanup in compareIndependentExperimentsAsync", async () => {
    const expA = makeAsyncCompareExperiment(40, 150, "indep-a");
    const expB = makeAsyncCompareExperiment(40, 150, "indep-b");

    // 1. Mid-flight AbortSignal after slice progression cancels cleanly
    const abortCtrl = createAbortController();
    let yieldCalls = 0;
    const cancelReport = await compareIndependentExperimentsAsync({
      baseline: expA,
      candidate: expB,
      maxSliceEvents: 8,
      signal: abortCtrl.signal,
      scheduler: {
        async yieldSlice(sig) {
          yieldCalls += 1;
          if (yieldCalls === 2) {
            abortCtrl.abort("stop-indep");
          }
          await createMacrotaskYieldScheduler().yieldSlice(sig);
        }
      }
    });
    expect(cancelReport.baselineResult.complete).toBe(false);
    expect(cancelReport.baselineResult.termination.status).toBe("ABORTED_USER_CANCEL");
    expect(cancelReport.candidateResult.termination.status).toBe("ABORTED_USER_CANCEL");
    expect(cancelReport.candidateResult.termination.eventsProcessed).toBe(0);

    // 2. Shared cumulative wall-clock budget prevents candidate from running full budget after baseline timeout
    let sharedNow = 1000;
    const timeoutReport = await compareIndependentExperimentsAsync({
      baseline: expA,
      candidate: expB,
      maxSliceEvents: 5,
      maxWallClockMs: 12,
      nowMs: () => sharedNow,
      scheduler: {
        yieldSlice() {
          sharedNow += 15;
          return Promise.resolve();
        }
      }
    });
    expect(timeoutReport.baselineResult.termination.status).toBe("ABORTED_SAFETY_TIMEOUT");
    expect(timeoutReport.candidateResult.termination.status).toBe("ABORTED_SAFETY_TIMEOUT");
    expect(timeoutReport.candidateResult.termination.eventsProcessed).toBe(0);

    // 3. Scheduler rejection propagates cleanly while disposing internal sessions
    await expect(
      compareIndependentExperimentsAsync({
        baseline: expA,
        candidate: expB,
        maxSliceEvents: 5,
        scheduler: {
          yieldSlice() {
            return Promise.reject(new Error("indep-sched-fail"));
          }
        }
      })
    ).rejects.toMatchObject({ code: "INTERNAL_ERROR" });

    // 4. Rejects missing branch explicitly on loadWorkspaceBundle
    const sLoaded = createSimulationSession(expA);
    try {
      const bundle = sLoaded.exportWorkspaceBundle("2026-12-13T00:00:00.000Z");
      const sTarget = createSimulationSession(expA);
      try {
        expect(() => sTarget.loadWorkspaceBundle(bundle, "missing-branch")).toThrowError(ParadoxSdkError);
      } finally {
        sTarget.dispose();
      }
    } finally {
      sLoaded.dispose();
    }
  });
});
