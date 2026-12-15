import { describe, expect, it } from "vitest";
import { REFERENCE_LABS } from "@paradox/labs";
import { hydrateExperiment } from "@paradox/schema";
import { computeTraceDigest } from "@paradox/trace";
import {
  createSimulationSession,
  reproduceFromArtifact,
  reproduceFromArtifactAsync,
  runExperiment
} from "../src/index.js";
import { getLab, runLab, runLabAsync } from "../src/labs.js";
import type { SdkLiveFaultInput } from "../src/types.js";

describe("@paradox/sdk 29-lab canonical determinism & sync/async parity", () => {
  it.each(REFERENCE_LABS.map((lab) => [lab.id, lab] as const))(
    "matches direct Node engine canonical hash, trace SHA-256, metrics, and consensus invariants across slice budgets for %s",
    async (_labId, lab) => {
      const nodeSim = hydrateExperiment(lab.definition);
      const nodeOut = nodeSim.engine.runToCompletion();
      const nodeTraceDigest = computeTraceDigest(nodeSim.trace);
      const nodeSummary = nodeSim.metrics.getSummary(nodeOut.virtualTimeUs);

      const sdkSync = runLab(lab.id);
      const sdkSyncRepeat = runLab(lab.id);
      const sdkAsyncSmall = await runLabAsync(lab.id, { maxSliceEvents: 7, maxSliceWallMs: 1 });
      const sdkAsyncDefault = await runLabAsync(lab.id, { maxSliceEvents: 2_000, maxSliceWallMs: 8 });
      const fetched = getLab(lab.slug);

      expect(fetched?.descriptor.id).toBe(lab.id);

      for (const res of [sdkSync, sdkSyncRepeat, sdkAsyncSmall, sdkAsyncDefault]) {
        expect(res.termination.status).toBe(nodeOut.status);
        expect(res.termination.virtualTimeUs).toBe(nodeOut.virtualTimeUs);
        expect(res.termination.eventsProcessed).toBe(nodeOut.eventsProcessed);
        expect(res.canonicalStateHash).toBe(nodeOut.canonicalStateHash);
        expect(res.traceDigest.digest).toBe(nodeTraceDigest);
        expect(res.metrics.generatedRequests).toBe(nodeSummary.generatedRequests);
        expect(res.metrics.completedRequests).toBe(nodeSummary.completedRequests);
        expect(res.metrics.failedRequests).toBe(nodeSummary.failedRequests);
        expect(res.metrics.consensus).toEqual(nodeSummary.consensus);
        if (nodeSim.consensusMonitor) {
          expect(res.consensusReports.length).toBeGreaterThanOrEqual(1);
          for (const cluster of res.consensusReports) {
            const expectedLedger = nodeSim.consensusMonitor.getLedgerReport(cluster.clusterId, cluster.branchId);
            expect(cluster.invariantReport.violationCount).toBe(expectedLedger.violationCount);
            expect(cluster.invariantReport.committedCount).toBe(expectedLedger.committedCount);
            expect(cluster.invariantReport.appliedCount).toBe(expectedLedger.appliedCount);
            expect(cluster.invariantReport.incompleteEvidence).toBe(expectedLedger.incompleteEvidence);
          }
        }
      }
    },
    15_000
  );

  it("preserves checkpoint capture/restore parity and live-command reproducibility across all four schema eras", async () => {
    const cases: readonly { readonly labId: string; readonly liveFault: SdkLiveFaultInput }[] = [
      { labId: "lab-01-healthy-three-tier", liveFault: { type: "NODE_CRASH", targetId: "app-1" } },
      { labId: "lab-06-repl-async-stale-reads", liveFault: { type: "NODE_CRASH", targetId: "replica-1" } },
      {
        labId: "lab-12-resil-queue-backpressure",
        liveFault: { type: "DISK_FAILURE", targetId: "db-1", mode: "FAIL_WRITES" }
      },
      {
        labId: "20-cons-healthy-consensus",
        liveFault: { type: "CLOCK_SKEW", targetId: "raft-2", offsetMs: 120, driftPpm: 0 }
      }
    ];

    for (const c of cases) {
      const lab = getLab(c.labId)!;
      expect(lab).toBeDefined();

      // 1. Mid-run checkpoint restore + async completion === uninterrupted sync completion
      const baseline = runExperiment(lab.definition);
      const splitSession = createSimulationSession(lab.definition);
      try {
        splitSession.step(12);
        const ckpt = splitSession.captureCheckpoint({ label: "parity-ckpt" });
        splitSession.step(10);
        splitSession.restoreCheckpoint(ckpt.checkpointId);
        const restored = await splitSession.runToCompletionAsync({ maxSliceEvents: 11, maxSliceWallMs: 2 });

        expect(restored.termination.status).toBe(baseline.termination.status);
        expect(restored.termination.virtualTimeUs).toBe(baseline.termination.virtualTimeUs);
        expect(restored.termination.eventsProcessed).toBe(baseline.termination.eventsProcessed);
        expect(restored.canonicalStateHash).toBe(baseline.canonicalStateHash);
        expect(restored.traceDigest.digest).toBe(baseline.traceDigest.digest);
      } finally {
        splitSession.dispose();
      }

      // 2. Live command recording + artifact replay parity (sync & async)
      const liveSession = createSimulationSession(lab.definition);
      let liveResult;
      let artifact;
      try {
        liveSession.step(10);
        liveSession.injectFault(c.liveFault);
        liveResult = liveSession.runToCompletion();
        artifact = liveSession.exportReproducibilityArtifact();
      } finally {
        liveSession.dispose();
      }

      expect(artifact.experiment.recordedCommands.length).toBeGreaterThanOrEqual(1);
      const replayedSync = reproduceFromArtifact(artifact);
      const replayedAsync = await reproduceFromArtifactAsync(artifact, {
        maxSliceEvents: 13,
        maxSliceWallMs: 2
      });

      for (const replayed of [replayedSync, replayedAsync]) {
        expect(replayed.termination.status).toBe(liveResult.termination.status);
        expect(replayed.termination.virtualTimeUs).toBe(liveResult.termination.virtualTimeUs);
        expect(replayed.termination.eventsProcessed).toBe(liveResult.termination.eventsProcessed);
        expect(replayed.canonicalStateHash).toBe(liveResult.canonicalStateHash);
        expect(replayed.traceDigest.digest).toBe(liveResult.traceDigest.digest);
      }
    }
  }, 20_000);
});
