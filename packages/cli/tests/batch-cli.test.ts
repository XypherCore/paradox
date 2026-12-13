import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  BATCH_LIMIT_CEILINGS,
  createExperimentBuilder,
  type BatchReportV1
} from "@paradox/sdk";
import { getLab } from "@paradox/sdk/labs";

const CLI_BIN_PATH = new URL("../dist/bin.js", import.meta.url).pathname;
const CI_GATE_SCRIPT = new URL("../../../examples/ci-gate/ci-gate.mjs", import.meta.url).pathname;

function makeSlowExperimentForSignal() {
  return createExperimentBuilder({
    id: "cli-batch-sigint",
    name: "Batch Signal Test",
    seed: "batch-sig"
  })
    .withTermination({ maxVirtualTimeMs: 300_000, stopWhenIdle: true })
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
        writeLatencyMs: 5,
        maxConnections: 16,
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

describe("@paradox/cli P6.3 --assert, paradox batch, CI gates & exit precedence", () => {
  it("supports --assert and --fail-on-not-applicable across labs run, run, replay, and compare", () => {
    const dir = mkdtempSync(join(tmpdir(), "paradox-cli-assert-"));
    try {
      const lab1 = structuredClone(getLab("lab-01-healthy-three-tier")!.definition);
      const expPath = join(dir, "exp.json");
      writeFileSync(
        expPath,
        JSON.stringify({
          ...lab1,
          termination: { ...lab1.termination, maxVirtualTimeMs: 1_200 }
        }),
        "utf8"
      );

      const passAssertPath = join(dir, "pass.json");
      writeFileSync(
        passAssertPath,
        JSON.stringify({
          assertions: [
            { id: "ok-status", target: { kind: "RUN_STATUS" }, when: { op: "eq", value: "COMPLETED_BY_CONDITION" } },
            { id: "ok-completed", target: { kind: "METRIC", metric: "completedRequests" }, when: { op: "gt", value: 0 } }
          ]
        }),
        "utf8"
      );

      // 1. run --assert pass -> Exit 0
      const runPass = spawnSync(
        process.execPath,
        [CLI_BIN_PATH, "run", expPath, "--assert", passAssertPath, "--json", "--quiet"],
        { encoding: "utf8" }
      );
      expect(runPass.status).toBe(0);
      const runPassJson = JSON.parse(runPass.stdout) as { assertions: { allPassed: boolean } };
      expect(runPassJson.assertions.allPassed).toBe(true);

      // 2. strict NOT_APPLICABLE -> Exit 2; --fail-on-not-applicable false -> Exit 0
      const naAssertPath = join(dir, "na.json");
      writeFileSync(
        naAssertPath,
        JSON.stringify([{ id: "no-repl", target: { kind: "REPLICATION_INVARIANT", check: "ZERO_VIOLATIONS" } }]),
        "utf8"
      );
      const naStrict = spawnSync(
        process.execPath,
        [CLI_BIN_PATH, "labs", "run", "lab-01-healthy-three-tier", "--max-time-ms", "600", "--assert", naAssertPath, "--json", "--quiet"],
        { encoding: "utf8" }
      );
      expect(naStrict.status).toBe(2);

      const naOptOut = spawnSync(
        process.execPath,
        [
          CLI_BIN_PATH,
          "labs",
          "run",
          "lab-01-healthy-three-tier",
          "--max-time-ms",
          "600",
          "--assert",
          naAssertPath,
          "--fail-on-not-applicable",
          "false",
          "--json",
          "--quiet"
        ],
        { encoding: "utf8" }
      );
      expect(naOptOut.status).toBe(0);

      // 3. intentional ABORTED_LIMIT_EXCEEDED + RUN_STATUS assertion -> Exit 0; mixed failing assertion -> Exit 3 (3 > 2)
      const expectLimitPath = join(dir, "expect-limit.json");
      writeFileSync(
        expectLimitPath,
        JSON.stringify([{ id: "hit-limit", target: { kind: "RUN_STATUS" }, when: { op: "eq", value: "ABORTED_LIMIT_EXCEEDED" } }]),
        "utf8"
      );
      const limitPass = spawnSync(
        process.execPath,
        [CLI_BIN_PATH, "run", expPath, "--max-events", "5", "--assert", expectLimitPath, "--json", "--quiet"],
        { encoding: "utf8" }
      );
      expect(limitPass.status).toBe(0);

      const failMixedPath = join(dir, "fail-mixed.json");
      writeFileSync(
        failMixedPath,
        JSON.stringify([{ id: "high-completed", target: { kind: "METRIC", metric: "completedRequests" }, when: { op: "gt", value: 999_999 } }]),
        "utf8"
      );
      const limitPlusFail = spawnSync(
        process.execPath,
        [CLI_BIN_PATH, "run", expPath, "--max-events", "5", "--assert", failMixedPath, "--json", "--quiet"],
        { encoding: "utf8" }
      );
      expect(limitPlusFail.status).toBe(3);

      // 4. replay artifact and workspace bundle with --assert
      const artifactPath = join(dir, "artifact.json");
      const bundlePath = join(dir, "bundle.json");
      const genArt = spawnSync(
        process.execPath,
        [CLI_BIN_PATH, "run", expPath, "--artifact-out", artifactPath, "--bundle-out", bundlePath, "--quiet"],
        { encoding: "utf8" }
      );
      expect(genArt.status).toBe(0);

      const replayAssert = spawnSync(
        process.execPath,
        [CLI_BIN_PATH, "replay", artifactPath, "--assert", passAssertPath, "--json", "--quiet"],
        { encoding: "utf8" }
      );
      expect(replayAssert.status).toBe(0);
      expect((JSON.parse(replayAssert.stdout) as { assertions: { allPassed: boolean } }).assertions.allPassed).toBe(true);

      const replayBundleAssert = spawnSync(
        process.execPath,
        [CLI_BIN_PATH, "replay", bundlePath, "--assert", passAssertPath, "--json", "--quiet"],
        { encoding: "utf8" }
      );
      expect(replayBundleAssert.status).toBe(0);
      expect(
        (JSON.parse(replayBundleAssert.stdout) as { assertions: { allPassed: boolean } }).assertions.allPassed
      ).toBe(true);

      // 5. compare with --assert
      const cmpPassPath = join(dir, "cmp-pass.json");
      writeFileSync(
        cmpPassPath,
        JSON.stringify([
          { id: "zero-delta", target: { kind: "COMPARE_DELTA", metric: "completedRequestsDelta" }, when: { op: "eq", value: 0 } }
        ]),
        "utf8"
      );
      const cmpFailPath = join(dir, "cmp-fail.json");
      writeFileSync(
        cmpFailPath,
        JSON.stringify([
          { id: "impossible-delta", target: { kind: "COMPARE_DELTA", metric: "completedRequestsDelta" }, when: { op: "gt", value: 100 } }
        ]),
        "utf8"
      );
      const cmpPass = spawnSync(
        process.execPath,
        [CLI_BIN_PATH, "compare", expPath, expPath, "--assert", cmpPassPath, "--json", "--quiet"],
        { encoding: "utf8" }
      );
      expect(cmpPass.status).toBe(0);
      expect((JSON.parse(cmpPass.stdout) as { assertions: { allPassed: boolean } }).assertions.allPassed).toBe(true);

      const cmpFail = spawnSync(
        process.execPath,
        [CLI_BIN_PATH, "compare", expPath, expPath, "--assert", cmpFailPath, "--json", "--quiet"],
        { encoding: "utf8" }
      );
      expect(cmpFail.status).toBe(2);

      // 6. Conflicting stdin "-" + "--assert -" -> Exit 5
      const conflictStdin = spawnSync(
        process.execPath,
        [CLI_BIN_PATH, "run", "-", "--assert", "-"],
        { input: "{}", encoding: "utf8" }
      );
      expect(conflictStdin.status).toBe(5);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);

  it("executes paradox batch from files & stdin, enforces byte/budget caps, resolves EXPERIMENT_FILE, and passes examples/ci-gate", () => {
    const dir = mkdtempSync(join(tmpdir(), "paradox-cli-batch-"));
    try {
      const lab1 = structuredClone(getLab("lab-01-healthy-three-tier")!.definition);
      const expPath = join(dir, "base-exp.json");
      writeFileSync(
        expPath,
        JSON.stringify({
          ...lab1,
          termination: { ...lab1.termination, maxVirtualTimeMs: 1_000 }
        }),
        "utf8"
      );

      const relSpecPath = join(dir, "rel-batch.json");
      const outReportPath = join(dir, "batch-report.json");
      writeFileSync(
        relSpecPath,
        JSON.stringify({
          batchSchemaVersion: "1.0.0",
          name: "relative-file-sweep",
          source: { kind: "EXPERIMENT_FILE", path: "./base-exp.json" },
          seedSpec: { mode: "LIST", seeds: [1, 2] },
          sweepAxes: [{ kind: "NODE_WORKLOAD_RPS", nodeId: "client-1", values: [25, 50] }],
          assertions: [
            { id: "completed", target: { kind: "METRIC", metric: "completedRequests" }, when: { op: "gt", value: 0 } }
          ]
        }),
        "utf8"
      );

      const okRes = spawnSync(
        process.execPath,
        [CLI_BIN_PATH, "batch", relSpecPath, "--out", outReportPath, "--json", "--quiet"],
        { encoding: "utf8" }
      );
      expect(okRes.status).toBe(0);
      const written = JSON.parse(readFileSync(outReportPath, "utf8")) as BatchReportV1;
      expect(written.completedRunCount).toBe(4);
      expect(written.overallAssertionsPassed).toBe(true);

      // Piped batch spec via stdin "-"
      const stdinBatch = spawnSync(
        process.execPath,
        [CLI_BIN_PATH, "batch", "-", "--json", "--quiet"],
        {
          input: JSON.stringify({
            batchSchemaVersion: "1.0.0",
            name: "stdin-lab-batch",
            source: { kind: "LAB", labId: "lab-01-healthy-three-tier" },
            seedSpec: { mode: "LIST", seeds: [1, 2] },
            runLimits: { maxVirtualTimeMs: 800 }
          }),
          encoding: "utf8"
        }
      );
      expect(stdinBatch.status).toBe(0);
      expect((JSON.parse(stdinBatch.stdout) as BatchReportV1).completedRunCount).toBe(2);

      // Budget exhaustion -> Exit 3 (overrides Exit 2)
      const budgetSpecPath = join(dir, "budget-batch.json");
      writeFileSync(
        budgetSpecPath,
        JSON.stringify({
          batchSchemaVersion: "1.0.0",
          name: "budget-limit-batch",
          source: { kind: "EXPERIMENT_FILE", path: "./base-exp.json" },
          seedSpec: { mode: "RANGE", startSeed: 1, count: 6, step: 1 },
          runLimits: { maxTotalEventsPerBatch: 120 },
          aggregateAssertions: [
            {
              id: "need-all",
              scope: "ALL_RUNS",
              target: { kind: "RUN_STATUS" },
              comparator: { op: "eq", value: "COMPLETED_BY_CONDITION" },
              minCompletedRunsFraction: 1
            }
          ]
        }),
        "utf8"
      );
      const budgetRes = spawnSync(
        process.execPath,
        [CLI_BIN_PATH, "batch", budgetSpecPath, "--json", "--quiet"],
        { encoding: "utf8" }
      );
      expect(budgetRes.status).toBe(3);

      // Streaming > 1 MiB batch spec -> Exit 5
      const tooBigPath = join(dir, "oversize-batch.json");
      writeFileSync(
        tooBigPath,
        JSON.stringify({
          batchSchemaVersion: "1.0.0",
          name: "oversized",
          description: "A".repeat(BATCH_LIMIT_CEILINGS.maxBatchSweepSpecBytes + 1024),
          source: { kind: "LAB", labId: "lab-01-healthy-three-tier" },
          seedSpec: { mode: "LIST", seeds: [1] }
        }),
        "utf8"
      );
      const bigRes = spawnSync(
        process.execPath,
        [CLI_BIN_PATH, "batch", tooBigPath, "--json"],
        { encoding: "utf8" }
      );
      expect(bigRes.status).toBe(5);

      // Real CI gate example script runs cleanly end-to-end
      const gateRun = spawnSync(process.execPath, [CI_GATE_SCRIPT], { encoding: "utf8" });
      expect(gateRun.status).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it("handles real SIGINT cancellation during paradox batch subprocess cleanly with Exit 4", async () => {
    const dir = mkdtempSync(join(tmpdir(), "paradox-cli-batch-sig-"));
    try {
      const slowExpPath = join(dir, "slow.json");
      writeFileSync(slowExpPath, JSON.stringify(makeSlowExperimentForSignal()), "utf8");
      const slowBatchPath = join(dir, "slow-batch.json");
      writeFileSync(
        slowBatchPath,
        JSON.stringify({
          batchSchemaVersion: "1.0.0",
          name: "slow-signal-batch",
          source: { kind: "EXPERIMENT_FILE", path: "./slow.json" },
          seedSpec: { mode: "RANGE", startSeed: 1, count: 16, step: 1 }
        }),
        "utf8"
      );

      const child = spawn(
        process.execPath,
        [CLI_BIN_PATH, "batch", slowBatchPath, "--slice-events", "500", "--verbose", "--json"],
        { stdio: ["ignore", "pipe", "pipe"] }
      );

      let stdout = "";
      let sentSignal = false;
      child.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString("utf8");
      });
      child.stderr.on("data", (chunk: Buffer) => {
        const text = chunk.toString("utf8");
        if (!sentSignal && text.includes("Starting sequential batch")) {
          sentSignal = true;
          child.kill("SIGINT");
        }
      });

      const exitCode = await new Promise<number | null>((resolve, reject) => {
        child.on("error", reject);
        child.on("close", resolve);
      });

      expect(exitCode).toBe(4);
      const parsed = JSON.parse(stdout) as BatchReportV1;
      expect(parsed.status).toBe("CANCELLED");
      expect(parsed.deterministic).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);
});
