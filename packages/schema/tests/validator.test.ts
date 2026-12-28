import { describe, expect, it } from "vitest";
import {
  EXPERIMENT_SCHEMA_VERSION,
  MAX_IMPORT_BYTES,
  SUPPORTED_ENGINE_COMPATIBILITY,
  assessExperimentEngineCompatibility,
  migrateLegacyExperimentToCurrentEngine,
  parseAndValidateExperimentJson,
  serializeExperiment,
  validateExperiment,
  type ExperimentDefinitionV1
} from "../src/index.js";

function createValidExperiment(): ExperimentDefinitionV1 {
  return {
    schemaVersion: EXPERIMENT_SCHEMA_VERSION,
    engineCompatibility: ">=0.1.0 <0.2.0",
    metadata: {
      id: "exp-3-tier",
      name: "Healthy 3-Tier Baseline",
      description: "Client -> LB -> App -> DB"
    },
    seed: "seed-1",
    termination: {
      maxVirtualTimeMs: 10_000,
      stopWhenIdle: true
    },
    nodes: [
      {
        id: "client-1",
        kind: "client",
        label: "Client",
        position: { x: 0, y: 100 },
        config: {
          targetId: "lb-1",
          arrivalPattern: "constant",
          rateRps: 20,
          requestTimeoutMs: 500,
          readRatio: 0.8
        }
      },
      {
        id: "lb-1",
        kind: "load_balancer",
        label: "Load Balancer",
        position: { x: 200, y: 100 },
        config: {
          targets: ["app-1"],
          routingPolicy: "round_robin",
          healthCheck: {
            enabled: true,
            intervalMs: 1000,
            timeoutMs: 250,
            unhealthyThreshold: 2,
            healthyThreshold: 2
          },
          noHealthyBackendPolicy: "FAIL_FAST_503"
        }
      },
      {
        id: "app-1",
        kind: "app_server",
        label: "App Server",
        position: { x: 400, y: 100 },
        config: {
          serviceTimeMs: 15,
          maxConcurrency: 8,
          maxQueueDepth: 32,
          downstreamTargetId: "db-1"
        }
      },
      {
        id: "db-1",
        kind: "database",
        label: "Abstract DB",
        position: { x: 600, y: 100 },
        config: {
          readLatencyMs: 10,
          writeLatencyMs: 25,
          maxConnections: 4,
          maxQueueDepth: 16
        }
      }
    ],
    links: [
      {
        id: "link-c-lb",
        sourceId: "client-1",
        targetId: "lb-1",
        forward: { baseLatencyMs: 5, jitterMs: 1, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
        reverse: { baseLatencyMs: 5, jitterMs: 1, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
      },
      {
        id: "link-lb-app",
        sourceId: "lb-1",
        targetId: "app-1",
        forward: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
        reverse: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
      },
      {
        id: "link-app-db",
        sourceId: "app-1",
        targetId: "db-1",
        forward: { baseLatencyMs: 3, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
        reverse: { baseLatencyMs: 12, jitterMs: 2, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
      }
    ],
    faults: [
      {
        id: "fault-1",
        atTimeMs: 4000,
        type: "LINK_LATENCY_SPIKE",
        targetId: "link-app-db",
        direction: "REVERSE",
        addedLatencyMs: 80,
        durationMs: 2000
      }
    ],
    recordedCommands: []
  };
}

describe("@paradox/schema validation & security guards", () => {
  it("validates and serializes a compliant ExperimentDefinitionV1 round-trip", () => {
    const exp = createValidExperiment();
    const res = validateExperiment(exp);
    expect(res.valid).toBe(true);
    expect(res.issues).toEqual([]);

    const json = serializeExperiment(exp);
    const reParsed = parseAndValidateExperimentJson(json);
    expect(reParsed.valid).toBe(true);
    expect(reParsed.experiment).toEqual(exp);
  });

  it("rejects oversized imports, excessive JSON depth, and prototype-pollution keys", () => {
    const huge = " ".repeat(MAX_IMPORT_BYTES + 10);
    const hugeRes = parseAndValidateExperimentJson(huge);
    expect(hugeRes.valid).toBe(false);
    expect(hugeRes.issues[0]?.code).toBe("INVALID_EXPERIMENT_SCHEMA");

    const protoPayload = '{"schemaVersion":"1.0.0","__proto__":{"polluted":true}}';
    const protoRes = parseAndValidateExperimentJson(protoPayload);
    expect(protoRes.valid).toBe(false);
    expect(protoRes.issues[0]?.message).toContain("__proto__");

    let deep = '{"a":1}';
    for (let i = 0; i < 40; i++) {
      deep = `{"nested":${deep}}`;
    }
    const deepRes = parseAndValidateExperimentJson(deep);
    expect(deepRes.valid).toBe(false);
    expect(deepRes.issues[0]?.message).toContain("nesting depth");
  });

  it("rejects unsupported schemaVersion, unknown fields, and semantic topology violations", () => {
    const wrongVer = { ...createValidExperiment(), schemaVersion: "2.0.0" };
    const resVer = validateExperiment(wrongVer);
    expect(resVer.valid).toBe(false);
    expect(resVer.issues[0]?.code).toBe("UNSUPPORTED_SCHEMA_VERSION");

    // Missing link between app-1 and db-1 + self-loop + fault targeting client
    const broken = createValidExperiment();
    const mutated: ExperimentDefinitionV1 = {
      ...broken,
      links: [
        ...broken.links.slice(0, 2),
        {
          ...broken.links[2]!,
          id: "link-self",
          sourceId: "app-1",
          targetId: "app-1"
        }
      ],
      faults: [
        {
          id: "bad-fault",
          atTimeMs: 25_000,
          type: "NODE_CRASH",
          targetId: "client-1"
        }
      ]
    };

    const semanticRes = validateExperiment(mutated);
    expect(semanticRes.valid).toBe(false);
    const codes = semanticRes.issues.map((i) => i.code);
    expect(codes).toContain("SELF_LOOP_LINK");
    expect(codes).toContain("MISSING_LINK_FOR_ROUTE");
    expect(codes).toContain("INVALID_FAULT_TARGET_KIND");
    expect(codes).toContain("FAULT_AFTER_TERMINATION");
  });

  it("supports Genesis v0.1.0, Divergence v0.2.0 & Replication v0.3.0 compatibility assessment & capability-preserving migration while rejecting future ranges and invalid recorded commands", () => {
    const legacy = createValidExperiment(); // declares ">=0.1.0 <0.2.0"
    expect(validateExperiment(legacy).valid).toBe(true);
    const assessment = assessExperimentEngineCompatibility(legacy);
    expect(assessment.compatible).toBe(true);
    expect(assessment.legacyGenesisRange).toBe(true);
    expect(assessment.exactRuntimeMatch).toBe(false);
    expect(assessment.advisoryNotice).toContain("without guaranteeing identical cross-version digests");

    const divergenceExp = { ...legacy, engineCompatibility: ">=0.1.0 <0.3.0" };
    expect(validateExperiment(divergenceExp).valid).toBe(true);
    const divAssessment = assessExperimentEngineCompatibility(divergenceExp);
    expect(divAssessment.compatible).toBe(true);
    expect(divAssessment.legacyGenesisRange).toBe(true);
    expect(divAssessment.exactRuntimeMatch).toBe(false);
    expect(divAssessment.advisoryNotice).toContain("v0.2.0");

    const replLegacyExp = { ...legacy, engineCompatibility: ">=0.3.0 <0.4.0" };
    const replAssessment = assessExperimentEngineCompatibility(replLegacyExp);
    expect(replAssessment.compatible).toBe(true);
    expect(replAssessment.legacyGenesisRange).toBe(true);
    expect(replAssessment.exactRuntimeMatch).toBe(false);
    expect(replAssessment.advisoryNotice).toContain("v0.3.0");

    const resilLegacyExp = { ...legacy, engineCompatibility: ">=0.4.0 <0.5.0" };
    const resilAssessment = assessExperimentEngineCompatibility(resilLegacyExp);
    expect(resilAssessment.compatible).toBe(true);
    expect(resilAssessment.legacyGenesisRange).toBe(true);
    expect(resilAssessment.exactRuntimeMatch).toBe(false);
    expect(resilAssessment.advisoryNotice).toContain("v0.4.0");

    const v060LegacyExp = { ...legacy, engineCompatibility: ">=0.6.0 <0.7.0" };
    const v060Assessment = assessExperimentEngineCompatibility(v060LegacyExp);
    expect(v060Assessment.compatible).toBe(true);
    expect(v060Assessment.legacyGenesisRange).toBe(true);
    expect(v060Assessment.exactRuntimeMatch).toBe(false);
    expect(v060Assessment.advisoryNotice).toContain("v0.6.0");

    const v070LegacyExp = { ...legacy, engineCompatibility: ">=0.7.0 <0.8.0" };
    const v070Assessment = assessExperimentEngineCompatibility(v070LegacyExp);
    expect(v070Assessment.compatible).toBe(true);
    expect(v070Assessment.legacyGenesisRange).toBe(true);
    expect(v070Assessment.exactRuntimeMatch).toBe(false);
    expect(v070Assessment.advisoryNotice).toContain("v0.7.0");

    const migrated = migrateLegacyExperimentToCurrentEngine(divergenceExp);
    expect(migrated.engineCompatibility).toBe(SUPPORTED_ENGINE_COMPATIBILITY);
    expect(assessExperimentEngineCompatibility(migrated).exactRuntimeMatch).toBe(true);

    // 1.1.0 replication experiment keeps replication floor (>=0.3.0 <0.9.0) across migration
    const repl110: ExperimentDefinitionV1 = {
      ...replLegacyExp,
      schemaVersion: "1.1.0"
    };
    const migrated110 = migrateLegacyExperimentToCurrentEngine(repl110);
    expect(migrated110.engineCompatibility).toBe(">=0.3.0 <0.9.0");

    const futureExp = { ...legacy, engineCompatibility: ">=0.9.0 <0.10.0" };
    const futureRes = validateExperiment(futureExp);
    expect(futureRes.valid).toBe(false);
    expect(futureRes.issues.map((i) => i.code)).toContain("UNSUPPORTED_ENGINE_COMPATIBILITY");

    // Recorded command validation rejects client targets and negative latency/rate params
    const badCmds: ExperimentDefinitionV1 = {
      ...migrated,
      recordedCommands: [
        {
          commandSeq: 1,
          atTimeUs: 10_000,
          afterSeq: 1,
          action: { kind: "NODE_CRASH", targetId: "client-1", params: {} }
        },
        {
          commandSeq: 2,
          atTimeUs: 20_000,
          afterSeq: 2,
          action: { kind: "LINK_LATENCY_SPIKE", targetId: "link-lb-app", params: { direction: "BOTH", addedLatencyMs: -5 } }
        },
        {
          commandSeq: 3,
          atTimeUs: 30_000,
          afterSeq: 3,
          action: { kind: "LINK_PACKET_LOSS", targetId: "link-lb-app", params: { direction: "UP", packetLossRate: 1.5 } }
        }
      ]
    };
    const badCmdRes = validateExperiment(badCmds);
    expect(badCmdRes.valid).toBe(false);
    const badCodes = badCmdRes.issues.map((i) => i.code);
    expect(badCodes).toContain("INVALID_COMMAND_TARGET_KIND");
    expect(badCodes).toContain("INVALID_COMMAND_PARAMS");

    const unknownKindRes = validateExperiment({
      ...migrated,
      recordedCommands: [
        {
          commandSeq: 1,
          atTimeUs: 10_000,
          afterSeq: 1,
          action: { kind: "BOGUS_FAULT", targetId: "app-1", params: {} }
        }
      ]
    });
    expect(unknownKindRes.valid).toBe(false);
    expect(unknownKindRes.issues[0]?.code).toBe("INVALID_EXPERIMENT_SCHEMA");
  });
});
