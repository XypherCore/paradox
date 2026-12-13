import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createExperimentBuilder, createSimulationSession } from "@paradox/sdk";
import { getLab } from "@paradox/sdk/labs";

const CLI_BIN_PATH = new URL("../dist/bin.js", import.meta.url).pathname;

function makeLongSlowExperiment() {
  return createExperimentBuilder({
    id: "cli-long-signal-test",
    name: "Long Signal Cancellation Test",
    seed: "signal-seed"
  })
    .withTermination({ maxVirtualTimeMs: 250_000, stopWhenIdle: true })
    .withResourceLimits({ maxSimulationEvents: 900_000, maxPendingEvents: 90_000 })
    .addNode({
      id: "c1",
      kind: "client",
      label: "Client",
      position: { x: 0, y: 0 },
      config: {
        targetId: "app1",
        arrivalPattern: "constant",
        rateRps: 250,
        requestTimeoutMs: 500,
        readRatio: 0.5
      }
    })
    .addNode({
      id: "app1",
      kind: "app_server",
      label: "App",
      position: { x: 100, y: 0 },
      config: {
        serviceTimeMs: 2,
        maxConcurrency: 4,
        maxQueueDepth: 32,
        downstreamTargetId: "db1",
        downstreamTimeoutMs: 250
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
        maxQueueDepth: 32
      }
    })
    .addLink({
      id: "l1",
      sourceId: "c1",
      targetId: "app1",
      forward: { baseLatencyMs: 1, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
      reverse: { baseLatencyMs: 1, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
    })
    .addLink({
      id: "l2",
      sourceId: "app1",
      targetId: "db1",
      forward: { baseLatencyMs: 1, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
      reverse: { baseLatencyMs: 1, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
    })
    .build();
}

function runSubprocessWithSignal(
  args: readonly string[],
  sigName: "SIGINT" | "SIGTERM"
): Promise<{ readonly code: number | null; readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_BIN_PATH, ...args], {
      stdio: ["ignore", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    let sentSignal = false;

    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
      if (!sentSignal && stderr.includes("Starting cooperative execution")) {
        sentSignal = true;
        child.kill(sigName);
      }
    });
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({ code, stdout, stderr });
    });
  });
}

describe("@paradox/cli real subprocess execution, stdin, artifacts, compare & POSIX signals", () => {
  it("executes run, replay, compare, incompatible rejection, and piped stdin via spawned dist/bin.js", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "paradox-cli-e2e-"));
    try {
      const lab01 = getLab("01-healthy-three-tier")!.definition;
      const expPath = join(tempDir, "exp01.json");
      const outPath = join(tempDir, "result01.json");
      const bundlePath = join(tempDir, "bundle01.json");
      const artPath = join(tempDir, "artifact01.json");
      const tracePath = join(tempDir, "trace01.json");
      writeFileSync(expPath, JSON.stringify(lab01, null, 2), "utf8");

      // 1. Subprocess run from piped stdin with --out, --bundle-out, --artifact-out, --trace-out
      const stdinRun = spawnSync(
        process.execPath,
        [
          CLI_BIN_PATH,
          "run",
          "-",
          "--json",
          "--out",
          outPath,
          "--bundle-out",
          bundlePath,
          "--artifact-out",
          artPath,
          "--trace-out",
          tracePath
        ],
        {
          input: JSON.stringify(lab01),
          encoding: "utf8"
        }
      );
      expect(stdinRun.status).toBe(0);
      const parsedOut = JSON.parse(stdinRun.stdout) as {
        readonly complete: boolean;
        readonly canonicalStateHash: string;
      };
      expect(parsedOut.complete).toBe(true);
      const outJson = JSON.parse(readFileSync(outPath, "utf8")) as { readonly canonicalStateHash: string };
      const traceJson = JSON.parse(readFileSync(tracePath, "utf8")) as { readonly events: readonly unknown[] };
      expect(outJson.canonicalStateHash).toBe(parsedOut.canonicalStateHash);
      expect(traceJson.events.length).toBeGreaterThan(0);

      // 2. Replay artifact & reject tampered artifact (Exit 5) & hash mismatch (Exit 2)
      const replayArt = spawnSync(
        process.execPath,
        [CLI_BIN_PATH, "replay", artPath, "--verify-hash", parsedOut.canonicalStateHash, "--json"],
        { encoding: "utf8" }
      );
      expect(replayArt.status).toBe(0);
      expect((JSON.parse(replayArt.stdout) as { readonly canonicalStateHash: string }).canonicalStateHash).toBe(
        parsedOut.canonicalStateHash
      );

      const tamperedArtPath = join(tempDir, "artifact-tampered.json");
      const artObj = JSON.parse(readFileSync(artPath, "utf8")) as { expectedCanonicalStateHash: string };
      artObj.expectedCanonicalStateHash = "f".repeat(64);
      writeFileSync(tamperedArtPath, JSON.stringify(artObj), "utf8");
      const tamperedRun = spawnSync(process.execPath, [CLI_BIN_PATH, "replay", tamperedArtPath, "--json"], {
        encoding: "utf8"
      });
      expect(tamperedRun.status).toBe(5);
      expect(tamperedRun.stdout).toBe("");

      // 3. Incompatible cross-engine snapshot rejects cleanly (Exit 5)
      const incompBundlePath = join(tempDir, "bundle-v050.json");
      const bundleObj = JSON.parse(readFileSync(bundlePath, "utf8")) as {
        checkpoints: Array<{ checkpointId: string; branchId: string; snapshot: { engineVersion: string } }>;
      };
      bundleObj.checkpoints[0]!.snapshot.engineVersion = "0.5.0";
      writeFileSync(incompBundlePath, JSON.stringify(bundleObj), "utf8");
      const incompRun = spawnSync(process.execPath, [CLI_BIN_PATH, "replay", incompBundlePath, "--json"], {
        encoding: "utf8"
      });
      expect(incompRun.status).toBe(5);

      // 4. Independent compare (2 files) + Fork & Compare mutation mode -> workspace bundle replay
      const expFast = JSON.parse(JSON.stringify(lab01)) as { metadata: { id: string }; termination: { maxVirtualTimeMs: number } };
      expFast.metadata.id = "exp-fast";
      expFast.termination.maxVirtualTimeMs = 300;
      const expFastPath = join(tempDir, "exp-fast.json");
      writeFileSync(expFastPath, JSON.stringify(expFast), "utf8");

      const cmpIndep = spawnSync(
        process.execPath,
        [CLI_BIN_PATH, "compare", expPath, expFastPath, "--json"],
        { encoding: "utf8" }
      );
      expect(cmpIndep.status).toBe(0);
      const cmpIndepObj = JSON.parse(cmpIndep.stdout) as {
        readonly comparisonKind: string;
        readonly lcaCheckpointId: null;
        readonly durationMismatchWarning: string | null;
      };
      expect(cmpIndepObj.comparisonKind).toBe("INDEPENDENT_EXPERIMENTS");
      expect(cmpIndepObj.lcaCheckpointId).toBeNull();
      expect(cmpIndepObj.durationMismatchWarning).toContain("durations differ");

      // Prepare mid-run bundle checkpoint via SDK session (trunk completes cleanly, ckpt pinned at step 8)
      const midBundlePath = join(tempDir, "mid-bundle.json");
      const prepSession = createSimulationSession(lab01);
      let ckptId: string;
      let trunkCompleteHash: string;
      try {
        prepSession.step(8);
        ckptId = prepSession.captureCheckpoint({ label: "Mid-run fork anchor", pinned: true }).checkpointId;
        trunkCompleteHash = prepSession.runToCompletion().canonicalStateHash;
        writeFileSync(midBundlePath, JSON.stringify(prepSession.exportWorkspaceBundle("2026-12-13T00:00:00.000Z")), "utf8");
      } finally {
        prepSession.dispose();
      }

      // Limit run --bundle-out still records aborted-limit branch & exits 3 cleanly
      const limitBundlePath = join(tempDir, "limit-bundle.json");
      const midRun = spawnSync(
        process.execPath,
        [CLI_BIN_PATH, "labs", "run", "01-healthy-three-tier", "--max-events", "10", "--bundle-out", limitBundlePath, "--quiet"],
        { encoding: "utf8" }
      );
      expect(midRun.status).toBe(3);

      const mutPath = join(tempDir, "mutations.json");
      writeFileSync(
        mutPath,
        JSON.stringify([{ kind: "UPDATE_NODE_CAPACITY", targetId: "db-1", maxConnections: 8, maxQueueDepth: 32 }]),
        "utf8"
      );
      const forkedBundlePath = join(tempDir, "forked-bundle.json");
      const cmpFork = spawnSync(
        process.execPath,
        [
          CLI_BIN_PATH,
          "compare",
          midBundlePath,
          "--fork-from",
          ckptId,
          "--mutations",
          mutPath,
          "--name",
          "scaled-db",
          "--bundle-out",
          forkedBundlePath,
          "--json"
        ],
        { encoding: "utf8" }
      );
      expect(cmpFork.status).toBe(0);
      const cmpForkObj = JSON.parse(cmpFork.stdout) as {
        readonly lcaCheckpointId: string;
        readonly branchA: { readonly branchId: string; readonly canonicalStateHash: string };
        readonly branchB: { readonly branchId: string; readonly canonicalStateHash: string };
      };
      expect(cmpForkObj.lcaCheckpointId).toBe(ckptId);
      expect(cmpForkObj.branchA.branchId).toBe("trunk");
      expect(cmpForkObj.branchA.canonicalStateHash).toBe(trunkCompleteHash);

      // Direct branch-to-branch comparison (Mode 2) on saved workspace bundle
      const cmpBranches = spawnSync(
        process.execPath,
        [
          CLI_BIN_PATH,
          "compare",
          forkedBundlePath,
          "--branch-a",
          "trunk",
          "--branch-b",
          cmpForkObj.branchB.branchId,
          "--window",
          "SHARED_HORIZON",
          "--json"
        ],
        { encoding: "utf8" }
      );
      expect(cmpBranches.status).toBe(0);
      expect((JSON.parse(cmpBranches.stdout) as { readonly windowMode: string }).windowMode).toBe("SHARED_HORIZON");

      // Replay saved branch via bundle + branch name AND replay from checkpoint
      const branchReplay = spawnSync(
        process.execPath,
        [CLI_BIN_PATH, "replay", forkedBundlePath, "--branch", cmpForkObj.branchB.branchId, "--json"],
        { encoding: "utf8" }
      );
      expect(branchReplay.status).toBe(0);
      expect((JSON.parse(branchReplay.stdout) as { readonly canonicalStateHash: string }).canonicalStateHash).toBe(
        cmpForkObj.branchB.canonicalStateHash
      );

      const ckptReplay = spawnSync(
        process.execPath,
        [CLI_BIN_PATH, "replay", midBundlePath, "--checkpoint", ckptId, "--verify-hash", trunkCompleteHash, "--json"],
        { encoding: "utf8" }
      );
      expect(ckptReplay.status).toBe(0);

      // Branched reproducibility artifact requires --bundle companion (Exit 5 without it, Exit 0 with it)
      const branchedArtPath = join(tempDir, "branched-art.json");
      const artRun = spawnSync(
        process.execPath,
        [
          CLI_BIN_PATH,
          "replay",
          forkedBundlePath,
          "--branch",
          cmpForkObj.branchB.branchId,
          "--artifact-out",
          branchedArtPath,
          "--quiet"
        ],
        { encoding: "utf8" }
      );
      expect(artRun.status).toBe(0);

      const missingCompanion = spawnSync(
        process.execPath,
        [CLI_BIN_PATH, "replay", branchedArtPath, "--json"],
        { encoding: "utf8" }
      );
      expect(missingCompanion.status).toBe(5);

      const withCompanion = spawnSync(
        process.execPath,
        [CLI_BIN_PATH, "replay", branchedArtPath, "--bundle", forkedBundlePath, "--json"],
        { encoding: "utf8" }
      );
      expect(withCompanion.status).toBe(0);
      expect((JSON.parse(withCompanion.stdout) as { readonly canonicalStateHash: string }).canonicalStateHash).toBe(
        cmpForkObj.branchB.canonicalStateHash
      );

      // Missing branch rejects cleanly with Exit 5
      const missingBranch = spawnSync(
        process.execPath,
        [CLI_BIN_PATH, "replay", forkedBundlePath, "--branch", "nonexistent-branch", "--json"],
        { encoding: "utf8" }
      );
      expect(missingBranch.status).toBe(5);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }, 20_000);

  it("handles real SIGINT, SIGTERM, and --wall-timeout-ms cleanly with Exit 4 and machine-readable JSON", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "paradox-cli-sig-"));
    try {
      const longExp = makeLongSlowExperiment();
      const longPath = join(tempDir, "long.json");
      writeFileSync(longPath, JSON.stringify(longExp), "utf8");

      const sigIntRes = await runSubprocessWithSignal(
        ["run", longPath, "--slice-events", "5", "--verbose", "--json"],
        "SIGINT"
      );
      expect(sigIntRes.code).toBe(4);
      const parsedInt = JSON.parse(sigIntRes.stdout) as {
        readonly complete: boolean;
        readonly termination: { readonly status: string; readonly deterministic: boolean };
      };
      expect(parsedInt.complete).toBe(false);
      expect(parsedInt.termination.status).toBe("ABORTED_USER_CANCEL");
      expect(parsedInt.termination.deterministic).toBe(false);

      const sigTermRes = await runSubprocessWithSignal(
        ["run", longPath, "--slice-events", "5", "--verbose", "--json"],
        "SIGTERM"
      );
      expect(sigTermRes.code).toBe(4);
      const parsedTerm = JSON.parse(sigTermRes.stdout) as {
        readonly complete: boolean;
        readonly termination: { readonly status: string };
      };
      expect(parsedTerm.complete).toBe(false);
      expect(parsedTerm.termination.status).toBe("ABORTED_USER_CANCEL");

      const wallOut = spawnSync(
        process.execPath,
        [CLI_BIN_PATH, "run", longPath, "--slice-events", "5", "--wall-timeout-ms", "15", "--json"],
        { encoding: "utf8" }
      );
      expect(wallOut.status).toBe(4);
      const parsedWall = JSON.parse(wallOut.stdout) as {
        readonly complete: boolean;
        readonly termination: { readonly status: string; readonly deterministic: boolean };
      };
      expect(parsedWall.complete).toBe(false);
      expect(parsedWall.termination.status).toBe("ABORTED_SAFETY_TIMEOUT");
      expect(parsedWall.termination.deterministic).toBe(false);

      const cmpWall = spawnSync(
        process.execPath,
        [CLI_BIN_PATH, "compare", longPath, longPath, "--slice-events", "5", "--wall-timeout-ms", "15", "--json"],
        { encoding: "utf8" }
      );
      expect(cmpWall.status).toBe(4);
      const cmpWallObj = JSON.parse(cmpWall.stdout) as {
        readonly baselineResult: { readonly termination: { readonly status: string } };
      };
      expect(cmpWallObj.baselineResult.termination.status).toBe("ABORTED_SAFETY_TIMEOUT");

      const cmpSigInt = await runSubprocessWithSignal(
        ["compare", longPath, longPath, "--slice-events", "5", "--verbose", "--json"],
        "SIGINT"
      );
      expect(cmpSigInt.code).toBe(4);
      expect(
        (JSON.parse(cmpSigInt.stdout) as { readonly baselineResult: { readonly termination: { readonly status: string } } })
          .baselineResult.termination.status
      ).toBe("ABORTED_USER_CANCEL");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }, 20_000);
});
