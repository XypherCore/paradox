import { describe, expect, it } from "vitest";
import { BranchManager, CheckpointManager, TraceLineageStore } from "@paradox/branching";
import { LAB_HEALTHY_THREE_TIER } from "@paradox/labs";
import {
  createSimulationSession,
  parseWorkspaceBundleJson,
  reproduceFromArtifact,
  validateExperimentSpec
} from "../src/index.js";

describe("v0.7.0 P7.5 compatibility, recovery & integrity (M-02, M-05, M-07)", () => {
  it("rejects 0.6.1 snapshots on 0.7.0 while preserving raw bundle & definition-only recovery (M-07)", () => {
    const sess = createSimulationSession(LAB_HEALTHY_THREE_TIER.definition);
    sess.step(20);
    sess.captureCheckpoint({ label: "ckpt-061" });
    sess.runToCompletion();
    const bundle = sess.exportWorkspaceBundle("2026-12-26T00:00:00.000Z");

    // Simulate a historical v0.6.1-stamped snapshot inside an exported WorkspaceBundleV2
    const historicalRawJson = JSON.stringify({
      ...bundle,
      checkpoints: bundle.checkpoints.map((c) => {
        const ck = c as Record<string, unknown> & { readonly snapshot: Record<string, unknown> };
        return {
          ...ck,
          snapshot: { ...ck.snapshot, engineVersion: "0.6.1" }
        };
      })
    });

    const parsed = parseWorkspaceBundleJson(historicalRawJson);
    // 1. Cross-engine snapshot restore MUST be rejected explicitly at parse/load time
    expect(parsed.valid).toBe(false);
    expect(JSON.stringify(parsed.issues)).toMatch(/0\.6\.1|incompatible|engine/i);
    expect(() => sess.loadWorkspaceBundle(JSON.parse(historicalRawJson) as unknown, "trunk")).toThrow(
      /0\.6\.1|incompatible|integrity|engine/i
    );

    // 2. Definition-only recovery MUST succeed cleanly on 0.7.0 without destroying raw bundle
    const recoveredRaw = JSON.parse(historicalRawJson) as { baseExperiment: unknown };
    const defCheck = validateExperimentSpec(recoveredRaw.baseExperiment);
    expect(defCheck.valid).toBe(true);
    expect(defCheck.normalizedExperiment?.schemaVersion).toBe("1.0.0");

    // 3. Reproducibility artifact targeting 0.6.1 MUST fail closed with INCOMPATIBLE_SNAPSHOT
    const art = sess.exportReproducibilityArtifact();
    expect(() => reproduceFromArtifact({ ...art, engineVersion: "0.6.1" })).toThrow(/0\.6\.1|incompatible/i);

    sess.dispose();
  });

  it("rejects dangling cross-entity references and ancestry cycles in loadWorkspaceBundle without clobbering live state (M-02)", () => {
    const lineage = new TraceLineageStore();
    const ckpts = new CheckpointManager(lineage);
    const mgr = new BranchManager(ckpts, lineage);

    const { sim } = mgr.initTrunkWorkspace(LAB_HEALTHY_THREE_TIER.definition);
    sim.engine.initialize();
    sim.engine.step();
    mgr.syncBranchProgress("trunk", sim);
    const validBundle = mgr.exportWorkspaceBundle(LAB_HEALTHY_THREE_TIER.definition, "2026-12-26T00:00:00.000Z");

    // Dangling parentBranchId
    const badParent = {
      ...validBundle,
      branches: validBundle.branches.map((b) => ({ ...b, parentBranchId: "nonexistent-parent" }))
    };
    expect(() => mgr.loadWorkspaceBundle(badParent)).toThrow(/parentBranchId/);
    expect(mgr.getBranch("trunk")).toBeDefined();

    // Dangling forkCheckpointId
    const badFork = {
      ...validBundle,
      branches: validBundle.branches.map((b) => ({ ...b, forkCheckpointId: "nonexistent-ckpt" }))
    };
    expect(() => mgr.loadWorkspaceBundle(badFork)).toThrow(/forkCheckpointId/);
    expect(mgr.getBranch("trunk")).toBeDefined();

    // Dangling branchTraceSegmentIds
    const badSeg = {
      ...validBundle,
      branches: validBundle.branches.map((b) => ({ ...b, branchTraceSegmentIds: ["missing-seg"] }))
    };
    expect(() => mgr.loadWorkspaceBundle(badSeg)).toThrow(/trace segment/);
    expect(mgr.getBranch("trunk")).toBeDefined();

    // Ancestry cycle
    const cyclic = {
      ...validBundle,
      branches: [
        { ...validBundle.branches[0]!, branchId: "a", parentBranchId: "b", branchTraceSegmentIds: [] },
        { ...validBundle.branches[0]!, branchId: "b", parentBranchId: "a", branchTraceSegmentIds: [] }
      ]
    };
    expect(() => mgr.loadWorkspaceBundle(cyclic)).toThrow(/cycle/i);
    expect(mgr.getBranch("trunk")).toBeDefined();
  });

  it("rejects circular and prototype-polluted reproducibility artifacts before JSON.stringify (M-05)", () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(() => reproduceFromArtifact(circular)).toThrow(/circular/i);

    const polluted: unknown = JSON.parse('{"__proto__":{"polluted":true}}');
    expect(() => reproduceFromArtifact(polluted)).toThrow(/forbidden prototype key/i);
  });
});
