import {
  verifyLittlesLaw,
  verifyMetricsAccounting,
  verifyPoissonArrivals,
  verifyQueueingFormula
} from "../oracles/metrics-queueing-oracle.mjs";
import { verifyNetworkBehavior, verifyReplicationAndConsistency } from "../oracles/network-replication-oracle.mjs";
import { OUTCOME } from "../oracles/outcomes.mjs";
import { verifyResilienceSemantics, verifyTokenBucketConservation } from "../oracles/resilience-oracle.mjs";

export function runDefectiveFixtureSuiteP72() {
  const cases = [
    {
      name: "metrics-request-conservation-broken",
      expectedOutcome: OUTCOME.FAIL,
      expectedCode: "REQUEST_CONSERVATION_VIOLATION",
      run: () =>
        verifyMetricsAccounting({
          summary: {
            generatedRequests: 10,
            completedRequests: 5,
            failedRequests: 3,
            pendingRequests: 1,
            failedByReason: { FAILED_TIMEOUT: 3 },
            completedLatency: { count: 5, minMs: 1, meanMs: 2, p50Ms: 2, p95Ms: 2, p99Ms: 2, maxMs: 2, sampleTruncated: false }
          }
        })
    },
    {
      name: "metrics-biased-truncated-percentiles-exposed",
      expectedOutcome: OUTCOME.FAIL,
      expectedCode: "BIASED_TRUNCATED_PERCENTILES_EXPOSED",
      run: () =>
        verifyMetricsAccounting({
          summary: {
            generatedRequests: 4,
            completedRequests: 4,
            failedRequests: 0,
            pendingRequests: 0,
            failedByReason: {},
            completedLatency: { count: 4, minMs: 10, meanMs: 257.5, p50Ms: 10, p95Ms: 10, p99Ms: 10, maxMs: 1000, sampleTruncated: true, percentilesValid: false }
          }
        })
    },
    {
      name: "metrics-undisclosed-timeseries-decimation",
      expectedOutcome: OUTCOME.FAIL,
      expectedCode: "UNDISCLOSED_TIMESERIES_DECIMATION",
      run: () =>
        verifyMetricsAccounting({
          expectedDecimated: true,
          summary: {
            generatedRequests: 0,
            completedRequests: 0,
            failedRequests: 0,
            pendingRequests: 0,
            failedByReason: {},
            completedLatency: { count: 0, minMs: null, meanMs: null, p50Ms: null, p95Ms: null, p99Ms: null, maxMs: null, sampleTruncated: false },
            timeSeriesTruncated: false,
            timeSeriesDecimatedCount: 0
          }
        })
    },
    {
      name: "poisson-mean-biased",
      expectedOutcome: OUTCOME.FAIL,
      expectedCode: "POISSON_MEAN_OUT_OF_RANGE",
      run: () => verifyPoissonArrivals(new Array(20_000).fill(5_000), 100)
    },
    {
      name: "queueing-mm1-misapplied-to-deterministic",
      expectedOutcome: OUTCOME.NOT_APPLICABLE,
      expectedCode: "DISTRIBUTION_ASSUMPTION_MISMATCH",
      run: () =>
        verifyQueueingFormula({ model: "M/M/1", serviceDistribution: "DETERMINISTIC" }, true)
    },
    {
      name: "queueing-dd1-latency-off",
      expectedOutcome: OUTCOME.FAIL,
      expectedCode: "DD1_LATENCY_MISMATCH",
      run: () =>
        verifyQueueingFormula({
          model: "D/D/1",
          arrivalPattern: "constant",
          serviceDistribution: "DETERMINISTIC",
          servers: 1,
          jitterUs: 0,
          drops: 0,
          lambda: 10,
          mu: 100,
          expectedLatencyUs: 10_000,
          observedLatenciesUs: [10_050]
        })
    },
    {
      name: "littles-law-mismatch",
      expectedOutcome: OUTCOME.FAIL,
      expectedCode: "LITTLES_LAW_MISMATCH",
      run: () =>
        verifyLittlesLaw({
          stationary: true,
          drops: 0,
          crashes: 0,
          utilization: 0.5,
          completedCount: 6_000,
          windowSec: 60,
          meanResponseTimeSec: 0.01,
          observedAvgInSystem: 3.0
        })
    },
    {
      name: "network-reverse-cut-leaked",
      expectedOutcome: OUTCOME.FAIL,
      expectedCode: "REVERSE_CUT_LEAKED",
      run: () =>
        verifyNetworkBehavior({
          directionalChecks: [{ cutDirection: "REVERSE", serverReceived: 10, reverseDelivered: 1 }]
        })
    },
    {
      name: "network-packet-loss-outside-4sigma",
      expectedOutcome: OUTCOME.FAIL,
      expectedCode: "PACKET_LOSS_OUT_OF_4SIGMA",
      run: () =>
        verifyNetworkBehavior({
          lossExperiments: [{ sent: 10_000, dropped: 3_500, configuredP: 0.25 }]
        })
    },
    {
      name: "repl-durable-wal-ack-loss",
      expectedOutcome: OUTCOME.FAIL,
      expectedCode: "DURABLE_WAL_ACK_LOSS",
      run: () =>
        verifyReplicationAndConsistency([
          { label: "wal", maxReplicaLagEntries: 0, replicaAppliedLsn: 1, replicaReceivedLsn: 1, durabilityMode: "DURABLE_WAL", ackedWritesLost: 1 }
        ])
    },
    {
      name: "repl-sync-all-early-ack",
      expectedOutcome: OUTCOME.FAIL,
      expectedCode: "SYNC_ALL_EARLY_ACK",
      run: () =>
        verifyReplicationAndConsistency([
          { label: "sync", maxReplicaLagEntries: 2, replicaAppliedLsn: 1, replicaReceivedLsn: 1, ackPolicy: "SYNC_ALL", allReplicasCaughtUpAtAck: false }
        ])
    },
    {
      name: "token-bucket-conservation-drift",
      expectedOutcome: OUTCOME.FAIL,
      expectedCode: "TOKEN_CONSERVATION_DRIFT",
      run: () =>
        verifyTokenBucketConservation({
          bucketCapacity: 2,
          refillRatePerSec: 1,
          tokensPerRequest: 1,
          steps: [{ atTimeUs: 0, allowed: true, reportedRemainingMicro: 500_000 }]
        })
    },
    {
      name: "resilience-breaker-illegal-transition",
      expectedOutcome: OUTCOME.FAIL,
      expectedCode: "ILLEGAL_BREAKER_TRANSITION",
      run: () =>
        verifyResilienceSemantics({
          breakerTransitions: [{ from: "CLOSED", to: "HALF_OPEN", generation: 2 }]
        })
    },
    {
      name: "resilience-mq-slow-disk-ack-bypassed",
      expectedOutcome: OUTCOME.FAIL,
      expectedCode: "MQ_SLOW_DISK_ACK_BYPASSED",
      run: () =>
        verifyResilienceSemantics({
          queueChecks: [
            {
              label: "d12e-mutant",
              deliveryGuarantee: "AT_LEAST_ONCE",
              durabilityMode: "DURABLE_LOG",
              maxDeliveries: 2,
              maxObservedDeliveries: 1,
              slowDiskAddedUs: 80_000,
              ackElapsedUs: 0,
              lostDurableMessagesOnCrash: 0
            }
          ]
        })
    },
    {
      name: "resilience-clock-offset-mismatch",
      expectedOutcome: OUTCOME.FAIL,
      expectedCode: "CLOCK_OFFSET_MISMATCH",
      run: () =>
        verifyResilienceSemantics({
          clockChecks: [
            { label: "d12c-mutant", canonicalTimeMonotonic: true, reportedOffsetMs: 500, expectedCumulativeOffsetMs: 1000 }
          ]
        })
    }
  ];

  const results = [];
  for (const c of cases) {
    const res = c.run();
    const detected =
      res.outcome === c.expectedOutcome &&
      res.passed === false &&
      res.findings.some((f) => f.code === c.expectedCode);
    results.push({ name: c.name, expectedOutcome: c.expectedOutcome, actualOutcome: res.outcome, detected });
  }
  return {
    totalFixtures: results.length,
    detectedCount: results.filter((r) => r.detected).length,
    allDetected: results.every((r) => r.detected),
    results
  };
}
