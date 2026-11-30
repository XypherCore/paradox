import { describe, expect, it } from "vitest";
import { computeTraceDigest } from "@paradox/trace";
import { faultInputToExternalCommand } from "@paradox/faults";
import { EXPERIMENT_SCHEMA_VERSION, hydrateExperiment, type ExperimentDefinitionV1 } from "../src/index.js";

function sampleDefinition(): ExperimentDefinitionV1 {
  return {
    schemaVersion: EXPERIMENT_SCHEMA_VERSION,
    engineCompatibility: ">=0.1.0 <0.2.0",
    metadata: { id: "exp-hydrate", name: "Hydration Test" },
    seed: "hydrate-seed",
    termination: { maxVirtualTimeMs: 1000, stopWhenIdle: true },
    nodes: [
      {
        id: "c1",
        kind: "client",
        label: "Client",
        position: { x: 0, y: 0 },
        config: {
          targetId: "lb1",
          arrivalPattern: "poisson",
          rateRps: 25,
          maxRequests: 10,
          requestTimeoutMs: 250,
          readRatio: 0.7
        }
      },
      {
        id: "lb1",
        kind: "load_balancer",
        label: "LB",
        position: { x: 200, y: 0 },
        config: {
          targets: ["app1"],
          routingPolicy: "round_robin",
          healthCheck: {
            enabled: true,
            intervalMs: 100,
            timeoutMs: 30,
            unhealthyThreshold: 2,
            healthyThreshold: 2
          },
          noHealthyBackendPolicy: "FAIL_FAST_503"
        }
      },
      {
        id: "app1",
        kind: "app_server",
        label: "App",
        position: { x: 400, y: 0 },
        config: {
          serviceTimeMs: 10,
          serviceJitterMs: 5,
          maxConcurrency: 4,
          maxQueueDepth: 8,
          downstreamTargetId: "db1"
        }
      },
      {
        id: "db1",
        kind: "database",
        label: "DB",
        position: { x: 600, y: 0 },
        config: {
          readLatencyMs: 8,
          writeLatencyMs: 16,
          latencyJitterMs: 3,
          maxConnections: 4,
          maxQueueDepth: 8
        }
      }
    ],
    links: [
      {
        id: "l-c-lb",
        sourceId: "c1",
        targetId: "lb1",
        forward: { baseLatencyMs: 2, jitterMs: 1, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
        reverse: { baseLatencyMs: 2, jitterMs: 1, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
      },
      {
        id: "l-lb-app",
        sourceId: "lb1",
        targetId: "app1",
        forward: { baseLatencyMs: 2, jitterMs: 1, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
        reverse: { baseLatencyMs: 2, jitterMs: 1, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
      },
      {
        id: "l-app-db",
        sourceId: "app1",
        targetId: "db1",
        forward: { baseLatencyMs: 3, jitterMs: 1, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
        reverse: { baseLatencyMs: 3, jitterMs: 1, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
      }
    ],
    faults: [],
    recordedCommands: []
  };
}

describe("hydrateExperiment determinism & live command replay", () => {
  it("hydrates, snapshots mid-run, and replays live fault commands identically", () => {
    const def = sampleDefinition();
    const simLive = hydrateExperiment(def);
    simLive.engine.initialize();
    for (let i = 0; i < 15; i++) {
      simLive.engine.step();
    }

    // Snapshot mid-flight while messages are moving over links
    const snap = simLive.engine.snapshot();
    expect(simLive.getLinkTelemetry().some((l) => l.inFlightMessages.length > 0)).toBe(true);

    const simFromSnap = hydrateExperiment(def);
    simFromSnap.engine.restore(snap);

    // Inject live fault in simLive and continue
    simLive.engine.enqueueLiveCommand(
      faultInputToExternalCommand({
        type: "LINK_LATENCY_SPIKE",
        targetId: "l-app-db",
        direction: "FORWARD",
        addedLatencyMs: 40,
        durationMs: 300
      })
    );
    const outLive = simLive.engine.runToCompletion();

    // Replay exported experiment with recordedCommands from t=0
    const replayDef: ExperimentDefinitionV1 = {
      ...def,
      recordedCommands: [...simLive.engine.getRecordedCommands()] as ExperimentDefinitionV1["recordedCommands"]
    };
    const simReplay = hydrateExperiment(replayDef);
    const outReplay = simReplay.engine.runToCompletion();

    expect(outReplay.canonicalStateHash).toBe(outLive.canonicalStateHash);
    expect(computeTraceDigest(simReplay.trace)).toBe(computeTraceDigest(simLive.trace));
    expect(simReplay.metrics.getSummary(outReplay.virtualTimeUs)).toEqual(
      simLive.metrics.getSummary(outLive.virtualTimeUs)
    );

    // Also confirm snapshot without live fault finishes cleanly
    const outFromSnap = simFromSnap.engine.runToCompletion();
    expect(outFromSnap.status).toBe("COMPLETED_BY_CONDITION");
  });
});
