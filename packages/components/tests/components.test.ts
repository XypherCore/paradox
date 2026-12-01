import { describe, expect, it } from "vitest";
import { ParadoxError, SimulationEngine, msToUs, type SimTimeUs } from "@paradox/core";
import { FaultSchedulerComponent, type ScheduledFault } from "@paradox/faults";
import { TraceStore } from "@paradox/trace";
import {
  ApplicationServerComponent,
  BidirectionalNetworkLinkComponent,
  ClientWorkloadComponent,
  DatabaseComponent,
  LinkDirectory,
  LoadBalancerComponent,
  type SimulationMetricsSink
} from "../src/index.js";

class TestMetricsSink implements SimulationMetricsSink {
  public generated = 0;
  public completed = 0;
  public failed = 0;
  public readonly failedByReason: Record<string, number> = {};
  public readonly completedLatenciesMs: number[] = [];
  private readonly pendingStartUs = new Map<string, SimTimeUs>();

  public recordRequestGenerated(requestId: string, sentAtUs: SimTimeUs): void {
    this.pendingStartUs.set(requestId, sentAtUs);
    this.generated += 1;
  }

  public recordRequestCompleted(requestId: string, completedAtUs: SimTimeUs): boolean {
    const start = this.pendingStartUs.get(requestId);
    if (start === undefined) return false;
    this.pendingStartUs.delete(requestId);
    this.completed += 1;
    this.completedLatenciesMs.push((completedAtUs - start) / 1000);
    return true;
  }

  public recordRequestFailed(requestId: string, _failedAtUs: SimTimeUs, reason: string): boolean {
    if (!this.pendingStartUs.has(requestId)) return false;
    this.pendingStartUs.delete(requestId);
    this.failed += 1;
    this.failedByReason[reason] = (this.failedByReason[reason] ?? 0) + 1;
    return true;
  }

  public recordComponentState(): void {}

  public snapshot(): unknown {
    return { generated: this.generated, completed: this.completed, failed: this.failed };
  }

  public restore(state: unknown): void {
    const s = state as { generated: number; completed: number; failed: number };
    this.generated = s.generated;
    this.completed = s.completed;
    this.failed = s.failed;
  }
}

function createLink(
  id: string,
  sourceId: string,
  targetId: string,
  latencyMs = 5,
  jitterMs = 0
): BidirectionalNetworkLinkComponent {
  return new BidirectionalNetworkLinkComponent({
    id,
    sourceId,
    targetId,
    forward: {
      baseLatencyMs: latencyMs,
      jitterMs,
      packetLossRate: 0,
      connectivity: "CONNECTED",
      preserveFifoOrder: true
    },
    reverse: {
      baseLatencyMs: latencyMs,
      jitterMs,
      packetLossRate: 0,
      connectivity: "CONNECTED",
      preserveFifoOrder: true
    }
  });
}

describe("@paradox/components behavioral correctness", () => {
  it("executes end-to-end 3-tier traffic with exact round-trip latency and causal traces", () => {
    const trace = new TraceStore();
    const metrics = new TestMetricsSink();
    const links = new LinkDirectory();
    links.register("link-c-lb", "client-1", "lb-1");
    links.register("link-lb-a1", "lb-1", "app-1");
    links.register("link-lb-a2", "lb-1", "app-2");
    links.register("link-a1-db", "app-1", "db-1");
    links.register("link-a2-db", "app-2", "db-1");

    const engine = new SimulationEngine({
      engineVersion: "0.1.0",
      experimentSchemaVersion: "1.0.0",
      masterSeed: "e2e-3tier",
      termination: { maxVirtualTimeUs: msToUs(5000), stopWhenIdle: true },
      traceRecorder: trace
    });

    engine.registerComponent(createLink("link-c-lb", "client-1", "lb-1", 5));
    engine.registerComponent(createLink("link-lb-a1", "lb-1", "app-1", 2));
    engine.registerComponent(createLink("link-lb-a2", "lb-1", "app-2", 2));
    engine.registerComponent(createLink("link-a1-db", "app-1", "db-1", 3));
    engine.registerComponent(createLink("link-a2-db", "app-2", "db-1", 3));

    const client = new ClientWorkloadComponent({
      id: "client-1",
      targetId: "lb-1",
      arrivalPattern: "finite_batch",
      rateRps: 10,
      maxRequests: 4,
      requestTimeoutMs: 500,
      readRatio: 1.0, // all READ -> deterministic 10ms DB read
      links,
      metricsSink: metrics
    });
    const lb = new LoadBalancerComponent({
      id: "lb-1",
      targets: ["app-1", "app-2"],
      routingPolicy: "round_robin",
      healthCheck: {
        enabled: false,
        intervalMs: 1000,
        timeoutMs: 200,
        unhealthyThreshold: 2,
        healthyThreshold: 2
      },
      noHealthyBackendPolicy: "FAIL_FAST_503",
      links
    });
    const app1 = new ApplicationServerComponent({
      id: "app-1",
      serviceTimeMs: 10,
      maxConcurrency: 4,
      maxQueueDepth: 4,
      downstreamTargetId: "db-1",
      links,
      metricsSink: metrics
    });
    const app2 = new ApplicationServerComponent({
      id: "app-2",
      serviceTimeMs: 10,
      maxConcurrency: 4,
      maxQueueDepth: 4,
      downstreamTargetId: "db-1",
      links,
      metricsSink: metrics
    });
    const db = new DatabaseComponent({
      id: "db-1",
      readLatencyMs: 10,
      writeLatencyMs: 25,
      maxConnections: 4,
      maxQueueDepth: 4,
      links,
      metricsSink: metrics
    });

    engine.registerComponent(client);
    engine.registerComponent(lb);
    engine.registerComponent(app1);
    engine.registerComponent(app2);
    engine.registerComponent(db);

    const out = engine.runToCompletion();
    expect(out.status).toBe("COMPLETED_BY_CONDITION");

    expect(metrics.generated).toBe(4);
    expect(metrics.completed).toBe(4);
    expect(metrics.failed).toBe(0);
    // Exact RTT = 2*(5 + 2 + 3) + 10(app) + 10(db) = 40ms
    expect(Math.min(...metrics.completedLatenciesMs)).toBe(40);
    expect(Math.max(...metrics.completedLatenciesMs)).toBe(40);

    const routed = trace.query({ types: ["LB_ROUTED_REQUEST"] }).map((e) => e.targetId);
    expect(routed).toEqual(["app-1", "app-2", "app-1", "app-2"]);

    const completed = trace.query({ types: ["REQUEST_COMPLETED"] })[0]!;
    const ancestors = trace.getCausalAncestors(completed.traceId);
    expect(ancestors[0]?.type).toBe("REQUEST_GENERATED");
  });

  it("enforces bounded AppServer FIFO queue 503s and generation-guards post-crash DB responses", () => {
    const trace = new TraceStore();
    const metrics = new TestMetricsSink();
    const links = new LinkDirectory();
    links.register("l1", "client-1", "app-1");
    links.register("l2", "app-1", "db-1");

    const faults: ScheduledFault[] = [
      // App starts req-1 at 0ms, sends to DB at 10ms, DB takes 100ms (finishes at 112ms).
      // Crash app-1 at 30ms, recover at 50ms -> DB response arrives at 114ms with generation=1!
      { id: "crash-app", atTimeMs: 30, type: "NODE_CRASH", targetId: "app-1" },
      { id: "rec-app", atTimeMs: 50, type: "NODE_RECOVER", targetId: "app-1" }
    ];

    const engine = new SimulationEngine({
      engineVersion: "0.1.0",
      experimentSchemaVersion: "1.0.0",
      masterSeed: "gen-guard",
      termination: { maxVirtualTimeUs: msToUs(1000), stopWhenIdle: true },
      traceRecorder: trace,
      metricsHook: metrics
    });

    engine.registerComponent(createLink("l1", "client-1", "app-1", 1));
    engine.registerComponent(createLink("l2", "app-1", "db-1", 2));
    engine.registerComponent(
      new ClientWorkloadComponent({
        id: "client-1",
        targetId: "app-1",
        arrivalPattern: "finite_batch",
        rateRps: 1000, // every 1ms: t=0,1,2,3 -> maxConcurrency=1, maxQueue=1 -> req-3 & req-4 hit 503
        maxRequests: 4,
        requestTimeoutMs: 200,
        readRatio: 1,
        links,
        metricsSink: metrics
      })
    );
    const app = new ApplicationServerComponent({
      id: "app-1",
      serviceTimeMs: 10,
      maxConcurrency: 1,
      maxQueueDepth: 1,
      downstreamTargetId: "db-1",
      links,
      metricsSink: metrics
    });
    engine.registerComponent(app);
    engine.registerComponent(
      new DatabaseComponent({
        id: "db-1",
        readLatencyMs: 100,
        writeLatencyMs: 100,
        maxConnections: 4,
        maxQueueDepth: 4,
        links,
        metricsSink: metrics
      })
    );
    engine.registerComponent(new FaultSchedulerComponent(faults));

    const out = engine.runToCompletion();
    expect(out.status).toBe("COMPLETED_BY_CONDITION");
    expect(trace.query({ types: ["QUEUE_FULL_503"] }).length).toBeGreaterThanOrEqual(2);
    expect(trace.query({ types: ["ORPHANED_RESPONSE_IGNORED"] })).toHaveLength(1);
    expect(app.getTelemetry().activeSlots).toBe(0);
    expect(app.getTelemetry().extra?.generation).toBe(2);
  });

  it("performs active health-check failover on backend crash and re-enables upon recovery", () => {
    const trace = new TraceStore();
    const metrics = new TestMetricsSink();
    const links = new LinkDirectory();
    links.register("l-c-lb", "client-1", "lb-1");
    links.register("l-lb-a1", "lb-1", "app-1");
    links.register("l-lb-a2", "lb-1", "app-2");

    const faults: ScheduledFault[] = [
      { id: "f1", atTimeMs: 150, type: "NODE_CRASH", targetId: "app-1" },
      { id: "f2", atTimeMs: 650, type: "NODE_RECOVER", targetId: "app-1" }
    ];

    const engine = new SimulationEngine({
      engineVersion: "0.1.0",
      experimentSchemaVersion: "1.0.0",
      masterSeed: "failover",
      termination: { maxVirtualTimeUs: msToUs(1200) },
      traceRecorder: trace,
      metricsHook: metrics
    });

    engine.registerComponent(createLink("l-c-lb", "client-1", "lb-1", 2));
    engine.registerComponent(createLink("l-lb-a1", "lb-1", "app-1", 2));
    engine.registerComponent(createLink("l-lb-a2", "lb-1", "app-2", 2));
    engine.registerComponent(
      new ClientWorkloadComponent({
        id: "client-1",
        targetId: "lb-1",
        arrivalPattern: "constant",
        rateRps: 20,
        requestTimeoutMs: 100,
        readRatio: 1,
        links,
        metricsSink: metrics
      })
    );
    const lb = new LoadBalancerComponent({
      id: "lb-1",
      targets: ["app-1", "app-2"],
      routingPolicy: "round_robin",
      healthCheck: {
        enabled: true,
        intervalMs: 50,
        timeoutMs: 20,
        unhealthyThreshold: 2,
        healthyThreshold: 2
      },
      noHealthyBackendPolicy: "FAIL_FAST_503",
      links
    });
    engine.registerComponent(lb);
    engine.registerComponent(
      new ApplicationServerComponent({
        id: "app-1",
        serviceTimeMs: 5,
        maxConcurrency: 4,
        maxQueueDepth: 8,
        links,
        metricsSink: metrics
      })
    );
    engine.registerComponent(
      new ApplicationServerComponent({
        id: "app-2",
        serviceTimeMs: 5,
        maxConcurrency: 4,
        maxQueueDepth: 8,
        links,
        metricsSink: metrics
      })
    );
    engine.registerComponent(new FaultSchedulerComponent(faults));

    engine.runToCompletion();
    expect(trace.query({ types: ["BACKEND_MARKED_UNHEALTHY"] }).map((e) => e.targetId)).toEqual(["app-1"]);
    expect(trace.query({ types: ["BACKEND_MARKED_HEALTHY"] }).map((e) => e.targetId)).toEqual(["app-1"]);

    // Verify routing excluded app-1 between unhealthy and healthy transitions
    const unhealthyEv = trace.query({ types: ["BACKEND_MARKED_UNHEALTHY"] })[0]!;
    const healthyEv = trace.query({ types: ["BACKEND_MARKED_HEALTHY"] })[0]!;
    const routedWhileDown = trace
      .query({
        types: ["LB_ROUTED_REQUEST"],
        minTimeUs: unhealthyEv.virtualTimeUs,
        maxTimeUs: healthyEv.virtualTimeUs
      })
      .map((e) => e.targetId);
    expect(routedWhileDown.length).toBeGreaterThan(0);
    expect(routedWhileDown.every((t) => t === "app-2")).toBe(true);
  });

  it("models asymmetric directional REVERSE link cuts where DB executes work yet response drops silently", () => {
    const trace = new TraceStore();
    const metrics = new TestMetricsSink();
    const links = new LinkDirectory();
    links.register("l-c-app", "client-1", "app-1");
    links.register("l-app-db", "app-1", "db-1");

    const engine = new SimulationEngine({
      engineVersion: "0.1.0",
      experimentSchemaVersion: "1.0.0",
      masterSeed: "asym-link",
      termination: { maxVirtualTimeUs: msToUs(1000), stopWhenIdle: true },
      traceRecorder: trace,
      metricsHook: metrics
    });

    engine.registerComponent(createLink("l-c-app", "client-1", "app-1", 2));
    engine.registerComponent(createLink("l-app-db", "app-1", "db-1", 5));
    engine.registerComponent(
      new ClientWorkloadComponent({
        id: "client-1",
        targetId: "app-1",
        arrivalPattern: "finite_batch",
        rateRps: 10,
        maxRequests: 1,
        requestTimeoutMs: 100,
        readRatio: 0, // WRITE
        links,
        metricsSink: metrics
      })
    );
    engine.registerComponent(
      new ApplicationServerComponent({
        id: "app-1",
        serviceTimeMs: 5,
        maxConcurrency: 2,
        maxQueueDepth: 2,
        downstreamTargetId: "db-1",
        downstreamTimeoutMs: 120,
        links,
        metricsSink: metrics
      })
    );
    engine.registerComponent(
      new DatabaseComponent({
        id: "db-1",
        readLatencyMs: 10,
        writeLatencyMs: 10,
        maxConnections: 2,
        maxQueueDepth: 2,
        links,
        metricsSink: metrics
      })
    );
    engine.registerComponent(
      new FaultSchedulerComponent([
        { id: "cut-rev", atTimeMs: 1, type: "LINK_DISCONNECT", targetId: "l-app-db", direction: "REVERSE" }
      ])
    );

    const out = engine.runToCompletion();
    expect(out.status).toBe("COMPLETED_BY_CONDITION");
    // DB received and executed the WRITE (because FORWARD is CONNECTED), then REVERSE dropped DB_RESPONSE!
    expect(trace.query({ types: ["DB_OP_STARTED"] })).toHaveLength(1);
    expect(
      trace.query({ types: ["MESSAGE_DROPPED_LINK_DOWN"] }).some((e) => e.details?.direction === "REVERSE")
    ).toBe(true);
    expect(metrics.failedByReason.FAILED_TIMEOUT).toBe(1);
  });

  it("enforces component snapshot validation and heap referential integrity on SimulationEngine.restore", () => {
    const links = new LinkDirectory();
    links.register("l-c-db", "client-1", "db-1");
    const build = () => {
      const trace = new TraceStore();
      const engine = new SimulationEngine({
        engineVersion: "0.2.0",
        experimentSchemaVersion: "1.0.0",
        masterSeed: "comp-snap-seed",
        termination: { maxVirtualTimeUs: msToUs(500), stopWhenIdle: true },
        traceRecorder: trace
      });
      engine.registerComponent(createLink("l-c-db", "client-1", "db-1", 10));
      engine.registerComponent(
        new ClientWorkloadComponent({
          id: "client-1",
          targetId: "db-1",
          arrivalPattern: "finite_batch",
          rateRps: 50,
          maxRequests: 3,
          requestTimeoutMs: 200,
          readRatio: 0.8,
          links
        })
      );
      engine.registerComponent(
        new DatabaseComponent({
          id: "db-1",
          readLatencyMs: 25,
          writeLatencyMs: 35,
          maxConnections: 2,
          maxQueueDepth: 2,
          links
        })
      );
      return engine;
    };

    const e1 = build();
    e1.initialize();
    for (let i = 0; i < 4; i++) {
      e1.step();
    }
    const snap = e1.snapshot();
    expect(e1.getPendingEventsCount()).toBeGreaterThan(0);

    // Valid restore succeeds & preserves exact canonical outcome
    const e2 = build();
    e2.restore(snap);
    expect(e2.runToCompletion().canonicalStateHash).toBe(e1.runToCompletion().canonicalStateHash);

    // Extra or missing componentsState key rejected cleanly
    const e3 = build();
    const extraSnap = {
      ...snap,
      componentsState: { ...snap.componentsState, phantom: {} }
    };
    // Because integrity digest covers componentsState, even recomputing digest with phantom triggers INVALID_STATE; raw tamper triggers SNAPSHOT_INTEGRITY_FAILED
    expect(() => e3.restore(extraSnap)).toThrowError(ParadoxError);

    // Cancelling a referenced timer in heap while restoring invalidates referential check if corrupted
    const corruptComp = new ClientWorkloadComponent({
      id: "client-1",
      targetId: "db-1",
      arrivalPattern: "finite_batch",
      rateRps: 50,
      maxRequests: 1,
      requestTimeoutMs: 200,
      readRatio: 0.8,
      links
    });
    expect(() => corruptComp.restore({ generated: -1, completed: 0, failed: 0, arrivalsStopped: false, nextArrivalEventId: null, pending: [] })).toThrowError(
      ParadoxError
    );
  });
});
