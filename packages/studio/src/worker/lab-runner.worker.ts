import { hydrateExperiment, type ExperimentDefinitionV1 } from "@paradox/schema";
import { computeTraceDigest } from "@paradox/trace";

interface ParityRequest {
  readonly labId: string;
  readonly definition: ExperimentDefinitionV1;
}

self.addEventListener("message", (event: MessageEvent<ParityRequest>) => {
  const { labId, definition } = event.data;
  const sim = hydrateExperiment(definition);
  const outcome = sim.engine.runToCompletion();
  const traceDigest = computeTraceDigest(sim.trace);
  const summary = sim.metrics.getSummary(outcome.virtualTimeUs);

  self.postMessage({
    labId,
    status: outcome.status,
    virtualTimeUs: outcome.virtualTimeUs,
    eventsProcessed: outcome.eventsProcessed,
    canonicalStateHash: outcome.canonicalStateHash,
    traceDigest,
    generatedRequests: summary.generatedRequests,
    completedRequests: summary.completedRequests,
    failedRequests: summary.failedRequests
  });
});
