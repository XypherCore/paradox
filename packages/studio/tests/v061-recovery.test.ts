import { describe, expect, it } from "vitest";
import { LAB_HEALTHY_THREE_TIER } from "@paradox/labs";
import { IndexedDbExperimentRepository, StudioStorageError } from "../src/storage/indexeddb.js";
import { BranchManager, CheckpointManager, TraceLineageStore } from "@paradox/branching";

describe("v0.6.1 Studio IndexedDB non-destructive recovery (no real IDB)", () => {
  it("exports typed recovery helpers on IndexedDbExperimentRepository", () => {
    const repo = new IndexedDbExperimentRepository();
    expect(typeof repo.exportRawWorkspaceJson).toBe("function");
    expect(typeof repo.loadExperimentDefinitionOnly).toBe("function");
    expect(StudioStorageError).toBeDefined();
    expect(LAB_HEALTHY_THREE_TIER.definition.schemaVersion).toBe("1.0.0");
    expect(BranchManager).toBeDefined();
    expect(CheckpointManager).toBeDefined();
    expect(TraceLineageStore).toBeDefined();
  });
});
