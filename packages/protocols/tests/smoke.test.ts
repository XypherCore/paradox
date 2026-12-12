import { describe, expect, it } from "vitest";
import {
  PROTOCOL_MODEL_DOCS,
  PROTOCOLS_PACKAGE_INFO,
  REPLICATION_MONITOR_ID,
  compareLogId,
  formatLogId,
  isAtLeastLogId
} from "../src/index.js";

describe("@paradox/protocols package surface & documentation contracts", () => {
  it("exports package metadata and complete safety/liveness/counterexample documentation", () => {
    expect(PROTOCOLS_PACKAGE_INFO).toEqual({
      packageName: "@paradox/protocols",
      version: "0.5.0"
    });
    expect(REPLICATION_MONITOR_ID).toBe("__paradox_repl_monitor__");

    const kinds = PROTOCOL_MODEL_DOCS.map((d) => d.kind).sort();
    expect(kinds).toEqual([
      "consistency_models",
      "raft_consensus",
      "raft_node",
      "replicated_primary",
      "replicated_replica"
    ]);

    for (const doc of PROTOCOL_MODEL_DOCS) {
      expect(doc.title.length).toBeGreaterThan(5);
      expect(doc.summary.length).toBeGreaterThan(15);
      expect(doc.whatIsModeled.length).toBeGreaterThan(0);
      expect(doc.intentionalAbstractions.length).toBeGreaterThan(0);
      expect(doc.failureSemantics.length).toBeGreaterThan(0);
      expect(doc.safetyProperties.length).toBeGreaterThan(0);
      expect(doc.livenessConditions.length).toBeGreaterThan(0);
      expect(doc.counterexamples.length).toBeGreaterThan(0);
      expect(doc.authoritativeCitations.length).toBeGreaterThan(0);
    }
  });

  it("compares and formats (epoch, lsn) log identities strictly lexicographically", () => {
    expect(compareLogId({ epoch: 1, lsn: 4 }, { epoch: 2, lsn: 1 })).toBe(-1);
    expect(compareLogId({ epoch: 2, lsn: 1 }, { epoch: 1, lsn: 99 })).toBe(1);
    expect(compareLogId({ epoch: 2, lsn: 3 }, { epoch: 2, lsn: 3 })).toBe(0);
    expect(isAtLeastLogId({ epoch: 2, lsn: 1 }, { epoch: 1, lsn: 10 })).toBe(true);
    expect(isAtLeastLogId({ epoch: 1, lsn: 10 }, { epoch: 2, lsn: 1 })).toBe(false);
    expect(formatLogId({ epoch: 3, lsn: 14 })).toBe("3:14");
  });
});
