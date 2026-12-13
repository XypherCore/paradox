import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  compareIndependentExperiments,
  createSimulationSession,
  parseWorkspaceBundleJson,
  type SdkBranchComparisonReport,
  type SdkBranchMutation,
  type SdkRunResultV1,
  type SdkWorkspaceBundleV2
} from "@paradox/sdk";
import { getLab } from "@paradox/sdk/labs";

const CLI_BIN_PATH = new URL("../dist/bin.js", import.meta.url).pathname;

function runCliJson<T>(args: readonly string[]): { readonly status: number | null; readonly data: T; readonly stderr: string } {
  const res = spawnSync(process.execPath, [CLI_BIN_PATH, ...args], {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024
  });
  const data = (res.stdout.trim().length > 0 ? JSON.parse(res.stdout) : null) as T;
  return { status: res.status, data, stderr: res.stderr };
}

describe("@paradox/cli & @paradox/sdk WorkspaceBundleV2 portability & snapshot boundaries (P6.4)", () => {
  it("preserves canonical hashes, trace digests, and fork ancestry across SDK <-> CLI round-trips for schemas 1.0.0–1.3.0", () => {
    const dir = mkdtempSync(join(tmpdir(), "paradox-interop-schemas-"));
    try {
      const cases: readonly {
        readonly labId: string;
        readonly mutations: readonly SdkBranchMutation[];
        readonly forkMutations: readonly SdkBranchMutation[];
      }[] = [
        {
          labId: "lab-01-healthy-three-tier",
          mutations: [{ kind: "UPDATE_NODE_CAPACITY", targetId: "app-1", maxConcurrency: 2 }],
          forkMutations: [{ kind: "UPDATE_NODE_CAPACITY", targetId: "app-2", maxConcurrency: 2 }]
        },
        {
          labId: "lab-05-repl-healthy-baseline",
          mutations: [{ kind: "UPDATE_REPLICATION_POLICY", targetId: "primary-1", replicationMode: "SYNC_ALL", writeAckPolicy: "SYNC_ALL" }],
          forkMutations: [{ kind: "UPDATE_REPLICATION_POLICY", targetId: "primary-1", replicationMode: "SEMI_SYNC", writeAckPolicy: "SYNC_QUORUM" }]
        },
        {
          labId: "lab-12-resil-queue-backpressure",
          mutations: [{ kind: "UPDATE_NODE_CAPACITY", targetId: "app-1", maxConcurrency: 4 }],
          forkMutations: [{ kind: "UPDATE_WORKLOAD_CONFIG", targetId: "client-1", rateRps: 40 }]
        },
        {
          labId: "20-cons-healthy-consensus",
          mutations: [{ kind: "UPDATE_CONSENSUS_CONFIG", targetId: "raft-1", applyToCluster: true, heartbeatIntervalMs: 30 }],
          forkMutations: [
            {
              kind: "UPDATE_CONSENSUS_CONFIG",
              targetId: "raft-1",
              applyToCluster: true,
              electionTimeoutMinMs: 110,
              electionTimeoutMaxMs: 190
            }
          ]
        }
      ];

      for (const item of cases) {
        const labDef = getLab(item.labId)!.definition;
        const shortDef = {
          ...labDef,
          termination: {
            ...labDef.termination,
            maxVirtualTimeMs: Math.min(labDef.termination.maxVirtualTimeMs ?? 1_500, 1_500)
          }
        };

        const session = createSimulationSession(shortDef);
        let exportedBundle: SdkWorkspaceBundleV2;
        let trunkResult: SdkRunResultV1;
        let sdkForkResult: SdkRunResultV1;
        let forkBranchId: string;
        let lcaCkptId: string;

        try {
          session.step(12);
          const ckpt = session.captureCheckpoint({
            label: "sdk-manual-fork-pt",
            pinned: true,
            createdAtIso: "2026-12-13T10:00:00.000Z"
          });
          lcaCkptId = ckpt.checkpointId;
          trunkResult = session.runToCompletion();

          const fork = session.forkBranch({
            fromCheckpointId: ckpt.checkpointId,
            name: "SDK Fork Branch",
            mutations: item.mutations,
            nowIso: "2026-12-13T10:00:01.000Z"
          });
          forkBranchId = fork.branch.branchId;
          sdkForkResult = session.runToCompletion();
          exportedBundle = session.exportWorkspaceBundle("2026-12-13T10:00:02.000Z");
        } finally {
          session.dispose();
        }

        const sdkBundlePath = join(dir, `${item.labId}-sdk.workspace.v2.json`);
        writeFileSync(sdkBundlePath, JSON.stringify(exportedBundle, null, 2), "utf8");

        // 1. Validate SDK-exported WorkspaceBundleV2 strictly via CLI
        const valRes = runCliJson<{ valid: boolean; schemaVersion: string }>([
          "validate",
          sdkBundlePath,
          "--kind",
          "bundle",
          "--strict",
          "--json",
          "--quiet"
        ]);
        expect(valRes.status).toBe(0);
        expect(valRes.data.valid).toBe(true);
        expect(valRes.data.schemaVersion).toBe(labDef.schemaVersion);

        // 2. CLI replays both trunk & fork matching SDK canonical state hashes & trace digests identically
        const cliReplayFork = runCliJson<SdkRunResultV1>([
          "replay",
          sdkBundlePath,
          "--branch",
          forkBranchId,
          "--json",
          "--quiet"
        ]);
        expect(cliReplayFork.status).toBe(0);
        expect(cliReplayFork.data.canonicalStateHash).toBe(sdkForkResult.canonicalStateHash);
        expect(cliReplayFork.data.traceDigest.digest).toBe(sdkForkResult.traceDigest.digest);
        expect(cliReplayFork.data.termination.eventsProcessed).toBe(sdkForkResult.termination.eventsProcessed);

        // 3. CLI forks another counterfactual branch cleanly & exports updated WorkspaceBundleV2 back into SDK
        const mutPath = join(dir, `${item.labId}-mut.json`);
        const cliBundlePath = join(dir, `${item.labId}-cli.workspace.v2.json`);
        writeFileSync(mutPath, JSON.stringify(item.forkMutations), "utf8");

        const cliForkRes = runCliJson<SdkBranchComparisonReport>([
          "compare",
          sdkBundlePath,
          "--fork-from",
          lcaCkptId,
          "--mutations",
          mutPath,
          "--name",
          "CLI Counterfactual Fork",
          "--bundle-out",
          cliBundlePath,
          "--json",
          "--quiet"
        ]);
        expect(cliForkRes.status).toBe(0);
        expect(cliForkRes.data.lcaCheckpointId).toBe(lcaCkptId);

        const cliExportedText = readFileSync(cliBundlePath, "utf8");
        const parsedCliBundle = parseWorkspaceBundleJson(cliExportedText);
        expect(parsedCliBundle.valid).toBe(true);
        expect(parsedCliBundle.bundle).toBeDefined();

        // Reload CLI-exported bundle into a fresh SDK session & verify intact ancestry + hash agreement
        const reloadSession = createSimulationSession(parsedCliBundle.bundle!.baseExperiment);
        try {
          reloadSession.loadWorkspaceBundle(parsedCliBundle.bundle!, cliForkRes.data.branchB.branchId);
          const branches = reloadSession.listBranches();
          const cliBranch = branches.find((b) => b.name === "CLI Counterfactual Fork");
          const sdkBranch = branches.find((b) => b.branchId === forkBranchId);
          expect(cliBranch?.parentBranchId).toBe("trunk");
          expect(cliBranch?.forkCheckpointId).toBe(lcaCkptId);
          expect(sdkBranch?.forkCheckpointId).toBe(lcaCkptId);
          expect(sdkBranch?.ancestorTraceSegmentIds.length).toBeGreaterThan(0);

          const reloadedCliBranchRun = reloadSession.runToCompletion();
          expect(reloadedCliBranchRun.canonicalStateHash).toBe(cliForkRes.data.branchB.canonicalStateHash);

          reloadSession.switchBranch("trunk");
          const reloadedTrunkRun = reloadSession.runToCompletion();
          expect(reloadedTrunkRun.canonicalStateHash).toBe(trunkResult.canonicalStateHash);
        } finally {
          reloadSession.dispose();
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it("rejects incompatible legacy engine snapshots non-destructively and never fabricates shared ancestry on independent comparisons", () => {
    const dir = mkdtempSync(join(tmpdir(), "paradox-interop-compat-"));
    try {
      const lab01 = getLab("lab-01-healthy-three-tier")!.definition;
      const lab12 = getLab("lab-12-resil-queue-backpressure")!.definition;
      const short01 = { ...lab01, termination: { ...lab01.termination, maxVirtualTimeMs: 400 } };
      const short12 = { ...lab12, termination: { ...lab12.termination, maxVirtualTimeMs: 400 } };

      // 1. Independent comparison via SDK and CLI never fabricates LCA/shared history
      const sdkInd = compareIndependentExperiments({ baseline: short01, candidate: short12 });
      expect(sdkInd.comparisonKind).toBe("INDEPENDENT_EXPERIMENTS");
      expect(sdkInd.lcaCheckpointId).toBeNull();

      const expAPath = join(dir, "expA.json");
      const expBPath = join(dir, "expB.json");
      writeFileSync(expAPath, JSON.stringify(short01), "utf8");
      writeFileSync(expBPath, JSON.stringify(short12), "utf8");
      const cliInd = runCliJson<{ comparisonKind: string; lcaCheckpointId: null }>([
        "compare",
        expAPath,
        expBPath,
        "--json",
        "--quiet"
      ]);
      expect(cliInd.status).toBe(0);
      expect(cliInd.data.comparisonKind).toBe("INDEPENDENT_EXPERIMENTS");
      expect(cliInd.data.lcaCheckpointId).toBeNull();

      // 2. Mutate exported WorkspaceBundleV2 snapshot engineVersion to 0.5.0 -> must reject cleanly (Exit 5) without corrupting file
      const session = createSimulationSession(short01);
      let validBundle: SdkWorkspaceBundleV2;
      try {
        session.step(5);
        session.captureCheckpoint({ label: "ckpt", createdAtIso: "2026-12-13T10:00:00.000Z" });
        validBundle = session.exportWorkspaceBundle("2026-12-13T10:00:01.000Z");
      } finally {
        session.dispose();
      }

      const rawCheckpoints = validBundle.checkpoints as readonly {
        readonly snapshot: Record<string, unknown>;
        readonly [k: string]: unknown;
      }[];
      const incompatibleBundle = {
        ...validBundle,
        checkpoints: rawCheckpoints.map((c) => ({
          ...c,
          snapshot: {
            ...c.snapshot,
            engineVersion: "0.5.0"
          }
        }))
      };
      const incompatRaw = JSON.stringify(incompatibleBundle, null, 2);
      const incompatPath = join(dir, "v050.workspace.v2.json");
      writeFileSync(incompatPath, incompatRaw, "utf8");

      const sdkCheck = parseWorkspaceBundleJson(incompatRaw);
      expect(sdkCheck.valid).toBe(false);
      expect(
        sdkCheck.issues.some((i) => i.code === "INCOMPATIBLE_SNAPSHOT_VERSION" || i.code === "SNAPSHOT_INTEGRITY_FAILED")
      ).toBe(true);

      const cliVal = spawnSync(
        process.execPath,
        [CLI_BIN_PATH, "validate", incompatPath, "--kind", "bundle", "--json"],
        { encoding: "utf8" }
      );
      expect(cliVal.status).toBe(5);
      // Incompatible input file remains byte-for-byte untouched
      expect(readFileSync(incompatPath, "utf8")).toBe(incompatRaw);

      const cliReplay = spawnSync(
        process.execPath,
        [CLI_BIN_PATH, "replay", incompatPath, "--json"],
        { encoding: "utf8" }
      );
      expect(cliReplay.status).toBe(5);
      expect(readFileSync(incompatPath, "utf8")).toBe(incompatRaw);

      // 3. Comparing a paused branch (e.g., Studio step+fork without completing trunk) exits 0 with warnings,
      //    while --assert fails closed with Exit 2 (INCONCLUSIVE)
      const pausedSession = createSimulationSession(short01);
      let pausedBundlePath = "";
      let pausedCkptId = "";
      try {
        pausedSession.step(4);
        const ckpt = pausedSession.captureCheckpoint({ label: "paused-fork", createdAtIso: "2026-12-13T10:00:00.000Z" });
        pausedCkptId = ckpt.checkpointId;
        const pausedBundle = pausedSession.exportWorkspaceBundle("2026-12-13T10:00:01.000Z");
        pausedBundlePath = join(dir, "paused-trunk.workspace.v2.json");
        writeFileSync(pausedBundlePath, JSON.stringify(pausedBundle), "utf8");
      } finally {
        pausedSession.dispose();
      }
      const pausedCmpRes = runCliJson<{
        readonly branchA: { readonly status: string };
        readonly branchB: { readonly status: string };
        readonly warnings: readonly { readonly code: string }[];
      }>([
        "compare",
        pausedBundlePath,
        "--fork-from",
        pausedCkptId,
        "--name",
        "From Paused Trunk",
        "--json"
      ]);
      expect(pausedCmpRes.status).toBe(0);
      expect(pausedCmpRes.data.branchA.status).toBe("PAUSED");
      expect(pausedCmpRes.data.branchB.status).toBe("COMPLETED_BY_CONDITION");
      expect(pausedCmpRes.data.warnings.length).toBeGreaterThan(0);

      const cmpAssertPath = join(dir, "cmp-assert.json");
      writeFileSync(
        cmpAssertPath,
        JSON.stringify([{ id: "delta", target: { kind: "COMPARE_DELTA", metric: "completedRequestsDelta" }, when: { op: "gte", value: -999 } }]),
        "utf8"
      );
      const pausedAssertFail = runCliJson<{ readonly assertions: { readonly rollupOutcome: string; readonly allPassed: boolean } }>([
        "compare",
        pausedBundlePath,
        "--fork-from",
        pausedCkptId,
        "--name",
        "From Paused Assert",
        "--assert",
        cmpAssertPath,
        "--json",
        "--quiet"
      ]);
      expect(pausedAssertFail.status).toBe(2);
      expect(pausedAssertFail.data.assertions.rollupOutcome).toBe("INCONCLUSIVE");
      expect(pausedAssertFail.data.assertions.allPassed).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
