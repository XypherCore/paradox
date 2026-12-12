import { describe, expect, it } from "vitest";
import { REFERENCE_LABS } from "@paradox/labs";
import { hydrateExperiment } from "@paradox/schema";
import { computeTraceDigest } from "@paradox/trace";
import LabRunnerWorker from "../src/worker/lab-runner.worker.js?worker";

interface WorkerParityResponse {
  readonly labId: string;
  readonly status: string;
  readonly virtualTimeUs: number;
  readonly eventsProcessed: number;
  readonly canonicalStateHash: string;
  readonly traceDigest: string;
  readonly generatedRequests: number;
  readonly completedRequests: number;
  readonly failedRequests: number;
}

describe("Node vs @vitest/web-worker canonical determinism parity", () => {
  it.each(REFERENCE_LABS.map((lab) => [lab.id, lab] as const))(
    "produces identical canonical state hashes and trace SHA-256 digests for %s",
    async (_labId, lab) => {
      const nodeSim = hydrateExperiment(lab.definition);
      const nodeOut = nodeSim.engine.runToCompletion();
      const nodeTraceDigest = computeTraceDigest(nodeSim.trace);
      const nodeSummary = nodeSim.metrics.getSummary(nodeOut.virtualTimeUs);

      const worker = new LabRunnerWorker();
      try {
        const workerRes = await new Promise<WorkerParityResponse>((resolve, reject) => {
          worker.onmessage = (event: MessageEvent<WorkerParityResponse>) => {
            resolve(event.data);
          };
          worker.onerror = (err) => {
            reject(new Error(err.message));
          };
          worker.postMessage({ labId: lab.id, definition: lab.definition });
        });

        expect(workerRes.labId).toBe(lab.id);
        expect(workerRes.status).toBe(nodeOut.status);
        expect(workerRes.virtualTimeUs).toBe(nodeOut.virtualTimeUs);
        expect(workerRes.eventsProcessed).toBe(nodeOut.eventsProcessed);
        expect(workerRes.canonicalStateHash).toBe(nodeOut.canonicalStateHash);
        expect(workerRes.traceDigest).toBe(nodeTraceDigest);
        expect(workerRes.generatedRequests).toBe(nodeSummary.generatedRequests);
        expect(workerRes.completedRequests).toBe(nodeSummary.completedRequests);
        expect(workerRes.failedRequests).toBe(nodeSummary.failedRequests);
      } finally {
        worker.terminate();
      }
    },
    10_000
  );
});
