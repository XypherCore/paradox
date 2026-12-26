import { describe, expect, it } from "vitest";
import {
  BATCH_LIMIT_CEILINGS,
  ParadoxSdkError,
  createSimulationSession,
  reproduceFromArtifact,
  runBatch,
  validateExperimentSpec
} from "../src/index.js";
import { LAB_HEALTHY_THREE_TIER } from "../../labs/src/scenarios/01-healthy-three-tier.js";

describe("v0.6.1 SDK integrity regressions (D-07, D-14)", () => {
  it("D-14: classifies unsupported schemaVersion as INCOMPATIBLE_SCHEMA", () => {
    const bad = { ...LAB_HEALTHY_THREE_TIER.definition, schemaVersion: "9.9.9" };
    const report = validateExperimentSpec(bad);
    expect(report.valid).toBe(false);
    expect(report.issues.some((i) => i.code === "INCOMPATIBLE_SCHEMA")).toBe(true);
  });

  it("D-14: enforces UTF-8 byte length (not UTF-16 .length) in loadWorkspaceBundle", () => {
    const session = createSimulationSession(LAB_HEALTHY_THREE_TIER.definition);
    // 5_600_000 3-byte chars => UTF-16 length ~5.6M (<16 MiB), UTF-8 bytes ~16.8 MiB (>16 MiB)!
    const hugeUtf8 = "\u4e2d".repeat(5_600_000);
    try {
      expect(() =>
        session.loadWorkspaceBundle({
          bundleVersion: "2.0.0",
          exportedAtIso: "2026-01-01T00:00:00.000Z",
          baseExperiment: {
            ...LAB_HEALTHY_THREE_TIER.definition,
            metadata: { ...LAB_HEALTHY_THREE_TIER.definition.metadata, description: hugeUtf8 }
          },
          checkpoints: [],
          branches: [],
          traceSegments: []
        } as never)
      ).toThrow();
    } catch (err) {
      expect(err).toBeInstanceOf(ParadoxSdkError);
    } finally {
      session.dispose();
    }
  });

  it("D-14: reproducibility rejects oversized artifacts before JSON cloning", () => {
    const huge = {
      reproducibilityFormatVersion: "1.0.0",
      engineVersion: "0.6.0",
      pad: "x".repeat(4_500_000)
    };
    expect(() => reproduceFromArtifact(huge)).toThrow(/size|byte|limit|4194304|maxArtifact/i);
  });

  it("D-07: PASS_RATE excludes NOT_APPLICABLE when failOnNotApplicable=false and returns NOT_APPLICABLE across all runs", () => {
    const res = runBatch({
      batchSchemaVersion: "1.0.0",
      name: "pass-rate-check",
      source: { kind: "EXPERIMENT", experiment: LAB_HEALTHY_THREE_TIER.definition },
      seedSpec: { mode: "LIST", seeds: ["s1", "s2"] },
      axes: [],
      failOnNotApplicable: false,
      perRunAssertions: [],
      aggregateAssertions: [
        {
          id: "agg-pr",
          scope: "PASS_RATE",
          target: { kind: "CONSENSUS_INVARIANT", clusterId: "*", check: "ZERO_VIOLATIONS" },
          perRunComparator: { op: "eq", value: 0 },
          comparator: { op: "gte", value: 1 }
        }
      ]
    });
    expect(BATCH_LIMIT_CEILINGS.maxBatchReportSerializedBytes).toBe(16_777_216);
    expect(res.aggregateAssertions.evaluations[0]?.outcome).toBe("NOT_APPLICABLE");
  });
});
