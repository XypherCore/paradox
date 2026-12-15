import { describe, expect, it } from "vitest";
import {
  ParadoxSdkError,
  compareIndependentExperiments,
  compareIndependentExperimentsAsync,
  createExperimentBuilder,
  createSimulationSession,
  parseWorkspaceBundleJson,
  reproduceFromArtifact,
  reproduceFromArtifactAsync,
  runExperiment
} from "../src/index.js";
import { getLab, listLabs, runLab, runLabAsync } from "../src/labs.js";

function makeBranchableExperiment(rateRps = 100, seed = "branch-seed") {
  return createExperimentBuilder({
    id: "sdk-branch-exp",
    name: "Branching Test",
    seed
  })
    .withTermination({ maxVirtualTimeMs: 1_200, stopWhenIdle: true })
    .addNode({
      id: "c1",
      kind: "client",
      label: "Client",
      position: { x: 0, y: 0 },
      config: {
        targetId: "app1",
        arrivalPattern: "finite_batch",
        rateRps,
        maxRequests: 25,
        requestTimeoutMs: 250,
        readRatio: 0.4
      }
    })
    .addNode({
      id: "app1",
      kind: "app_server",
      label: "App",
      position: { x: 100, y: 0 },
      config: {
        serviceTimeMs: 4,
        maxConcurrency: 2,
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
        writeLatencyMs: 8,
        maxConnections: 1,
        maxQueueDepth: 4
      }
    })
    .addLink({
      id: "l1",
      sourceId: "c1",
      targetId: "app1",
      forward: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
      reverse: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
    })
    .addLink({
      id: "l2",
      sourceId: "app1",
      targetId: "db1",
      forward: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
      reverse: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
    })
    .build();
}

describe("@paradox/sdk checkpoints, counterfactual branching, bundles, reproducibility & lazy labs", () => {
  it("isolates forked branches, executes sync/async counterfactual comparisons, and reproduces via workspace bundles", async () => {
    const exp = makeBranchableExperiment();
    const session = createSimulationSession(exp);
    try {
      session.step(12);
      const ckpt = session.captureCheckpoint({ label: "Mid-workload", pinned: true });
      const trunkTail = session.runToCompletion();
      expect(trunkTail.complete).toBe(true);

      const forked = session.forkBranch({
        fromCheckpointId: ckpt.checkpointId,
        name: "Scale DB Conns",
        mutations: [{ kind: "UPDATE_NODE_CAPACITY", targetId: "db1", maxConnections: 8, maxQueueDepth: 16 }]
      });
      expect(forked.branch.forkCheckpointId).toBe(ckpt.checkpointId);
      const branchOut = session.runToCompletion();
      expect(branchOut.complete).toBe(true);

      const syncCmp = session.compareBranches({
        branchIdA: "trunk",
        branchIdB: forked.branch.branchId,
        windowMode: "FULL_RUN"
      });
      const asyncCmp = await session.compareBranchesAsync({
        branchIdA: "trunk",
        branchIdB: forked.branch.branchId,
        windowMode: "FULL_RUN",
        maxSliceWallMs: 4
      });
      expect(syncCmp.lcaCheckpointId).toBe(ckpt.checkpointId);
      expect(asyncCmp.lcaCheckpointId).toBe(ckpt.checkpointId);
      expect(asyncCmp.branchA.canonicalStateHash).toBe(trunkTail.canonicalStateHash);
      expect(asyncCmp.branchB.canonicalStateHash).toBe(branchOut.canonicalStateHash);

      // Reproducibility export on a forked branch (forkAfterSeq > 0) refuses incomplete reproduction without workspaceBundle
      const branchedArtifact = session.exportReproducibilityArtifact();
      expect(branchedArtifact.branchAncestry?.forkAfterSeq).toBeGreaterThan(0);
      expect(() => reproduceFromArtifact(branchedArtifact)).toThrowError(ParadoxSdkError);

      // Exporting WorkspaceBundleV2 and reproducing reproduces bit-for-bit identical branch hash & trace digest
      const bundle = session.exportWorkspaceBundle("2026-12-12T00:00:00.000Z");
      const validatedBundle = parseWorkspaceBundleJson(JSON.stringify(bundle));
      expect(validatedBundle.valid).toBe(true);

      const reproBranched = reproduceFromArtifact(branchedArtifact, { workspaceBundle: bundle });
      expect(reproBranched.canonicalStateHash).toBe(branchOut.canonicalStateHash);
      expect(reproBranched.traceDigest.digest).toBe(branchOut.traceDigest.digest);

      // Preserves existing workspace if loading a tampered or incompatible cross-engine bundle fails
      const tampered = JSON.parse(JSON.stringify(bundle)) as {
        checkpoints: Array<{ engineVersion?: string; snapshot: { engineVersion: string } }>;
      };
      tampered.checkpoints[0]!.snapshot.engineVersion = "0.5.0";
      try {
        session.loadWorkspaceBundle(tampered);
        expect.unreachable("Expected INCOMPATIBLE_SNAPSHOT error");
      } catch (err) {
        expect(err).toBeInstanceOf(ParadoxSdkError);
        expect((err as ParadoxSdkError).code).toBe("INCOMPATIBLE_SNAPSHOT");
      }
      // Active branch state remained 100% intact
      expect(session.activeBranchId).toBe(forked.branch.branchId);
      expect(session.getResult().canonicalStateHash).toBe(branchOut.canonicalStateHash);
    } finally {
      session.dispose();
    }
  });

  it("compares independent experiments transparently without fabricating LCA ancestry and verifies standalone reproducibility", async () => {
    const expA = makeBranchableExperiment(100, "seed-indep");
    const expB = createExperimentBuilder({
      id: "sdk-branch-exp-fast",
      name: "Faster Workload",
      seed: "seed-indep"
    })
      .withTermination({ maxVirtualTimeMs: 400, stopWhenIdle: true })
      .addNode(expA.nodes[0]!)
      .addNode(expA.nodes[1]!)
      .addNode(expA.nodes[2]!)
      .addLink(expA.links[0]!)
      .addLink(expA.links[1]!)
      .build();

    const syncReport = compareIndependentExperiments({ baseline: expA, candidate: expB });
    const asyncReport = await compareIndependentExperimentsAsync({ baseline: expA, candidate: expB });
    expect(syncReport.comparisonKind).toBe("INDEPENDENT_EXPERIMENTS");
    expect(syncReport.lcaCheckpointId).toBeNull();
    expect(asyncReport.baselineResult.canonicalStateHash).toBe(syncReport.baselineResult.canonicalStateHash);
    expect(asyncReport.candidateResult.canonicalStateHash).toBe(syncReport.candidateResult.canonicalStateHash);

    // Live command reproducibility export + replay
    const sLive = createSimulationSession(expA);
    try {
      sLive.step(4);
      sLive.injectFault({ type: "LINK_PACKET_LOSS", targetId: "l1", direction: "FORWARD", packetLossRate: 0.25 });
      const liveRes = sLive.runToCompletion();
      const artifact = sLive.exportReproducibilityArtifact();
      expect(artifact.experiment.recordedCommands).toHaveLength(1);

      const reproSync = reproduceFromArtifact(artifact);
      const reproAsync = await reproduceFromArtifactAsync(artifact, { maxSliceEvents: 10 });
      expect(reproSync.canonicalStateHash).toBe(liveRes.canonicalStateHash);
      expect(reproAsync.canonicalStateHash).toBe(liveRes.canonicalStateHash);
      expect(reproAsync.traceDigest.digest).toBe(liveRes.traceDigest.digest);

      // Tampering with expected digest fails integrity check
      expect(() =>
        reproduceFromArtifact({
          ...artifact,
          expectedCanonicalStateHash: "0".repeat(64)
        })
      ).toThrowError(ParadoxSdkError);

      // Zero-denominator availability returns null cleanly (pre-aborted prior to first request event)
      const preAbort = new (
        globalThis as unknown as {
          readonly AbortController: new () => { readonly signal: { readonly aborted: boolean }; abort(): void };
        }
      ).AbortController();
      preAbort.abort();
      const zeroRes = await compareIndependentExperimentsAsync({
        baseline: expA,
        candidate: expB,
        signal: preAbort.signal
      });
      expect(zeroRes.generatedRequestsA).toBe(0);
      expect(zeroRes.deltas.availabilityRatioA).toBeNull();
      expect(zeroRes.deltas.availabilityRatioDelta).toBeNull();
      expect(zeroRes.durationMismatchWarning).toContain("Non-completed execution present");
    } finally {
      sLive.dispose();
    }
  });

  it("discovers all 29 curated labs via @paradox/sdk/labs with deterministic execution", async () => {
    const all = listLabs();
    expect(all).toHaveLength(29);
    const consensusLabs = listLabs({ schemaVersion: "1.3.0" });
    expect(consensusLabs).toHaveLength(10);

    const lab01 = getLab("lab-01-healthy-three-tier");
    expect(lab01).toBeDefined();
    // Mutating returned lab descriptor or definition does not alter catalog
    (lab01!.definition.nodes[0]!.position as { x: number }).x = 9999;
    expect(getLab("lab-01-healthy-three-tier")!.definition.nodes[0]!.position.x).not.toBe(9999);

    const labResSync = runLab("01-healthy-three-tier");
    const labResAsync = await runLabAsync("01-healthy-three-tier", { maxSliceEvents: 250 });
    const directRes = runExperiment(getLab("lab-01-healthy-three-tier")!.definition);
    expect(labResSync.canonicalStateHash).toBe(directRes.canonicalStateHash);
    expect(labResAsync.canonicalStateHash).toBe(directRes.canonicalStateHash);
  });

  it("grounds Consensus (1.3.0), Replication (1.1.0), Resilience (1.2.0) & causal trace inspections in cloned DTOs", () => {
    const consLab = getLab("20-cons-healthy-consensus")!;
    const sCons = createSimulationSession(consLab.definition);
    try {
      const out = sCons.runToCompletion();
      expect(out.complete).toBe(true);
      const clusters = sCons.getConsensusReport();
      expect(clusters.length).toBeGreaterThan(0);
      expect(clusters[0]!.invariantReport.violationCount).toBe(0);
      // Defensive clone check on getConsensusReport
      (clusters[0]!.memberIds as string[]).push("forged-node");
      expect(sCons.getConsensusReport()[0]!.memberIds).not.toContain("forged-node");

      const firstTrace = sCons.queryTrace({}, { limit: 5 }).events[0];
      expect(firstTrace).toBeDefined();
      const chain = sCons.getCausalChain(firstTrace!.traceId);
      expect(chain.targetEvent?.traceId).toBe(firstTrace!.traceId);

      // Bundle round-trip on Schema 1.3.0 Consensus session
      const consBundle = sCons.exportWorkspaceBundle("2026-12-12T00:00:00.000Z");
      const sReload = createSimulationSession(consLab.definition);
      try {
        sReload.loadWorkspaceBundle(consBundle);
        expect(sReload.getResult().consensusReports[0]?.clusterId).toBe(clusters[0]!.clusterId);
      } finally {
        sReload.dispose();
      }
    } finally {
      sCons.dispose();
    }

    const replOut = runLab("05-repl-healthy-baseline");
    expect(replOut.replicationSummary).not.toBeNull();
    expect(replOut.replicationSummary!.writesCommitted).toBeGreaterThan(0);

    const resilLab = getLab("13-resil-retry-storm-backoff")!;
    const sResil = createSimulationSession(resilLab.definition);
    try {
      sResil.runToCompletion();
      const resilView = sResil.getResilienceSummary();
      expect(resilView).not.toBeNull();
      expect(resilView!.totalTransportAttempts).toBeGreaterThan(0);
      (resilView as { totalTransportAttempts: number }).totalTransportAttempts = -1;
      expect(sResil.getResilienceSummary()!.totalTransportAttempts).toBeGreaterThan(0);
    } finally {
      sResil.dispose();
    }
  });
});
