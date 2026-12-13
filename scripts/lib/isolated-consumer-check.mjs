import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export function verifyIsolatedConsumer({ repoRoot, zodTgz, sdkTgz, cliTgz = null }) {
  const consumerDir = mkdtempSync(join(tmpdir(), "paradox-isolated-consumer-"));
  const includeCli = cliTgz !== null;

  try {
    writeFileSync(
      join(consumerDir, "package.json"),
      JSON.stringify(
        {
          name: "paradox-offline-consumer-test",
          private: true,
          type: "module"
        },
        null,
        2
      )
    );

    const tarballs = [zodTgz, sdkTgz, ...(includeCli ? [cliTgz] : [])];
    execFileSync(
      "npm",
      ["install", "--offline", "--no-audit", "--no-fund", "--cache", join(consumerDir, ".npm-cache"), ...tarballs],
      {
        cwd: consumerDir,
        stdio: "pipe"
      }
    );

    // 1. Verify no private @paradox/* scope leaked and no duplicate bundled engine inside CLI
    if (existsSync(join(consumerDir, "node_modules/@paradox"))) {
      throw new Error("Private @paradox scope unexpectedly present inside consumer node_modules");
    }

    const installedSdkDir = join(consumerDir, "node_modules/@xyphercore/paradox");
    const hasSdkLicense = existsSync(join(installedSdkDir, "LICENSE"));
    const hasSdkNotice = existsSync(join(installedSdkDir, "NOTICE"));
    if (!hasSdkLicense || !hasSdkNotice) {
      throw new Error("Installed @xyphercore/paradox missing LICENSE or NOTICE");
    }

    let hasCliLicense = null;
    let hasCliNotice = null;
    let cliResolvedSdkPath = null;
    if (includeCli) {
      const installedCliDir = join(consumerDir, "node_modules/@xyphercore/paradox-cli");
      hasCliLicense = existsSync(join(installedCliDir, "LICENSE"));
      hasCliNotice = existsSync(join(installedCliDir, "NOTICE"));
      if (!hasCliLicense || !hasCliNotice) {
        throw new Error("Installed @xyphercore/paradox-cli missing LICENSE or NOTICE");
      }
      if (existsSync(join(installedCliDir, "node_modules/@xyphercore/paradox"))) {
        throw new Error("@xyphercore/paradox-cli nested a duplicate copy of @xyphercore/paradox");
      }
      const resolvedUrl = execFileSync(
        "node",
        ["--input-type=module", "-e", 'process.stdout.write(import.meta.resolve("@xyphercore/paradox"))'],
        { cwd: installedCliDir, encoding: "utf8" }
      ).trim();
      cliResolvedSdkPath = realpathSync(fileURLToPath(resolvedUrl));
      const expectedSdkEntry = realpathSync(join(installedSdkDir, "dist/index.js"));
      if (cliResolvedSdkPath !== expectedSdkEntry) {
        throw new Error(
          `Expected CLI dependency resolution to "${expectedSdkEntry}", got "${cliResolvedSdkPath}"`
        );
      }
    }

    // 2. Strict downstream TypeScript compilation WITH declaration emission (.d.ts)
    mkdirSync(join(consumerDir, "src"), { recursive: true });
    writeFileSync(
      join(consumerDir, "tsconfig.json"),
      JSON.stringify(
        {
          compilerOptions: {
            target: "ES2022",
            module: "ESNext",
            moduleResolution: "Bundler",
            strict: true,
            exactOptionalPropertyTypes: true,
            noUncheckedIndexedAccess: true,
            declaration: true,
            outDir: "dist",
            rootDir: "src",
            lib: ["ES2022"],
            types: []
          },
          include: ["src/**/*.ts"]
        },
        null,
        2
      )
    );

    writeFileSync(
      join(consumerDir, "src/consumer.ts"),
      `import {
  BATCH_SCHEMA_VERSION,
  SDK_VERSION,
  compareIndependentExperiments,
  createExperimentBuilder,
  createSimulationSession,
  evaluateAssertions,
  runBatch,
  runExperimentAsync,
  type AssertionReport,
  type BatchReportV1,
  type SdkBranchComparisonReport,
  type SdkRunResultV1
} from "@xyphercore/paradox";
import { listLabs, runLab, runLabBatchAsync } from "@xyphercore/paradox/labs";

export function buildSampleExperiment() {
  return createExperimentBuilder({ name: "Isolated Consumer Exp", seed: 11 })
    .withTermination({ maxVirtualTimeMs: 400, stopWhenIdle: true })
    .addNode({
      id: "c",
      kind: "client",
      label: "Client",
      position: { x: 0, y: 0 },
      config: { targetId: "app", arrivalPattern: "finite_batch", rateRps: 20, maxRequests: 4, requestTimeoutMs: 150, readRatio: 1 }
    })
    .addNode({
      id: "app",
      kind: "app_server",
      label: "App",
      position: { x: 100, y: 0 },
      config: { serviceTimeMs: 2, maxConcurrency: 4, maxQueueDepth: 8 }
    })
    .addLink({
      id: "l-c-app",
      sourceId: "c",
      targetId: "app",
      forward: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
      reverse: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
    })
    .build();
}

export async function runFullSdkConsumerCheck(): Promise<{
  sdkVersion: string;
  engineVersion: string;
  labCount: number;
  customComplete: boolean;
  customHash: string;
  labHash: string;
  branchDelta: number;
  independentMatchedDurations: boolean;
  batchDigest: string;
  labBatchDigest: string;
  assertionPass: boolean;
  runResult: SdkRunResultV1;
  branchReport: SdkBranchComparisonReport;
  batchReport: BatchReportV1;
  assertionReport: AssertionReport;
}> {
  const exp = buildSampleExperiment();
  const asyncOut = await runExperimentAsync(exp, { maxSliceEvents: 4 });
  const labOut = runLab("01-healthy-three-tier");

  const session = createSimulationSession(exp);
  let branchReport: SdkBranchComparisonReport;
  try {
    session.step(3);
    const ckpt = session.captureCheckpoint({ label: "fork-pt", createdAtIso: "2026-01-01T00:00:00.000Z" });
    session.runToCompletion();
    const fork = session.forkBranch({
      fromCheckpointId: ckpt.checkpointId,
      name: "slower-app",
      mutations: [{ kind: "UPDATE_NODE_CAPACITY", targetId: "app", maxConcurrency: 1 }],
      nowIso: "2026-01-01T00:00:01.000Z"
    });
    session.runToCompletion();
    branchReport = session.compareBranches({ branchIdA: "trunk", branchIdB: fork.branch.branchId });
  } finally {
    session.dispose();
  }

  const indCmp = compareIndependentExperiments({ baseline: exp, candidate: exp });
  const assertionReport = evaluateAssertions(asyncOut, [
    { id: "completed-cleanly", target: { kind: "RUN_STATUS" }, when: { op: "eq", value: "COMPLETED_BY_CONDITION" } },
    { id: "requests-done", target: { kind: "METRIC", metric: "completedRequests" }, when: { op: "eq", value: 4 } }
  ]);

  const batchReport = runBatch({
    batchSchemaVersion: BATCH_SCHEMA_VERSION,
    name: "consumer-batch",
    source: { kind: "EXPERIMENT", experiment: exp },
    seedSpec: { mode: "LIST", seeds: [1, 2] },
    assertions: [{ id: "ok", target: { kind: "RUN_STATUS" }, when: { op: "eq", value: "COMPLETED_BY_CONDITION" } }]
  });

  const labBatchReport = await runLabBatchAsync({
    batchSchemaVersion: BATCH_SCHEMA_VERSION,
    name: "consumer-lab-batch",
    source: { kind: "LAB", labId: "20-cons-healthy-consensus" },
    seedSpec: { mode: "LIST", seeds: [11, 12] },
    runLimits: { maxVirtualTimeMs: 1_500 },
    assertions: [{ id: "safe", target: { kind: "CONSENSUS_INVARIANT", clusterId: "raft-cluster-1", check: "ZERO_VIOLATIONS" } }]
  });

  return {
    sdkVersion: SDK_VERSION,
    engineVersion: asyncOut.engineVersion,
    labCount: listLabs().length,
    customComplete: asyncOut.complete,
    customHash: asyncOut.canonicalStateHash,
    labHash: labOut.canonicalStateHash,
    branchDelta: branchReport.deltas.completedRequestsDelta,
    independentMatchedDurations: indCmp.durationsMatch,
    batchDigest: batchReport.batchDigest,
    labBatchDigest: labBatchReport.batchDigest,
    assertionPass: assertionReport.allPassed && batchReport.overallAssertionsPassed && labBatchReport.overallAssertionsPassed,
    runResult: asyncOut,
    branchReport,
    batchReport,
    assertionReport
  };
}
`
    );

    execFileSync(join(repoRoot, "node_modules/.bin/tsc"), ["-p", join(consumerDir, "tsconfig.json")], {
      cwd: consumerDir,
      stdio: "pipe"
    });

    if (!existsSync(join(consumerDir, "dist/consumer.d.ts")) || !existsSync(join(consumerDir, "dist/consumer.js"))) {
      throw new Error("Downstream consumer TypeScript failed to emit dist/consumer.d.ts and dist/consumer.js");
    }

    const cliImportCheck = includeCli
      ? `import { CLI_VERSION, EXIT_CODES } from "@xyphercore/paradox-cli";\n`
      : "";
    writeFileSync(
      join(consumerDir, "run-consumer.mjs"),
      `${cliImportCheck}import { buildSampleExperiment, runFullSdkConsumerCheck } from "./dist/consumer.js";
const summary = await runFullSdkConsumerCheck();
const exp = buildSampleExperiment();
console.log(JSON.stringify({
  sdkVersion: summary.sdkVersion,
  engineVersion: summary.engineVersion,
  labCount: summary.labCount,
  customComplete: summary.customComplete,
  customHash: summary.customHash,
  labHash: summary.labHash,
  independentMatchedDurations: summary.independentMatchedDurations,
  batchDigest: summary.batchDigest,
  labBatchDigest: summary.labBatchDigest,
  assertionPass: summary.assertionPass,
  ${includeCli ? "cliVersion: CLI_VERSION, cliSuccessCode: EXIT_CODES.SUCCESS," : ""}
  expJson: exp
}));
`
    );

    const runtimeOut = JSON.parse(
      execFileSync("node", [join(consumerDir, "run-consumer.mjs")], { cwd: consumerDir, encoding: "utf8" }).trim()
    );
    if (!runtimeOut.assertionPass || !runtimeOut.customComplete || runtimeOut.labCount !== 29) {
      throw new Error(`Consumer runtime assertions failed: ${JSON.stringify(runtimeOut)}`);
    }

    // 3. Test installed CLI binary outside the monorepo (when @xyphercore/paradox-cli is installed)
    let cliCheck = null;
    if (includeCli) {
      const binExec = join(consumerDir, "node_modules/.bin/paradox");
      if (!existsSync(binExec)) {
        throw new Error(`Missing installed CLI executable link: ${binExec}`);
      }

      const expFile = join(consumerDir, "exp.json");
      const passAssertFile = join(consumerDir, "assert-pass.json");
      const failAssertFile = join(consumerDir, "assert-fail.json");
      const batchSpecFile = join(consumerDir, "batch.json");
      writeFileSync(expFile, JSON.stringify(runtimeOut.expJson, null, 2));
      writeFileSync(
        passAssertFile,
        JSON.stringify([{ id: "ok", target: { kind: "METRIC", metric: "completedRequests" }, when: { op: "eq", value: 4 } }])
      );
      writeFileSync(
        failAssertFile,
        JSON.stringify([{ id: "nope", target: { kind: "METRIC", metric: "completedRequests" }, when: { op: "gt", value: 999 } }])
      );
      writeFileSync(
        batchSpecFile,
        JSON.stringify({
          batchSchemaVersion: "1.0.0",
          name: "consumer-batch",
          source: { kind: "EXPERIMENT_FILE", path: "./exp.json" },
          seedSpec: { mode: "LIST", seeds: [1, 2] },
          assertions: [{ id: "ok", target: { kind: "RUN_STATUS" }, when: { op: "eq", value: "COMPLETED_BY_CONDITION" } }]
        })
      );

      const verRes = spawnSync(binExec, ["--version", "--json"], { cwd: consumerDir, encoding: "utf8" });
      if (verRes.status !== 0) {
        throw new Error(`Installed paradox --version failed (${String(verRes.status)}): ${verRes.stderr}`);
      }

      const runRes = spawnSync(binExec, ["run", "exp.json", "--assert", "assert-pass.json", "--json", "--quiet"], {
        cwd: consumerDir,
        encoding: "utf8"
      });
      if (runRes.status !== 0) {
        throw new Error(`Installed paradox run failed (${String(runRes.status)}): ${runRes.stderr}`);
      }
      const cliRunJson = JSON.parse(runRes.stdout);
      if (cliRunJson.canonicalStateHash !== runtimeOut.customHash) {
        throw new Error(
          `Canonical hash mismatch between installed CLI (${cliRunJson.canonicalStateHash}) and SDK (${runtimeOut.customHash})`
        );
      }

      const failRes = spawnSync(binExec, ["run", "exp.json", "--assert", "assert-fail.json", "--json", "--quiet"], {
        cwd: consumerDir,
        encoding: "utf8"
      });
      if (failRes.status !== 2) {
        throw new Error(`Expected CLI fail-closed Exit 2, got ${String(failRes.status)}`);
      }

      const batchRes = spawnSync(binExec, ["batch", "batch.json", "--json", "--quiet"], {
        cwd: consumerDir,
        encoding: "utf8"
      });
      if (batchRes.status !== 0) {
        throw new Error(`Installed paradox batch failed (${String(batchRes.status)}): ${batchRes.stderr}`);
      }
      const cliBatchJson = JSON.parse(batchRes.stdout);
      if (cliBatchJson.batchDigest !== runtimeOut.batchDigest) {
        throw new Error(
          `Batch digest mismatch between installed CLI (${cliBatchJson.batchDigest}) and SDK (${runtimeOut.batchDigest})`
        );
      }

      cliCheck = {
        cliVersionJson: JSON.parse(verRes.stdout),
        cliResolvedSdkPath,
        cliRunHashMatchesSdk: true,
        cliBatchDigestMatchesSdk: true,
        cliFailClosedExitCode: failRes.status
      };
    }

    const consumerRuntimeSummary = {
      sdkVersion: runtimeOut.sdkVersion,
      engineVersion: runtimeOut.engineVersion,
      labCount: runtimeOut.labCount,
      customComplete: runtimeOut.customComplete,
      customHash: runtimeOut.customHash,
      labHash: runtimeOut.labHash,
      independentMatchedDurations: runtimeOut.independentMatchedDurations,
      batchDigest: runtimeOut.batchDigest,
      labBatchDigest: runtimeOut.labBatchDigest,
      assertionPass: runtimeOut.assertionPass
    };

    const sdkPkgCheck = readFileSync(join(installedSdkDir, "package.json"), "utf8");
    const sdkParsedManifest = JSON.parse(sdkPkgCheck);
    if (sdkParsedManifest.private !== undefined) {
      throw new Error("Installed @xyphercore/paradox package.json must omit private:true");
    }

    return {
      downstreamDtsEmitted: true,
      hasSdkLicense,
      hasSdkNotice,
      ...(includeCli ? { hasCliLicense, hasCliNotice } : {}),
      consumerRuntimeSummary,
      ...(cliCheck ? { cliCheck } : {})
    };
  } finally {
    rmSync(consumerDir, { recursive: true, force: true });
  }
}
