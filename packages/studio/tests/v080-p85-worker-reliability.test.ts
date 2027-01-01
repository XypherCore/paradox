import { performance } from "node:perf_hooks";
import { describe, expect, it } from "vitest";
import { HARD_RESOURCE_CEILINGS } from "@paradox/core";
import { hydrateExperiment, validateExperiment, type ExperimentDefinitionV1 } from "@paradox/schema";
import { SimulationWorkerClient } from "../src/worker/worker-client.js";
import type { WorkerErrorInfo } from "../src/types/worker-protocol.js";

interface FakeWorkerInstance {
  onmessage: ((event: MessageEvent<unknown>) => void) | null;
  onmessageerror: ((event: MessageEvent<unknown>) => void) | null;
  onerror: ((event: ErrorEvent) => void) | null;
  terminated: boolean;
  postMessage: (msg: unknown) => void;
  terminate: () => void;
}

function makeFakeWorkerFactory(options?: { readonly throwOnPost?: boolean }) {
  const instances: FakeWorkerInstance[] = [];
  const factory = () => {
    const w: FakeWorkerInstance = {
      onmessage: null,
      onmessageerror: null,
      onerror: null,
      terminated: false,
      postMessage() {
        if (options?.throwOnPost) {
          throw new Error("Simulated DataCloneError");
        }
      },
      terminate() {
        w.terminated = true;
      }
    };
    instances.push(w);
    return w as unknown as Worker;
  };
  return { factory, instances };
}

describe("v0.8.0 P8.5 Studio worker lifecycle & max-topology check (H-04, R-05)", () => {
  it("ignores stale callbacks after restart, detaches listeners, and rejects sync postMessage failures cleanly", async () => {
    const errors: WorkerErrorInfo[] = [];
    const { factory, instances } = makeFakeWorkerFactory();
    const client = new SimulationWorkerClient({
      workerFactory: factory,
      commandTimeoutMs: 5_000,
      onError: (e) => errors.push(e)
    });

    const p1 = client.ping();
    const w1 = instances[0]!;
    const savedStaleOnMessage = w1.onmessage;
    client.abortAndRestart("Manual restart");
    await expect(p1).rejects.toThrow("Manual restart");
    expect(w1.terminated).toBe(true);
    expect(w1.onmessage).toBeNull();
    expect(w1.onmessageerror).toBeNull();
    expect(w1.onerror).toBeNull();

    // Invoking saved stale listener must have zero effect
    savedStaleOnMessage?.({ data: { type: "ERROR", error: { code: "STALE", message: "stale" } } } as MessageEvent);
    expect(errors).toHaveLength(0);

    // Malformed non-object outbound message reports INVALID_WORKER_MESSAGE without crashing
    const p2 = client.ping();
    const w2 = instances[1]!;
    w2.onmessage?.({ data: null } as MessageEvent);
    expect(errors.at(-1)?.code).toBe("INVALID_WORKER_MESSAGE");
    // messageerror terminates worker & rejects pending request exactly once
    w2.onmessageerror?.({} as MessageEvent);
    await expect(p2).rejects.toThrow(/deserialization failed/i);
    expect(w2.terminated).toBe(true);
    expect(errors.at(-1)?.code).toBe("WORKER_MESSAGE_ERROR");

    client.dispose();
  });

  it("caps consecutive crash restarts to prevent restart loops and wraps synchronous postMessage throws", async () => {
    const { factory, instances } = makeFakeWorkerFactory();
    const errors: WorkerErrorInfo[] = [];
    const client = new SimulationWorkerClient({
      workerFactory: factory,
      commandTimeoutMs: 5_000,
      onError: (e) => errors.push(e)
    });

    for (let i = 0; i < 3; i += 1) {
      const p = client.ping();
      const w = instances[i]!;
      w.onerror?.({ message: `boom-${String(i)}` } as ErrorEvent);
      await expect(p).rejects.toThrow(/boom-/i);
    }
    await expect(client.ping()).rejects.toThrow(/WORKER_RESTART_LIMIT_REACHED/);
    client.dispose();

    const throwing = makeFakeWorkerFactory({ throwOnPost: true });
    const c2 = new SimulationWorkerClient({
      workerFactory: throwing.factory,
      commandTimeoutMs: 5_000
    });
    await expect(c2.ping()).rejects.toThrow(/WORKER_POST_FAILED/);
    c2.dispose();
  });

  it("R-05: validates, initializes, and steps a HARD_RESOURCE_CEILINGS topology (64 nodes, 128 links)", () => {
    const nodes: ExperimentDefinitionV1["nodes"] = [];
    const links: ExperimentDefinitionV1["links"] = [];

    // 16 clients + 16 load_balancers + 16 app_servers + 16 databases = 64 nodes
    for (let i = 0; i < 16; i += 1) {
      nodes.push({
        id: `c-${String(i)}`,
        kind: "client",
        label: `Client ${String(i)}`,
        position: { x: 0, y: i * 80 },
        config: {
          targetId: `lb-${String(i)}`,
          arrivalPattern: "constant",
          rateRps: 5,
          requestTimeoutMs: 500,
          readRatio: 0.8
        }
      });
      nodes.push({
        id: `lb-${String(i)}`,
        kind: "load_balancer",
        label: `LB ${String(i)}`,
        position: { x: 200, y: i * 80 },
        config: {
          targets: [`app-${String(i)}`],
          routingPolicy: "round_robin",
          healthCheck: { enabled: false, intervalMs: 1000, timeoutMs: 250, unhealthyThreshold: 2, healthyThreshold: 2 },
          noHealthyBackendPolicy: "FAIL_FAST_503"
        }
      });
      nodes.push({
        id: `app-${String(i)}`,
        kind: "app_server",
        label: `App ${String(i)}`,
        position: { x: 400, y: i * 80 },
        config: {
          serviceTimeMs: 4,
          maxConcurrency: 4,
          maxQueueDepth: 8,
          downstreamTargetId: `db-${String(i)}`,
          downstreamTimeoutMs: 300
        }
      });
      nodes.push({
        id: `db-${String(i)}`,
        kind: "database",
        label: `DB ${String(i)}`,
        position: { x: 600, y: i * 80 },
        config: {
          readLatencyMs: 5,
          writeLatencyMs: 10,
          maxConnections: 4,
          maxQueueDepth: 8
        }
      });
    }
    expect(nodes).toHaveLength(HARD_RESOURCE_CEILINGS.maxNodes);

    // 48 chain links + 80 extra cross-links = 128 links
    for (let i = 0; i < 16; i += 1) {
      links.push(
        {
          id: `l-c-lb-${String(i)}`,
          sourceId: `c-${String(i)}`,
          targetId: `lb-${String(i)}`,
          forward: { baseLatencyMs: 1, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
          reverse: { baseLatencyMs: 1, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
        },
        {
          id: `l-lb-app-${String(i)}`,
          sourceId: `lb-${String(i)}`,
          targetId: `app-${String(i)}`,
          forward: { baseLatencyMs: 1, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
          reverse: { baseLatencyMs: 1, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
        },
        {
          id: `l-app-db-${String(i)}`,
          sourceId: `app-${String(i)}`,
          targetId: `db-${String(i)}`,
          forward: { baseLatencyMs: 1, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
          reverse: { baseLatencyMs: 1, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
        }
      );
    }
    for (let i = 0; i < 80; i += 1) {
      const a = i % 16;
      const b = (a + 1 + Math.floor(i / 16)) % 16;
      links.push({
        id: `l-x-${String(i)}`,
        sourceId: `lb-${String(a)}`,
        targetId: `app-${String(b)}`,
        forward: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
        reverse: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
      });
    }
    expect(links).toHaveLength(HARD_RESOURCE_CEILINGS.maxLinks);

    const def: ExperimentDefinitionV1 = {
      schemaVersion: "1.0.0",
      engineCompatibility: ">=0.1.0 <0.9.0",
      metadata: { id: "r05-max-topology", name: "Max 64-Node 128-Link Check" },
      seed: "r05-seed",
      limits: { maxNodes: 64, maxLinks: 128 },
      termination: { maxVirtualTimeMs: 500, stopWhenIdle: true },
      nodes,
      links,
      faults: [],
      recordedCommands: []
    };

    const t0 = performance.now();
    const validation = validateExperiment(def);
    expect(validation.issues.filter((i) => i.severity === "error")).toEqual([]);
    expect(validation.valid).toBe(true);
    const hydrated = hydrateExperiment(validation.experiment!);
    hydrated.engine.initialize();
    for (let i = 0; i < 50; i += 1) {
      hydrated.engine.step();
    }
    const elapsedMs = performance.now() - t0;
    expect(hydrated.engine.getEventsProcessed()).toBe(50);
    expect(Number.isFinite(elapsedMs)).toBe(true);
  });
});
