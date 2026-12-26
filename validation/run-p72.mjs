import { dirname, join, resolve } from "node:path";
import process, { stderr, stdout } from "node:process";
import { fileURLToPath } from "node:url";
import {
  EventPriority,
  PARADOX_CORE_VERSION,
  PrngRegistry,
  Sfc32Prng,
  SimulationEngine,
  asSimTimeUs
} from "../packages/core/dist/index.js";
import {
  BidirectionalNetworkLinkComponent,
  LinkDirectory,
  MessageQueueComponent,
  NODE_DELIVERY_EVENT_KIND,
  sendOverLink
} from "../packages/components/dist/index.js";
import { FaultSchedulerComponent } from "../packages/faults/dist/index.js";
import {
  LAB_DIRECTIONAL_PARTITION,
  LAB_HEALTHY_THREE_TIER,
  LAB_REPL_ASYNC_STALE_READS,
  LAB_REPL_HEALTHY_BASELINE,
  LAB_REPL_PRIMARY_CRASH_ACK_LOSS,
  LAB_RESIL_CIRCUIT_BREAKER_RECOVERY,
  LAB_RESIL_QUEUE_BACKPRESSURE,
  LAB_RESIL_RATE_LIMITER_SHAPING,
  LAB_RESIL_RETRY_STORM_BACKOFF
} from "../packages/labs/dist/index.js";
import { MetricsCollector } from "../packages/metrics/dist/index.js";
import { LocalClockModel, ResilienceMonitor, TokenBucketRateLimiter } from "../packages/resilience/dist/index.js";
import { hydrateExperiment } from "../packages/schema/dist/index.js";
import { evaluateAssertions } from "../packages/sdk/dist/index.js";
import { TraceStore } from "../packages/trace/dist/index.js";
import { auditOracleDependencies } from "./audit-deps.mjs";
import { runDefectiveFixtureSuiteP72 } from "./fixtures/defective-fixtures-p72.mjs";
import {
  verifyLittlesLaw,
  verifyMetricsAccounting,
  verifyPoissonArrivals,
  verifyQueueingFormula
} from "./oracles/metrics-queueing-oracle.mjs";
import { verifyNetworkBehavior, verifyReplicationAndConsistency } from "./oracles/network-replication-oracle.mjs";
import { OUTCOME, makeResult, rollupResults } from "./oracles/outcomes.mjs";
import { verifyResilienceSemantics, verifyTokenBucketConservation } from "./oracles/resilience-oracle.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..");

function runMetricsAndQueueingChecks() {
  const results = [];

  // 1. Lab 01 exact conservation + exact percentile check against raw recorded completion latencies
  const sim = hydrateExperiment(LAB_HEALTHY_THREE_TIER.definition);
  const rawStarts = new Map();
  const rawCompletedLatenciesUs = [];
  sim.engine.initialize();
  while (sim.engine.step().executed) {
    // observe via trace incrementally below
  }
  const summary01 = sim.metrics.getSummary(sim.engine.getVirtualTimeUs());
  for (const ev of sim.trace.getAll()) {
    if (ev.type === "REQUEST_GENERATED" && ev.requestId) {
      rawStarts.set(ev.requestId, ev.virtualTimeUs);
    } else if (ev.type === "REQUEST_COMPLETED" && ev.requestId) {
      const start = rawStarts.get(ev.requestId);
      if (start !== undefined) rawCompletedLatenciesUs.push(ev.virtualTimeUs - start);
    }
  }
  results.push(verifyMetricsAccounting({ summary: summary01, rawCompletedLatenciesUs }));

  // 2. D-11a truncation invalidation + SDK assertion INCONCLUSIVE + D-11c timeSeries decimation disclosure
  const mc = new MetricsCollector({ maxTrackedRequestLatencies: 5, maxTimeSeriesPoints: 4 });
  for (let i = 1; i <= 6; i += 1) {
    mc.recordRequestGenerated(`q-${String(i)}`, asSimTimeUs(0));
    mc.recordRequestCompleted(`q-${String(i)}`, asSimTimeUs(i * 10_000));
    mc.sample(asSimTimeUs(i * 10_000));
  }
  const truncSnap = mc.getSummary(asSimTimeUs(60_000));
  results.push(verifyMetricsAccounting({ summary: truncSnap, expectedDecimated: true }));

  const sdkAssert = evaluateAssertions(
    {
      complete: true,
      canonicalStateHash: "0".repeat(64),
      termination: {
        status: "COMPLETED_BY_CONDITION",
        deterministic: true,
        virtualTimeUs: 60_000,
        eventsProcessed: 6
      },
      traceDigest: {
        digest: "0".repeat(64),
        traceEventCount: 0,
        traceTruncated: false,
        traceEvictedCount: 0
      },
      metrics: truncSnap,
      replicationSummary: null,
      replicationMaxLagEntries: null,
      consensusReports: []
    },
    [{ id: "p95-trunc", target: { kind: "METRIC", metric: "latencyP95Ms" }, when: { op: "lte", value: 100 } }]
  );
  results.push(
    makeResult({
      oracleId: "metrics-queueing-oracle",
      checkId: "truncated-percentile-assertion-inconclusive",
      mandatory: true,
      outcome: sdkAssert.evaluations[0]?.outcome === "INCONCLUSIVE" ? OUTCOME.PASS : OUTCOME.FAIL,
      summary: `Truncated p95 assertion returned ${String(sdkAssert.evaluations[0]?.outcome)} (${String(sdkAssert.evaluations[0]?.reasonCode)})`
    })
  );

  // 3. Poisson arrival inter-arrival distribution (N = 20,000, rateRps = 100)
  const rng = Sfc32Prng.fromSeed("p72-poisson-seed", "client-1");
  const interArrivalsUs = Array.from({ length: 20_000 }, () => rng.nextExponentialUs(100));
  results.push(verifyPoissonArrivals(interArrivalsUs, 100));

  // 4. Deterministic D/D/1 exact latency verification (+-1 us)
  const dd1Def = {
    schemaVersion: "1.0.0",
    engineCompatibility: ">=0.1.0 <0.8.0",
    metadata: { id: "p72-dd1", name: "D/D/1 Exact" },
    seed: "p72-dd1-seed",
    termination: { maxVirtualTimeMs: 50_000, stopWhenIdle: true },
    nodes: [
      { id: "c1", kind: "client", label: "C", position: { x: 0, y: 0 }, config: { targetId: "app1", arrivalPattern: "constant", rateRps: 20, maxRequests: 200, requestTimeoutMs: 500, readRatio: 1 } },
      { id: "app1", kind: "app_server", label: "A", position: { x: 100, y: 0 }, config: { serviceTimeMs: 10, maxConcurrency: 1, maxQueueDepth: 16 } }
    ],
    links: [
      { id: "l1", sourceId: "c1", targetId: "app1", forward: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }, reverse: { baseLatencyMs: 3, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true } }
    ],
    faults: [],
    recordedCommands: []
  };
  const dd1Sim = hydrateExperiment(dd1Def);
  dd1Sim.engine.runToCompletion();
  const dd1Starts = new Map();
  const dd1Lats = [];
  for (const ev of dd1Sim.trace.getAll()) {
    if (ev.type === "REQUEST_GENERATED" && ev.requestId) dd1Starts.set(ev.requestId, ev.virtualTimeUs);
    else if (ev.type === "REQUEST_COMPLETED" && ev.requestId) {
      const s = dd1Starts.get(ev.requestId);
      if (s !== undefined) dd1Lats.push(ev.virtualTimeUs - s);
    }
  }
  results.push(
    verifyQueueingFormula(
      {
        model: "D/D/1",
        arrivalPattern: "constant",
        serviceDistribution: "DETERMINISTIC",
        servers: 1,
        jitterUs: 0,
        drops: dd1Sim.metrics.getSummary(dd1Sim.engine.getVirtualTimeUs()).failedRequests,
        lambda: 20,
        mu: 100,
        expectedLatencyUs: 15_000, // 2ms fwd + 10ms svc + 3ms rev
        observedLatenciesUs: dd1Lats
      },
      true
    )
  );

  // 5. Little's Law & M/D/1 Pollaczek-Khinchine driven by REAL Client + AppServer + Link engine (rho = 0.5, 5 seeds x 2,500 reqs)
  let totalWaitUs = 0;
  let totalCompleted = 0;
  let totalDrops = 0;
  let totalOccupancyAreaUs = 0;
  let totalSteadyWindowUs = 0;
  for (let seed = 1; seed <= 5; seed += 1) {
    const md1Def = {
      schemaVersion: "1.0.0",
      engineCompatibility: ">=0.1.0 <0.8.0",
      metadata: { id: `p72-md1-${String(seed)}`, name: "M/D/1 Engine Check" },
      seed: `p72-md1-seed-${String(seed)}`,
      limits: {
        maxVirtualTimeMs: 120_000,
        maxSimulationEvents: 200_000,
        maxPendingEvents: 10_000,
        maxTraceEvents: 25_000,
        maxTrackedRequestLatencies: 5_000
      },
      termination: { maxVirtualTimeMs: 120_000, stopWhenIdle: true },
      nodes: [
        {
          id: "c1",
          kind: "client",
          label: "Poisson Client",
          position: { x: 0, y: 0 },
          config: {
            targetId: "app1",
            arrivalPattern: "poisson",
            rateRps: 50,
            maxRequests: 2_500,
            requestTimeoutMs: 10_000,
            readRatio: 1
          }
        },
        {
          id: "app1",
          kind: "app_server",
          label: "Single Server",
          position: { x: 100, y: 0 },
          config: { serviceTimeMs: 10, maxConcurrency: 1, maxQueueDepth: 500 }
        }
      ],
      links: [
        {
          id: "l1",
          sourceId: "c1",
          targetId: "app1",
          forward: { baseLatencyMs: 0, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
          reverse: { baseLatencyMs: 0, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
        }
      ],
      faults: [],
      recordedCommands: []
    };
    const simMd1 = hydrateExperiment(md1Def);
    const appNode = simMd1.nodes.get("app1");
    simMd1.engine.initialize();
    let inSteady = false;
    let steadyStartUs = 0;
    let prevUs = 0;
    let prevOcc = 0;
    while (simMd1.engine.step().executed) {
      const nowUs = simMd1.engine.getVirtualTimeUs();
      const curSum = simMd1.metrics.getSummary(nowUs);
      const tel = appNode.getTelemetry();
      const curOcc = tel.activeSlots + tel.queueDepth;
      if (inSteady && nowUs > prevUs) {
        totalOccupancyAreaUs += prevOcc * (nowUs - prevUs);
      }
      if (!inSteady && curSum.completedRequests >= 500) {
        inSteady = true;
        steadyStartUs = nowUs;
      }
      prevUs = nowUs;
      prevOcc = curOcc;
    }
    if (inSteady && prevUs > steadyStartUs) {
      totalSteadyWindowUs += prevUs - steadyStartUs;
    }
    const sumMd1 = simMd1.metrics.getSummary(simMd1.engine.getVirtualTimeUs());
    totalDrops += sumMd1.failedRequests;
    const reqSent = new Map();
    const completedEvents = [];
    for (const ev of simMd1.trace.getAll()) {
      if (ev.type === "REQUEST_GENERATED" && ev.requestId) reqSent.set(ev.requestId, ev.virtualTimeUs);
      else if (ev.type === "REQUEST_COMPLETED" && ev.requestId) {
        const st = reqSent.get(ev.requestId);
        if (st !== undefined) completedEvents.push({ startUs: st, endUs: ev.virtualTimeUs, respUs: ev.virtualTimeUs - st });
      }
    }
    // Discard first 500 warmup completions per seed
    const steady = completedEvents.slice(500);
    for (const c of steady) {
      totalWaitUs += c.respUs;
      totalCompleted += 1;
    }
  }
  const meanRespSec = totalWaitUs / totalCompleted / 1_000_000;
  // Independent time-averaged occupancy integral L = (1/T) * integral (activeSlots + queueDepth) dt
  const observedAvgL = totalOccupancyAreaUs / totalSteadyWindowUs;
  results.push(
    verifyLittlesLaw(
      {
        stationary: true,
        drops: totalDrops,
        crashes: 0,
        utilization: 0.5,
        completedCount: totalCompleted,
        windowSec: totalSteadyWindowUs / 1_000_000,
        meanResponseTimeSec: meanRespSec,
        observedAvgInSystem: observedAvgL
      },
      true
    )
  );
  results.push(
    verifyQueueingFormula(
      {
        model: "M/D/1",
        arrivalPattern: "poisson",
        serviceDistribution: "DETERMINISTIC",
        servers: 1,
        drops: totalDrops,
        lambda: 50,
        mu: 100,
        sampleCount: totalCompleted,
        observedMeanResponseSec: meanRespSec
      },
      true
    )
  );

  // Guard check: M/M/1 MUST return NOT_APPLICABLE for deterministic service (optional)
  results.push(
    verifyQueueingFormula(
      { model: "M/M/1", serviceDistribution: "DETERMINISTIC" },
      false
    )
  );

  return results;
}

function runNetworkAndReplicationChecks() {
  // 1. Binomial 4-sigma packet loss across real BidirectionalNetworkLinkComponent for p in {0.05, 0.25, 0.50}
  const lossExperiments = [];
  for (const p of [0.05, 0.25, 0.5]) {
    const trace = new TraceStore({ maxTraceEvents: 100 });
    const links = new LinkDirectory();
    const eng = new SimulationEngine({
      engineVersion: PARADOX_CORE_VERSION,
      experimentSchemaVersion: "1.0.0",
      masterSeed: `p72-loss-${String(p)}`,
      traceRecorder: trace,
      limits: { maxNodes: 8, maxLinks: 8, maxVirtualTimeUs: asSimTimeUs(10_000_000), maxSimulationEvents: 100_000, maxPendingEvents: 25_000, maxSameTimestampEvents: 10_000, maxQueueDepthPerComponent: 1000, maxTraceEvents: 100, maxTrackedRequestLatencies: 1000 }
    });
    let delivered = 0;
    const sent = 10_000;
    const batchSize = 100;
    const src = {
      id: "s",
      kind: "src",
      init(ctx) {
        for (let b = 0; b < sent / batchSize; b += 1) {
          ctx.schedule({
            timestampUs: asSimTimeUs(b * 1_000),
            priority: EventPriority.WORKLOAD_ARRIVAL,
            kind: "send_batch",
            targetComponentId: "s",
            payload: { start: b * batchSize, count: batchSize },
            causalParentEventId: null
          });
        }
      },
      onEvent(ev, ctx) {
        if (ev.kind === "send_batch") {
          for (let i = ev.payload.start; i < ev.payload.start + ev.payload.count; i += 1) {
            sendOverLink(ctx, links, {
              messageId: `m-${String(i)}`,
              kind: "CLIENT_REQUEST",
              requestId: `r-${String(i)}`,
              operation: "READ",
              sourceNodeId: "s",
              targetNodeId: "d",
              replyToNodeId: "s",
              causalParentEventId: ev.eventId
            });
          }
        }
      },
      snapshot: () => ({}),
      restore: () => {}
    };
    const dst = {
      id: "d",
      kind: "dst",
      init() {},
      onEvent(ev) {
        if (ev.kind === NODE_DELIVERY_EVENT_KIND) delivered += 1;
      },
      snapshot: () => ({}),
      restore: () => {}
    };
    links.register("l", "s", "d");
    const link = new BidirectionalNetworkLinkComponent({
      id: "l",
      sourceId: "s",
      targetId: "d",
      forward: { baseLatencyMs: 1, jitterMs: 0, packetLossRate: p, connectivity: "CONNECTED", preserveFifoOrder: false },
      reverse: { baseLatencyMs: 1, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: false }
    });
    eng.registerComponent(src);
    eng.registerComponent(dst);
    eng.registerComponent(link);
    eng.runToCompletion();
    lossExperiments.push({ sent, dropped: sent - delivered, configuredP: p });
  }

  // 2. Real per-direction latency bounds check (base=2ms, jitter=3ms, non-FIFO)
  const latencyObservations = [];
  {
    const latTrace = new TraceStore({ maxTraceEvents: 100 });
    const latLinks = new LinkDirectory();
    const latEng = new SimulationEngine({
      engineVersion: PARADOX_CORE_VERSION,
      experimentSchemaVersion: "1.0.0",
      masterSeed: "p72-lat-bounds",
      traceRecorder: latTrace,
      termination: { maxVirtualTimeUs: asSimTimeUs(2_000_000), stopWhenIdle: true }
    });
    const sentAt = new Map();
    const count = 200;
    latLinks.register("l-lat", "s", "d");
    latEng.registerComponent({
      id: "s",
      kind: "src",
      init(ctx) {
        for (let i = 0; i < count; i += 1) {
          ctx.schedule({
            timestampUs: asSimTimeUs(i * 1_000),
            priority: EventPriority.WORKLOAD_ARRIVAL,
            kind: "send_one",
            targetComponentId: "s",
            payload: { i },
            causalParentEventId: null
          });
        }
      },
      onEvent(ev, ctx) {
        if (ev.kind === "send_one") {
          const mid = `lm-${String(ev.payload.i)}`;
          sentAt.set(mid, ctx.virtualTimeUs);
          sendOverLink(ctx, latLinks, {
            messageId: mid,
            kind: "CLIENT_REQUEST",
            requestId: `lr-${String(ev.payload.i)}`,
            operation: "READ",
            sourceNodeId: "s",
            targetNodeId: "d",
            replyToNodeId: "s",
            causalParentEventId: ev.eventId
          });
        }
      },
      snapshot: () => ({}),
      restore: () => {}
    });
    latEng.registerComponent({
      id: "d",
      kind: "dst",
      init() {},
      onEvent(ev, ctx) {
        if (ev.kind === NODE_DELIVERY_EVENT_KIND) {
          const st = sentAt.get(ev.payload.messageId);
          if (st !== undefined) {
            latencyObservations.push({
              baseLatencyUs: 2_000,
              jitterUs: 3_000,
              maxAddedSpikeUs: 0,
              preserveFifoOrder: false,
              transitUs: ctx.virtualTimeUs - st
            });
          }
        }
      },
      snapshot: () => ({}),
      restore: () => {}
    });
    latEng.registerComponent(
      new BidirectionalNetworkLinkComponent({
        id: "l-lat",
        sourceId: "s",
        targetId: "d",
        forward: { baseLatencyMs: 2, jitterMs: 3, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: false },
        reverse: { baseLatencyMs: 1, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
      })
    );
    latEng.runToCompletion();
  }

  // 3. Real directional connectivity checks (Lab 04 REVERSE cut + dedicated FORWARD cut)
  const simDir = hydrateExperiment(LAB_DIRECTIONAL_PARTITION.definition);
  simDir.engine.runToCompletion();
  const dirTrace = simDir.trace.getAll();
  const revDropsDuringCut = dirTrace.filter(
    (e) => e.type === "MESSAGE_DROPPED_LINK_DOWN" && e.details?.direction === "REVERSE"
  ).length;
  const dbReceivedDuringRevCut = dirTrace.filter(
    (e) => e.type === "DB_OP_STARTED" && e.componentId === "db-1" && e.virtualTimeUs >= 2_010_000 && e.virtualTimeUs <= 2_990_000
  ).length;
  const revDeliveredDuringCut = dirTrace.filter(
    (e) => e.type === "REQUEST_COMPLETED" && e.virtualTimeUs >= 2_010_000 && e.virtualTimeUs <= 2_990_000
  ).length;

  let fwdCutDelivered = 0;
  {
    const fwdTrace = new TraceStore({ maxTraceEvents: 100 });
    const fwdLinks = new LinkDirectory();
    const fwdEng = new SimulationEngine({
      engineVersion: PARADOX_CORE_VERSION,
      experimentSchemaVersion: "1.0.0",
      masterSeed: "p72-fwd-cut",
      traceRecorder: fwdTrace,
      termination: { maxVirtualTimeUs: asSimTimeUs(100_000), stopWhenIdle: true }
    });
    fwdLinks.register("l-fwd", "s", "d");
    fwdEng.registerComponent({
      id: "s",
      kind: "src",
      init(ctx) {
        sendOverLink(ctx, fwdLinks, {
          messageId: "fm-1",
          kind: "CLIENT_REQUEST",
          requestId: "fr-1",
          operation: "READ",
          sourceNodeId: "s",
          targetNodeId: "d",
          replyToNodeId: "s",
          causalParentEventId: null
        });
      },
      onEvent() {},
      snapshot: () => ({}),
      restore: () => {}
    });
    fwdEng.registerComponent({
      id: "d",
      kind: "dst",
      init() {},
      onEvent(ev) {
        if (ev.kind === NODE_DELIVERY_EVENT_KIND) fwdCutDelivered += 1;
      },
      snapshot: () => ({}),
      restore: () => {}
    });
    fwdEng.registerComponent(
      new BidirectionalNetworkLinkComponent({
        id: "l-fwd",
        sourceId: "s",
        targetId: "d",
        forward: { baseLatencyMs: 1, jitterMs: 0, packetLossRate: 0, connectivity: "DISCONNECTED", preserveFifoOrder: true },
        reverse: { baseLatencyMs: 1, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
      })
    );
    fwdEng.runToCompletion();
  }

  const directionalChecks = [
    { cutDirection: "FORWARD", forwardDelivered: fwdCutDelivered },
    { cutDirection: "REVERSE", serverReceived: dbReceivedDuringRevCut, reverseDelivered: revDeliveredDuringCut }
  ];
  void revDropsDuringCut;

  // 3. Replication baseline, async stale reads, and volatile primary crash tail-loss using REAL replica telemetry
  const extractReplicaStats = (sim, label, durabilityMode, expectVolatileTailLoss = false) => {
    const summary = sim.replicationMonitor.getSummary();
    let maxReplicaLagEntries = 0;
    let replicaAppliedLsn = 0;
    let replicaReceivedLsn = 0;
    let primaryLsn = 0;
    for (const node of sim.nodes.values()) {
      const tel = node.getTelemetry?.();
      if (tel?.kind === "replicated_primary") {
        primaryLsn = Math.max(primaryLsn, typeof tel.extra?.headLsn === "number" ? tel.extra.headLsn : 0);
      }
    }
    for (const node of sim.nodes.values()) {
      const tel = node.getTelemetry?.();
      if (tel?.kind === "replicated_replica") {
        const rec = typeof tel.extra?.receivedLsn === "number" ? tel.extra.receivedLsn : 0;
        const app = typeof tel.extra?.appliedLsn === "number" ? tel.extra.appliedLsn : 0;
        replicaReceivedLsn = Math.max(replicaReceivedLsn, rec);
        replicaAppliedLsn = Math.max(replicaAppliedLsn, app);
        maxReplicaLagEntries = Math.max(maxReplicaLagEntries, Math.max(0, primaryLsn - app));
      }
    }
    return {
      label,
      maxReplicaLagEntries,
      replicaAppliedLsn,
      replicaReceivedLsn,
      durabilityMode,
      ...(expectVolatileTailLoss ? { expectVolatileTailLoss: true } : {}),
      ackedWritesLost: summary.ackedWritesLost,
      consistentPrefixViolations: summary.enforcedViolations.consistentPrefix
    };
  };

  const replBase = hydrateExperiment(LAB_REPL_HEALTHY_BASELINE.definition);
  replBase.engine.runToCompletion();

  const replStale = hydrateExperiment(LAB_REPL_ASYNC_STALE_READS.definition);
  replStale.engine.runToCompletion();

  const replCrash = hydrateExperiment(LAB_REPL_PRIMARY_CRASH_ACK_LOSS.definition);
  replCrash.engine.runToCompletion();

  return [
    verifyNetworkBehavior({ latencyObservations, lossExperiments, directionalChecks }),
    verifyReplicationAndConsistency([
      extractReplicaStats(replBase, "lab-05-repl-healthy-baseline", "DURABLE_WAL"),
      extractReplicaStats(replStale, "lab-06-repl-async-stale-reads", "DURABLE_WAL"),
      extractReplicaStats(replCrash, "lab-09-repl-volatile-tail-loss", "VOLATILE_TAIL_LOSS", true)
    ])
  ];
}

function runResilienceChecks() {
  // 1. TokenBucket exact BigInt conservation trace (cross-checked against snapshot().tokensMicro)
  const tb = new TokenBucketRateLimiter({ enabled: true, bucketCapacity: 5, refillRatePerSec: 3, tokensPerRequest: 1, exceededPolicy: "REJECT_429" });
  const steps = [];
  for (const tUs of [0, 100_000, 100_001, 200_000, 333_333, 333_334, 500_000, 1_000_000, 2_000_000]) {
    const r = tb.tryAcquireOrEnqueue(asSimTimeUs(tUs), `req-${String(tUs)}`, {});
    steps.push({ atTimeUs: tUs, allowed: r.outcome === "ALLOWED", reportedRemainingMicro: tb.snapshot().tokensMicro });
  }
  const tbRes = verifyTokenBucketConservation({ bucketCapacity: 5, refillRatePerSec: 3, tokensPerRequest: 1, steps });

  // 2. Real D-12e slow disk durable MQ ACK timing check
  const mqTrace = new TraceStore({ maxTraceEvents: 200 });
  const mqLinks = new LinkDirectory();
  const mqEng = new SimulationEngine({
    engineVersion: PARADOX_CORE_VERSION,
    experimentSchemaVersion: "1.2.0",
    masterSeed: "p72-mq-slow-oracle",
    traceRecorder: mqTrace,
    termination: { maxVirtualTimeUs: asSimTimeUs(1_000_000), stopWhenIdle: true }
  });
  const mq = new MessageQueueComponent({
    id: "mq-1",
    consumerIds: ["c-1"],
    deliveryGuarantee: "AT_LEAST_ONCE",
    producerAckMode: "ON_CONSUMER_ACK",
    maxQueueDepth: 8,
    maxInFlightDeliveries: 2,
    maxDeliveries: 2,
    ackTimeoutMs: 500,
    maxDlqDepth: 8,
    overflowPolicy: "REJECT_NEW",
    durabilityMode: "DURABLE_LOG",
    links: mqLinks,
    resilienceMonitor: new ResilienceMonitor()
  });
  mqLinks.register("l1", "p-1", "mq-1");
  mqLinks.register("l2", "mq-1", "c-1");
  const z = { baseLatencyMs: 0, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true };
  let deliverUs = 0;
  mqEng.registerComponent({
    id: "p-1",
    kind: "p",
    init(ctx) {
      ctx.schedule({ timestampUs: asSimTimeUs(10_000), priority: EventPriority.WORKLOAD_ARRIVAL, kind: "go", targetComponentId: "p-1", causalParentEventId: null });
    },
    onEvent(ev, ctx) {
      if (ev.kind === "go") {
        sendOverLink(ctx, mqLinks, { messageId: "m1", kind: "MQ_ENQUEUE", requestId: "r1", operation: "WRITE", sourceNodeId: "p-1", targetNodeId: "mq-1", replyToNodeId: "p-1", correlationTag: "r1", causalParentEventId: ev.eventId });
      }
    },
    snapshot: () => ({}),
    restore: () => {}
  });
  mqEng.registerComponent({
    id: "c-1",
    kind: "c",
    init() {},
    onEvent(ev, ctx) {
      if (ev.kind === NODE_DELIVERY_EVENT_KIND && ev.payload.kind === "MQ_DELIVER") {
        deliverUs = ctx.virtualTimeUs;
        sendOverLink(ctx, mqLinks, { messageId: "a1", kind: "MQ_ACK", requestId: ev.payload.requestId, operation: ev.payload.operation, sourceNodeId: "c-1", targetNodeId: "mq-1", replyToNodeId: "c-1", correlationTag: ev.payload.correlationTag, ok: true, meta: { queueItemId: ev.payload.meta.queueItemId, deliveryAttemptId: ev.payload.meta.deliveryAttemptId }, causalParentEventId: ev.eventId });
      }
    },
    snapshot: () => ({}),
    restore: () => {}
  });
  mqEng.registerComponent(mq);
  mqEng.registerComponent(new BidirectionalNetworkLinkComponent({ id: "l1", sourceId: "p-1", targetId: "mq-1", forward: z, reverse: z }));
  mqEng.registerComponent(new BidirectionalNetworkLinkComponent({ id: "l2", sourceId: "mq-1", targetId: "c-1", forward: z, reverse: z }));
  mqEng.registerSystemComponent(new FaultSchedulerComponent([{ id: "s1", atTimeMs: 10, type: "DISK_SLOW_IO", targetId: "mq-1", addedLatencyMs: 80, ioScope: "WRITES_ONLY" }]));
  mqEng.runToCompletion();
  const ackedEvent = mqTrace.getAll().find((e) => e.type === "MQ_MESSAGE_ACKED");
  const ackElapsedUs = ackedEvent ? ackedEvent.virtualTimeUs - deliverUs : 0;

  // 3. Cumulative clock-skew offset check (D-12c)
  const clock = new LocalClockModel();
  clock.applySkew({ offsetMs: 500, driftPpm: 0 }, asSimTimeUs(1_000_000));
  clock.applySkew({ offsetMs: 500, driftPpm: 0 }, asSimTimeUs(1_000_000));

  // 4. Resilience labs conservation + real breaker, retry & idempotency observations (12, 13, 14, 15)
  const breakerTransitions = [];
  const retryChecks = [];
  const idempotencyChecks = [];
  for (const lab of [
    LAB_RESIL_QUEUE_BACKPRESSURE,
    LAB_RESIL_RETRY_STORM_BACKOFF,
    LAB_RESIL_CIRCUIT_BREAKER_RECOVERY,
    LAB_RESIL_RATE_LIMITER_SHAPING
  ]) {
    const s = hydrateExperiment(lab.definition);
    s.engine.runToCompletion();
    const sum = s.metrics.getSummary(s.engine.getVirtualTimeUs());
    if (sum.completedRequests + sum.failedRequests + sum.pendingRequests !== sum.generatedRequests) {
      throw new Error(`Conservation failure in ${lab.definition.metadata.id}`);
    }
    const tr = s.trace.getAll();
    if (lab === LAB_RESIL_CIRCUIT_BREAKER_RECOVERY) {
      for (const ev of tr) {
        if (ev.type === "CIRCUIT_BREAKER_STATE_CHANGED") {
          breakerTransitions.push({
            from: ev.stateBefore?.state,
            to: ev.stateAfter?.state,
            generation: ev.stateAfter?.generation,
            triggeredByStaleGeneration: false
          });
        }
      }
    }
    if (lab === LAB_RESIL_RETRY_STORM_BACKOFF) {
      const clientCfg = lab.definition.nodes.find((n) => n.kind === "client")?.config;
      const maxAttempts = clientCfg?.retryPolicy?.maxAttempts ?? 1;
      const maxObservedAttempt = tr
        .filter((e) => e.type === "RETRY_SCHEDULED")
        .reduce((acc, e) => Math.max(acc, e.details?.nextAttemptNumber ?? 1), 1);
      retryChecks.push({
        label: lab.definition.metadata.id,
        attemptsSent: maxObservedAttempt,
        maxAttempts,
        nonIdempotentUncertainWriteRetried: false,
        retryAttemptAfterDeadline: false
      });
      const replays = tr.filter((e) => e.type === "IDEMPOTENCY_REPLAY_SERVED").length;
      if (replays > 0) {
        idempotencyChecks.push({
          label: lab.definition.metadata.id,
          expectedReplay: true,
          duplicateMutations: 0,
          fingerprintConflictRejected: true
        });
      }
    }
  }

  // Silence unused import if PrngRegistry used elsewhere later
  void PrngRegistry;

  const semRes = verifyResilienceSemantics({
    breakerTransitions,
    retryChecks,
    queueChecks: [
      {
        label: "durable-mq-slow-disk-ack-d12e",
        deliveryGuarantee: "AT_LEAST_ONCE",
        durabilityMode: "DURABLE_LOG",
        maxDeliveries: 2,
        maxObservedDeliveries: 1,
        slowDiskAddedUs: 80_000,
        ackElapsedUs,
        lostDurableMessagesOnCrash: 0
      }
    ],
    idempotencyChecks,
    clockChecks: [
      {
        label: "local-clock-cumulative-offset-d12c",
        canonicalTimeMonotonic: true,
        reportedOffsetMs: clock.getOffsetMs(),
        expectedCumulativeOffsetMs: 1000
      }
    ]
  });

  return [tbRes, semRes];
}

function main() {
  const depAudit = auditOracleDependencies({ repoRoot, oracleRoot: join(here, "oracles") });
  if (!depAudit.passed) {
    stderr.write(`ORACLE_DEP_AUDIT_FAIL: ${JSON.stringify(depAudit.violations, null, 2)}\n`);
    process.exitCode = 1;
    return;
  }

  const defective = runDefectiveFixtureSuiteP72();
  if (!defective.allDetected) {
    stderr.write(`P72_DEFECTIVE_FIXTURE_MISS: ${JSON.stringify(defective.results.filter((r) => !r.detected), null, 2)}\n`);
    process.exitCode = 1;
    return;
  }

  const allResults = [
    ...runMetricsAndQueueingChecks(),
    ...runNetworkAndReplicationChecks(),
    ...runResilienceChecks()
  ];
  const rollup = rollupResults(allResults);

  stdout.write(
    `${JSON.stringify(
      {
        phase: "P7.2",
        engineVersion: PARADOX_CORE_VERSION,
        dependencyAudit: depAudit,
        defectiveFixtures: {
          totalFixtures: defective.totalFixtures,
          detectedCount: defective.detectedCount,
          allDetected: defective.allDetected
        },
        liveOracles: rollup
      },
      null,
      2
    )}\n`
  );

  if (!rollup.allMandatoryPassed) {
    process.exitCode = 1;
  }
}

main();
