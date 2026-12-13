import { describe, expect, it } from "vitest";
import { REFERENCE_LABS } from "@paradox/labs";
import { hydrateExperiment } from "@paradox/schema";
import { computeTraceDigest } from "@paradox/trace";
import { getLab, runLab, runLabAsync } from "../src/labs.js";

describe("@paradox/sdk 29-lab canonical determinism & sync/async parity", () => {
  it.each(REFERENCE_LABS.map((lab) => [lab.id, lab] as const))(
    "matches direct Node engine canonical hash and trace SHA-256 for %s",
    async (_labId, lab) => {
      const nodeSim = hydrateExperiment(lab.definition);
      const nodeOut = nodeSim.engine.runToCompletion();
      const nodeTraceDigest = computeTraceDigest(nodeSim.trace);
      const nodeSummary = nodeSim.metrics.getSummary(nodeOut.virtualTimeUs);

      const sdkSync = runLab(lab.id);
      const sdkAsync = await runLabAsync(lab.id, { maxSliceEvents: 400, maxSliceWallMs: 8 });
      const fetched = getLab(lab.slug);

      expect(fetched?.descriptor.id).toBe(lab.id);

      for (const res of [sdkSync, sdkAsync]) {
        expect(res.termination.status).toBe(nodeOut.status);
        expect(res.termination.virtualTimeUs).toBe(nodeOut.virtualTimeUs);
        expect(res.termination.eventsProcessed).toBe(nodeOut.eventsProcessed);
        expect(res.canonicalStateHash).toBe(nodeOut.canonicalStateHash);
        expect(res.traceDigest.digest).toBe(nodeTraceDigest);
        expect(res.metrics.generatedRequests).toBe(nodeSummary.generatedRequests);
        expect(res.metrics.completedRequests).toBe(nodeSummary.completedRequests);
        expect(res.metrics.failedRequests).toBe(nodeSummary.failedRequests);
      }
    },
    15_000
  );
});
