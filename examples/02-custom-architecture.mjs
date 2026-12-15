#!/usr/bin/env node
// Construct a custom resilient 3-tier experiment programmatically using ExperimentBuilder.
import assert from "node:assert/strict";
import { stdout } from "node:process";
import {
  createExperimentBuilder,
  runExperiment,
  validateExperimentSpec
} from "../packages/sdk/dist/index.js";

const experiment = createExperimentBuilder({
  id: "custom-resilient-three-tier",
  name: "Custom Resilient Three-Tier Architecture",
  seed: "paradox-example-02",
  schemaVersion: "1.2.0",
  description: "Client with jittered exponential retries targeting LB -> App Server -> Rate-Limited DB."
})
  .withTermination({ maxVirtualTimeMs: 4_000, stopWhenIdle: true })
  .addNode({
    id: "client-1",
    kind: "client",
    label: "API Caller",
    position: { x: 40, y: 160 },
    config: {
      targetId: "lb-1",
      arrivalPattern: "constant",
      rateRps: 30,
      maxRequests: 60,
      requestTimeoutMs: 450,
      readRatio: 0.7,
      attachIdempotencyKey: true,
      retryPolicy: {
        maxAttempts: 3,
        perAttemptTimeoutMs: 140,
        backoffStrategy: "EXPONENTIAL",
        baseBackoffMs: 15,
        maxBackoffMs: 120,
        jitterMode: "FULL",
        allowNonIdempotentWriteRetries: false,
        retryOnUncertainTimeout: false,
        retryBudget: {
          enabled: true,
          windowMs: 1_000,
          maxRetryRatio: 0.35,
          minRetriesInWindow: 2
        }
      }
    }
  })
  .addNode({
    id: "lb-1",
    kind: "load_balancer",
    label: "Edge LB",
    position: { x: 260, y: 160 },
    config: {
      targets: ["app-1"],
      routingPolicy: "round_robin",
      healthCheck: {
        enabled: true,
        intervalMs: 1_000,
        timeoutMs: 200,
        unhealthyThreshold: 2,
        healthyThreshold: 2
      },
      noHealthyBackendPolicy: "FAIL_FAST_503"
    }
  })
  .addNode({
    id: "app-1",
    kind: "app_server",
    label: "App Server",
    position: { x: 480, y: 160 },
    config: {
      serviceTimeMs: 6,
      maxConcurrency: 8,
      maxQueueDepth: 32,
      downstreamTargetId: "db-1",
      downstreamTimeoutMs: 300
    }
  })
  .addNode({
    id: "db-1",
    kind: "database",
    label: "Rate-Limited DB",
    position: { x: 700, y: 160 },
    config: {
      readLatencyMs: 5,
      writeLatencyMs: 12,
      maxConnections: 6,
      maxQueueDepth: 16,
      rateLimiter: {
        enabled: true,
        bucketCapacity: 40,
        refillRatePerSec: 35,
        exceededPolicy: "REJECT_429"
      }
    }
  })
  .addLink({
    id: "link-client-lb",
    sourceId: "client-1",
    targetId: "lb-1",
    forward: { baseLatencyMs: 3, jitterMs: 1, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
    reverse: { baseLatencyMs: 3, jitterMs: 1, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
  })
  .addLink({
    id: "link-lb-app1",
    sourceId: "lb-1",
    targetId: "app-1",
    forward: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
    reverse: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
  })
  .addLink({
    id: "link-app1-db",
    sourceId: "app-1",
    targetId: "db-1",
    forward: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
    reverse: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
  })
  .build();

const validation = validateExperimentSpec(experiment);
assert.equal(validation.valid, true);
assert.equal(validation.compatible, true);

const result = runExperiment(experiment);
assert.equal(result.termination.status, "COMPLETED_BY_CONDITION");
assert.equal(result.metrics.generatedRequests, 60);

stdout.write(
  `${JSON.stringify(
    {
      example: "02-custom-architecture",
      schemaVersion: result.experimentSchemaVersion,
      status: result.termination.status,
      generatedRequests: result.metrics.generatedRequests,
      completedRequests: result.metrics.completedRequests,
      failedRequests: result.metrics.failedRequests,
      p95Ms: result.metrics.completedLatency.p95Ms,
      canonicalStateHash: result.canonicalStateHash
    },
    null,
    2
  )}\n`
);
