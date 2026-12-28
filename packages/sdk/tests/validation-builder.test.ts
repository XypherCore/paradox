import { describe, expect, it } from "vitest";
import {
  assessEngineCompatibility,
  compareSemverVersions,
  createExperimentBuilder,
  parseExperimentJson,
  parseSemverString,
  validateExperimentSpec
} from "../src/index.js";

function buildMinimalBaseline(seed: string | number = "sdk-builder-seed") {
  return createExperimentBuilder({
    id: "sdk-minimal-baseline",
    name: "Minimal 3-Tier",
    seed
  })
    .withTermination({ maxVirtualTimeMs: 500, stopWhenIdle: true })
    .addNode({
      id: "c1",
      kind: "client",
      label: "Client",
      position: { x: 0, y: 0 },
      config: {
        targetId: "app1",
        arrivalPattern: "finite_batch",
        rateRps: 20,
        maxRequests: 5,
        requestTimeoutMs: 200,
        readRatio: 0.5
      }
    })
    .addNode({
      id: "app1",
      kind: "app_server",
      label: "App",
      position: { x: 100, y: 0 },
      config: {
        serviceTimeMs: 4,
        maxConcurrency: 4,
        maxQueueDepth: 8,
        downstreamTargetId: "db1",
        downstreamTimeoutMs: 150
      }
    })
    .addNode({
      id: "db1",
      kind: "database",
      label: "DB",
      position: { x: 200, y: 0 },
      config: {
        readLatencyMs: 2,
        writeLatencyMs: 4,
        maxConnections: 4,
        maxQueueDepth: 8
      }
    })
    .addLink({
      id: "l-c-app",
      sourceId: "c1",
      targetId: "app1",
      forward: { baseLatencyMs: 1, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
      reverse: { baseLatencyMs: 1, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
    })
    .addLink({
      id: "l-app-db",
      sourceId: "app1",
      targetId: "db1",
      forward: { baseLatencyMs: 1, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
      reverse: { baseLatencyMs: 1, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
    })
    .build();
}

describe("@paradox/sdk validation, SemVer compatibility & ExperimentBuilder", () => {
  it("distinguishes SemVer parsing from compatibility acceptance across stable, prerelease, build-metadata and invalid strings", () => {
    // Valid stable & build-metadata versions parse cleanly
    expect(parseSemverString("0.6.0")).toEqual({
      major: 0,
      minor: 6,
      patch: 0,
      prerelease: [],
      buildMetadata: [],
      raw: "0.6.0"
    });
    expect(parseSemverString("0.6.0+exp.sha.5114f85")?.buildMetadata).toEqual(["exp", "sha", "5114f85"]);
    expect(compareSemverVersions("0.6.0+a", "0.6.0+b")).toBe(0);

    // Prerelease parses cleanly & precedes stable, without falsely satisfying stable >=0.6.0 bounds
    const rc1 = parseSemverString("0.6.0-rc.1");
    expect(rc1).not.toBeNull();
    expect(compareSemverVersions("0.6.0-rc.1", "0.6.0")).toBeLessThan(0);

    const compatStable = assessEngineCompatibility(">=0.6.0 <0.7.0", "0.6.0");
    expect(compatStable.compatible).toBe(true);
    expect(compatStable.exactRuntimeMatch).toBe(true);

    const compatBuildMeta = assessEngineCompatibility(">=0.6.0 <0.7.0", "0.6.0+ci.99");
    expect(compatBuildMeta.compatible).toBe(true);
    expect(compatBuildMeta.exactRuntimeMatch).toBe(true);

    // Parsing success MUST NOT imply compatibility acceptance:
    const compatPrerelease = assessEngineCompatibility(">=0.6.0 <0.7.0", "0.6.0-rc.1");
    expect(compatPrerelease.parsedCurrentVersion).not.toBeNull();
    expect(compatPrerelease.compatible).toBe(false);

    const compatNextPre = assessEngineCompatibility(">=0.6.0 <0.7.0", "0.7.0-alpha.1");
    expect(compatNextPre.parsedCurrentVersion).not.toBeNull();
    expect(compatNextPre.compatible).toBe(false);

    const compatOutOfRange = assessEngineCompatibility(">=0.8.0 <0.9.0", "0.9.0");
    expect(compatOutOfRange.parsedCurrentVersion).not.toBeNull();
    expect(compatOutOfRange.compatible).toBe(false);

    const v070Legacy = assessEngineCompatibility(">=0.7.0 <0.8.0", "0.8.0");
    expect(v070Legacy.compatible).toBe(true);
    expect(v070Legacy.legacyRangeMatch).toBe(true);
    expect(v070Legacy.exactRuntimeMatch).toBe(false);
    expect(v070Legacy.advisoryNotice).toContain("v0.7.0");

    const v060Legacy = assessEngineCompatibility(">=0.6.0 <0.7.0", "0.7.0");
    expect(v060Legacy.compatible).toBe(true);
    expect(v060Legacy.legacyRangeMatch).toBe(true);
    expect(v060Legacy.exactRuntimeMatch).toBe(false);
    expect(v060Legacy.advisoryNotice).toContain("v0.6.0");

    // Explicit prerelease comparator matches same [major, minor, patch] tuple
    expect(assessEngineCompatibility(">=0.6.0-rc.1 <0.7.0", "0.6.0-rc.1").compatible).toBe(true);
    expect(assessEngineCompatibility(">=0.6.0-rc.1 <0.7.0", "0.6.0").compatible).toBe(true);
    expect(assessEngineCompatibility(">=0.6.0-rc.1 <0.7.0", "0.6.0-alpha.9").compatible).toBe(false);

    // Legacy compatibility rungs preserved with advisory warning
    const legacy = assessEngineCompatibility(">=0.5.0 <0.6.0", "0.6.0");
    expect(legacy.compatible).toBe(true);
    expect(legacy.legacyRangeMatch).toBe(true);
    expect(legacy.advisoryNotice).toContain("v0.5.0");

    // Malformed strings fail both parsing and compatibility
    for (const bad of ["01.6.0", "0.06.0", "0.6", "v0.6.0", "0.6.0-", "0.6.0+", "0.6.0-01", "0.6.0+a..b", ""]) {
      expect(parseSemverString(bad)).toBeNull();
      expect(assessEngineCompatibility(">=0.6.0 <0.7.0", bad).compatible).toBe(false);
    }
  });

  it("defensively clones builder inputs, infers schemas across 1.0.0 and 1.3.0, and rejects unsafe JSON", () => {
    const callerNode = {
      id: "app1",
      kind: "app_server" as const,
      label: "App",
      position: { x: 100, y: 0 },
      config: {
        serviceTimeMs: 4,
        maxConcurrency: 4,
        maxQueueDepth: 8
      }
    };
    const builder = createExperimentBuilder({ name: "Mutation Guard", seed: 7 })
      .withTermination({ maxVirtualTimeMs: 400, stopWhenIdle: true })
      .addNode({
        id: "c1",
        kind: "client",
        label: "Client",
        position: { x: 0, y: 0 },
        config: { targetId: "app1", arrivalPattern: "finite_batch", rateRps: 10, maxRequests: 2, requestTimeoutMs: 100, readRatio: 1 }
      })
      .addNode(callerNode)
      .addLink({
        id: "l1",
        sourceId: "c1",
        targetId: "app1",
        forward: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
        reverse: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
      });

    // Post-add caller mutation must NOT leak into built definition
    callerNode.label = "CORRUPTED";
    const built = builder.build();
    expect(built.schemaVersion).toBe("1.0.0");
    expect(built.nodes.find((n) => n.id === "app1")?.label).toBe("App");

    // Consensus builder infers Schema 1.3.0 automatically with symmetric link mesh
    const raftDef = createExperimentBuilder({ name: "Raft 3-Node", seed: "raft-seed" })
      .withTermination({ maxVirtualTimeMs: 1_000 })
      .addRaftCluster({
        clusterId: "cluster-1",
        nodeIds: ["n1", "n2", "n3"],
        clientWorkload: { clientId: "cli-1", rateRps: 5, readRatio: 0.2 }
      })
      .build();
    expect(raftDef.schemaVersion).toBe("1.3.0");
    expect(raftDef.engineCompatibility).toBe(">=0.5.0 <0.9.0");
    expect(validateExperimentSpec(raftDef).valid).toBe(true);

    // Reject prototype pollution / invalid JSON strings safely
    const protoJson = '{"__proto__":{"polluted":true}}';
    const protoReport = parseExperimentJson(protoJson);
    expect(protoReport.valid).toBe(false);

    const oversize = parseExperimentJson(JSON.stringify(buildMinimalBaseline()), 64);
    expect(oversize.valid).toBe(false);
    expect(oversize.issues[0]?.message).toContain("exceeds 64 byte limit");

    // Reject mismatched Raft cluster in schema 1.0.0
    expect(() =>
      createExperimentBuilder({ name: "Bad Schema", schemaVersion: "1.0.0", seed: 1 })
        .withTermination({ maxVirtualTimeMs: 500 })
        .addRaftCluster({ clusterId: "c", nodeIds: ["a", "b", "c1"] })
        .build()
    ).toThrowError();
  });
});
