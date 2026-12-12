import { describe, expect, it } from "vitest";
import { msToUs } from "@paradox/core";
import {
  hydrateExperiment,
  validateExperiment,
  type ExperimentDefinitionV1
} from "@paradox/schema";
import { computeTraceDigest } from "@paradox/trace";
import {
  LAB_DB_SATURATION_CASCADE,
  LAB_DIRECTIONAL_PARTITION,
  LAB_HEALTHY_THREE_TIER,
  LAB_NODE_CRASH_FAILOVER,
  REFERENCE_LABS,
  getReferenceLabById
} from "../src/index.js";

describe("@paradox/labs curated reference scenarios", () => {
  it("validates every reference lab with zero errors or warnings", () => {
    for (const lab of REFERENCE_LABS) {
      expect(getReferenceLabById(lab.id)?.id).toBe(lab.id);
      expect(getReferenceLabById(lab.slug)?.id).toBe(lab.id);
      const res = validateExperiment(lab.definition);
      expect(res.valid).toBe(true);
      expect(res.issues).toEqual([]);
    }
  });

  it("01-healthy-three-tier completes with zero drops and balanced round-robin load", () => {
    const simA = hydrateExperiment(LAB_HEALTHY_THREE_TIER.definition);
    const outA = simA.engine.runToCompletion();
    expect(outA.status).toBe("COMPLETED_BY_CONDITION");

    const summary = simA.metrics.getSummary(outA.virtualTimeUs);
    expect(summary.generatedRequests).toBeGreaterThan(300);
    expect(summary.completedRequests).toBe(summary.generatedRequests);
    expect(summary.failedRequests).toBe(0);
    expect(summary.pendingRequests).toBe(0);

    const routed = simA.trace.query({ types: ["LB_ROUTED_REQUEST"] });
    const app1Hits = routed.filter((e) => e.targetId === "app-1").length;
    const app2Hits = routed.filter((e) => e.targetId === "app-2").length;
    expect(Math.abs(app1Hits - app2Hits)).toBeLessThanOrEqual(1);

    // Determinism repeat check
    const simB = hydrateExperiment(LAB_HEALTHY_THREE_TIER.definition);
    const outB = simB.engine.runToCompletion();
    expect(outB.canonicalStateHash).toBe(outA.canonicalStateHash);
    expect(computeTraceDigest(simB.trace)).toBe(computeTraceDigest(simA.trace));
  });

  it("02-db-saturation-cascade exhibits worker-pool exhaustion and 503 backpressure", () => {
    const sim = hydrateExperiment(LAB_DB_SATURATION_CASCADE.definition);
    const out = sim.engine.runToCompletion();
    expect(out.status).toBe("COMPLETED_BY_CONDITION");

    const summary = sim.metrics.getSummary(out.virtualTimeUs);
    expect(summary.generatedRequests).toBeGreaterThan(400);
    expect(summary.failedRequests).toBeGreaterThan(0);
    expect(summary.completedRequests).toBeGreaterThan(0);
    expect(summary.completedRequests + summary.failedRequests + summary.pendingRequests).toBe(
      summary.generatedRequests
    );
    expect(summary.components["app-1"]?.maxQueueDepth).toBeGreaterThan(0);
    expect(summary.components["db-1"]?.maxQueueDepth).toBeGreaterThan(0);
  });

  it("03-node-crash-failover detects crash via probes, drains to app-2, and recovers", () => {
    const sim = hydrateExperiment(LAB_NODE_CRASH_FAILOVER.definition);
    const out = sim.engine.runToCompletion();
    expect(out.status).toBe("COMPLETED_BY_CONDITION");

    const unhealthy = sim.trace.query({ types: ["BACKEND_MARKED_UNHEALTHY"] });
    const healthy = sim.trace.query({ types: ["BACKEND_MARKED_HEALTHY"] });
    expect(unhealthy.map((e) => e.targetId)).toEqual(["app-1"]);
    expect(healthy.map((e) => e.targetId)).toEqual(["app-1"]);

    const routedWhileDown = sim.trace
      .query({
        types: ["LB_ROUTED_REQUEST"],
        minTimeUs: unhealthy[0]!.virtualTimeUs,
        maxTimeUs: healthy[0]!.virtualTimeUs
      })
      .map((e) => e.targetId);
    expect(routedWhileDown.length).toBeGreaterThan(50);
    expect(routedWhileDown.every((t) => t === "app-2")).toBe(true);
  });

  it("04-network-partition-directional drops REVERSE responses silently and recovers on reconnect", () => {
    const sim = hydrateExperiment(LAB_DIRECTIONAL_PARTITION.definition);
    const out = sim.engine.runToCompletion();
    expect(out.status).toBe("COMPLETED_BY_CONDITION");

    const reverseDrops = sim.trace
      .query({ types: ["MESSAGE_DROPPED_LINK_DOWN"] })
      .filter((e) => e.details?.direction === "REVERSE");
    expect(reverseDrops.length).toBeGreaterThan(30);

    const summary = sim.metrics.getSummary(out.virtualTimeUs);
    expect(summary.failedByReason.FAILED_TIMEOUT).toBeGreaterThan(30);

    // Completions resume after reconnect at 5000ms
    const postHealCompleted = sim.trace.query({
      types: ["REQUEST_COMPLETED"],
      minTimeUs: msToUs(5200)
    });
    expect(postHealCompleted.length).toBeGreaterThan(30);
  });

  it("executes a 100k+ simulation-event benchmark deterministically within local budget", () => {
    const highScaleDef: ExperimentDefinitionV1 = {
      ...LAB_HEALTHY_THREE_TIER.definition,
      metadata: {
        id: "bench-100k",
        name: "100k Event Scale Benchmark"
      },
      limits: {
        maxVirtualTimeMs: 60_000,
        maxSimulationEvents: 250_000,
        maxPendingEvents: 50_000,
        maxTraceEvents: 100_000,
        maxTrackedRequestLatencies: 50_000
      },
      termination: {
        maxVirtualTimeMs: 35_000,
        stopWhenIdle: true
      },
      nodes: LAB_HEALTHY_THREE_TIER.definition.nodes.map((node) => {
        if (node.kind === "client") {
          return {
            ...node,
            config: {
              ...node.config,
              arrivalPattern: "constant",
              rateRps: 400,
              maxRequests: 14_000
            }
          };
        }
        if (node.kind === "app_server") {
          return { ...node, config: { ...node.config, maxConcurrency: 16 } };
        }
        if (node.kind === "database") {
          return { ...node, config: { ...node.config, maxConnections: 16 } };
        }
        return node;
      })
    };

    const startWallMs = Date.now();
    const sim = hydrateExperiment(highScaleDef);
    const out = sim.engine.runToCompletion();
    const elapsedWallMs = Date.now() - startWallMs;

    expect(out.status).toBe("COMPLETED_BY_CONDITION");
    expect(out.eventsProcessed).toBeGreaterThanOrEqual(100_000);
    expect(sim.trace.isTruncated).toBe(true); // 100k trace ring buffer cleanly caps memory
    expect(elapsedWallMs).toBeLessThan(10_000);
  }, 15_000);
});
