# PARADOX — Versioned Experiment Schema Specification (`@paradox/schema`)

**Last Updated:** 2026-11-29  
**Schema Baseline:** `ExperimentDefinitionV1` (`schemaVersion: "1.0.0"`)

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
3. **Version Gate:** Require `schemaVersion === "1.0.0"` (reject unsupported major/unknown schema versions with actionable upgrade/error guidance).
4. **Zod Structural Schema:** Validate exact data types, numeric finiteness, non-negative timings, probabilities in `[0, 1]`, integer concurrency/capacities `>= 1`, and node/link counts within hard ceilings (`maxNodes <= 64`, `maxLinks <= 128`).
5. **Semantic Topology Validator:** Produce structured `ValidationIssue[]` (`{ code, severity: 'error' | 'warning', message, entityId?, fieldPath? }`):
   - Unique IDs across all `nodes`, `links`, and `faults`.
   - No dangling `link.sourceId` or `link.targetId`; no self-loops (`sourceId === targetId`).
   - Every `Client.targetId`, `LoadBalancer.targets[]`, and `ApplicationServer.downstreamTargetId` must have a matching `BidirectionalNetworkLink` connecting that node pair.
   - At least one `Client` workload generator required to execute a runnable experiment (produces clear validation error otherwise).
   - Fault `targetId` must match an existing node (for `NODE_*` faults) or link (for `LINK_*` faults).
   - `atTimeMs` and quantized `msToUs` values must fall within `[0, maxVirtualTimeUs]`.
   - Reject unquantizable `NaN`/`Infinity` values and enforce resource limits (`maxQueueDepth <= 10_000`, `maxSimulationEvents <= 1_000_000`, etc.).

---

## 4. Compatibility & Migration Contract

- **Forward Evolution (`1.0.0` -> `1.1.0` -> `2.0.0`):** Minor schema versions (e.g., adding optional `v0.3.0` replication fields or `v0.4.0` resilience blocks) keep existing `1.0.0` experiments valid with explicit deterministic defaults documented in release notes.
- **No Silent Coercion:** Unsupported future schema versions (`2.0.0` loaded into `v0.1.0`) fail loudly rather than ignoring unknown critical semantics.
