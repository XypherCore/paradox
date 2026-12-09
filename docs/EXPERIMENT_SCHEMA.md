# PARADOX — Versioned Experiment Schema Specification (`@paradox/schema` & `@paradox/branching`)

**Last Updated:** 2026-12-09  
**Schema Baselines:** `ExperimentDefinitionV1` (`schemaVersion: "1.0.0" | "1.1.0" | "1.2.0"`, `"1.3.0"` planned in `P5.4`) · `ExperimentWorkspaceBundleV2` (`bundleVersion: "2.0.0"`) · `SimulationSnapshotV2` (`snapshotFormatVersion: 2`)

---

## 1. Design Principles

1. **Declarative JSON Only:** Experiments never contain executable JavaScript, expressions, URLs, or custom scripts.
2. **Definition vs. Trace Separation:** Experiment JSON files capture topology, parameters, seed, termination rules, fault schedules, and recorded external commands—never bulky execution traces (which are exported separately if needed).
3. **Fail-Fast Security & Semantic Validation:** Untrusted JSON imports must pass byte limits, prototype-pollution guards, Zod structural validation, and semantic topology checks before hydration.

---

## 2. Canonical JSON Structure (`ExperimentDefinitionV1`)

```jsonc
{
  "schemaVersion": "1.0.0",
  "engineCompatibility": ">=0.1.0 <0.2.0",
  "metadata": {
    "id": "exp-node-crash-failover",
    "name": "Single Node Crash & Health-Check Failover",
    "description": "Demonstrates LB active probe detection and recovery.",
    "tags": ["failover", "health-check"]
  },
  "seed": "paradox-seed-001",
  "limits": {
    "maxVirtualTimeMs": 60000,
    "maxSimulationEvents": 250000,
    "maxPendingEvents": 50000,
    "maxTraceEvents": 50000
  },
  "termination": {
    "maxVirtualTimeMs": 30000,
    "maxGeneratedRequests": 5000,
    "stopWhenIdle": true
  },
  "nodes": [
    {
      "id": "client-1",
      "kind": "client",
      "label": "API Workload",
      "position": { "x": 80, "y": 200 },
      "config": {
        "targetId": "lb-1",
        "arrivalPattern": "poisson",
        "rateRps": 50,
        "requestTimeoutMs": 500,
        "readRatio": 0.8
      }
    }
  ],
  "links": [
    {
      "id": "link-client-lb",
      "sourceId": "client-1",
      "targetId": "lb-1",
      "forward": {
        "baseLatencyMs": 5,
        "jitterMs": 1,
        "packetLossRate": 0,
        "connectivity": "CONNECTED",
        "preserveFifoOrder": true
      },
      "reverse": {
        "baseLatencyMs": 5,
        "jitterMs": 1,
        "packetLossRate": 0,
        "connectivity": "CONNECTED",
        "preserveFifoOrder": true
      }
    }
  ],
  "faults": [
    {
      "id": "fault-1",
      "atTimeMs": 5000,
      "type": "LINK_LATENCY_SPIKE",
      "targetId": "link-client-lb",
      "direction": "FORWARD",
      "addedLatencyMs": 120,
      "durationMs": 5000
    }
  ],
  "recordedCommands": []
}
```

---

## 3. Validation & Security Pipeline (`validateExperimentImport`)

Validation executes in strict deterministic order:

1. **Byte-Length Guard:** Reject raw input exceeding **`2_097_152` bytes (2 MiB)** before calling `JSON.parse`.
2. **Safe Parse & Depth/Prototype Guard:**
   - Parse raw string via `JSON.parse`.
   - Recursively walk parsed object enforcing `maxJsonDepth = 32` and rejecting any own key named `__proto__`, `constructor`, or `prototype`.
3. **Version Gate:** Require `schemaVersion` in `["1.0.0", "1.1.0", "1.2.0"]` (`"1.1.0"` + `>=0.3.0` mandatory for replication; `"1.2.0"` + `>=0.4.0 <0.5.0` mandatory whenever `message_queue`, retry policies, circuit breakers, token buckets, idempotency caches, or `CLOCK_SKEW*`/`DISK_*` faults are present; reject unsupported schema versions or `"EXACTLY_ONCE"` claims via `UNVERIFIED_EXACTLY_ONCE_REJECTED`).
4. **Zod Structural Schema:** Validate exact data types, numeric finiteness, non-negative timings, probabilities in `[0, 1]`, integer concurrency/capacities `>= 1`, `ReplicatedPrimaryConfigSchema` / `ReplicatedReplicaConfigSchema` / `MessageQueueConfigSchema` / `RetryPolicyConfigSchema` / `CircuitBreakerConfigSchema` / `TokenBucketConfigSchema` / `IdempotencyCacheConfigSchema` strict bounds, and node/link counts within hard ceilings (`DEFAULT_RESOURCE_LIMITS`: `32` nodes / `64` links default; `HARD_RESOURCE_CEILINGS`: `64` nodes / `128` links configurable via `limits`) plus aggregate resilience memory budget enforcement (`assertAggregateResilienceBudget` `<= 4 MiB`, `RESOURCE_LIMIT_EXCEEDED`).
5. **Semantic Topology & Policy Validator:** Produce structured `ValidationIssue[]` (`{ code, severity: 'error' | 'warning', message, entityId?, fieldPath? }`):
   - Unique IDs across all `nodes`, `links`, and `faults`.
   - No dangling `link.sourceId` or `link.targetId`; no self-loops (`sourceId === targetId`).
   - Every `Client.targetId`, `LoadBalancer.targets[]`, `ApplicationServer.downstreamTargetId` / `downstreamWriteTargetId` / `downstreamReadTargets[]`, `MessageQueue.consumerIds[]`, and primary↔replica pair must have a matching `BidirectionalNetworkLink`.
   - Reciprocal `primaryId` ↔ `replicaIds[]` checks (`PRIMARY_REPLICA_MISMATCH`), read-only write-target guards (`INVALID_WRITE_TARGET_KIND`), and `validateReplicationPolicyConfig` compatibility checks (`INVALID_REPLICATION_CONFIG`, `CONSENSUS_REQUIRED_FOR_RECOVERY`).
   - At least one `Client` workload generator required to execute a runnable experiment.
   - Fault `targetId` and `recordedCommands[]` targets must match compatible entities (`DISK_*` restricted to `database | replicated_primary | replicated_replica | message_queue`; `CLOCK_SKEW*` blocked on `client | load_balancer`; `NODE_*` blocked on `client`; `LINK_*` restricted to `links[]`).
   - `atTimeMs` and quantized `msToUs` values must fall within `[0, maxVirtualTimeUs]`.
   - Reject unquantizable `NaN`/`Infinity` values and enforce per-component and aggregate resilience limits (`maxQueueDepth <= 10_000`, `maxSimulationEvents <= 1_000_000`, etc.).

---

## 4. `v0.2.0`–`v0.5.0` Workspace Bundle (`ExperimentWorkspaceBundleV2`) & Branch Mutations

- **Engine Compatibility Ranges (`>=0.1.0 <0.6.0` core, `>=0.3.0 <0.6.0` replication, `>=0.4.0 <0.6.0` resilience):** `v0.1.0`, `v0.2.0`, `v0.3.0`, and `v0.4.0` exports remain cleanly importable on `v0.5.0` via `assessExperimentEngineCompatibility()` and optional `migrateLegacyExperimentToCurrentEngine()`, preserving `"1.1.0"` replication and `"1.2.0"` resilience compatibility cleanly without coercing cross-version determinism (`DEC-018`). Resilience-enabled experiments require `schemaVersion: "1.2.0"` (with Schema `"1.3.0"` specified for `P5.4` Raft consensus topologies).
- **Workspace Bundle v2 (`bundleVersion: "2.0.0"`):**
  - Parsed via `parseAndValidateWorkspaceBundleJson` with a **`16_777_216` byte (16 MiB)** ceiling and `maxJsonDepth <= 32` prototype-pollution guard (`z.config({ jitless: true })` enforced).
  - Contains `baseExperiment` (`ExperimentDefinitionV1` schema `1.0.0`, `1.1.0`, or `1.2.0`), `checkpoints[]` (`SimulationSnapshotV2` entries capped at `hardMaxCheckpointsPerExperiment = 100` with SHA-256 `snapshotDigest` verification), `branches[]` (`maxBranchesPerExperiment = 16` default, `hardMaxBranchesPerExperiment = 32` hard cap), and ancestry-shared `traceSegments[]` (with SHA-256 `segmentDigest` integrity verification).
  - **Allowlisted Declarative `BranchMutation` Payloads (`19` Kinds):** `UPDATE_NODE_CAPACITY`, `UPDATE_NODE_PROCESSING`, `UPDATE_LB_CONFIG`, `UPDATE_WORKLOAD_CONFIG`, `UPDATE_LINK_PARAMS`, `UPDATE_REPLICATION_POLICY`, `UPDATE_READ_CONSISTENCY`, `UPDATE_RETRY_POLICY`, `UPDATE_CIRCUIT_BREAKER`, `UPDATE_RATE_LIMITER`, `UPDATE_QUEUE_CONFIG`, `UPDATE_IDEMPOTENCY_POLICY`, `ADD_FUTURE_FAULT`, `REMOVE_FUTURE_FAULT`, `MODIFY_FUTURE_FAULT`, `ADD_NODE`, `ADD_LINK`, `REMOVE_NODE`, `REMOVE_LINK` — validated against projected post-mutation topology and rejected cleanly on past timestamps (`PAST_MUTATION_REJECTED`).
- **`SimulationSnapshotV2` (`snapshotFormatVersion: 2`):** Explicitly locked to matching active `engineVersion` (`"0.5.0"` on `release/v0.5.0`) and supported `experimentSchemaVersion` (`"1.0.0"`, `"1.1.0"`, or `"1.2.0"`; `INCOMPATIBLE_SNAPSHOT_VERSION` on mismatch).

---

## 5. Compatibility & Migration Contract

- **Forward Evolution (`1.0.0` -> `1.1.0` -> `2.0.0`):** Minor schema versions (e.g., adding optional `v0.3.0` replication fields or `v0.4.0` resilience blocks) keep existing `1.0.0` experiments valid with explicit deterministic defaults documented in release notes.
- **No Silent Coercion:** Unsupported future schema versions (`2.0.0` loaded into `v0.1.0`) fail loudly rather than ignoring unknown critical semantics.
