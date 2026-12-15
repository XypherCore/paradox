#!/usr/bin/env node
// Studio <-> SDK <-> CLI WorkspaceBundleV2 portability example.
// Captures a Studio-compatible WorkspaceBundleV2 in SDK, validates & forks via CLI, and reloads into SDK cleanly.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process, { stdout } from "node:process";
import { fileURLToPath } from "node:url";
import {
  createSimulationSession,
  parseWorkspaceBundleJson
} from "../packages/sdk/dist/index.js";
import { getLab } from "../packages/sdk/dist/labs.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");
const cliBinPath = path.join(repoRoot, "packages/cli/dist/bin.js");
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "paradox-example-interop-"));

try {
  // 1. Export a Studio-compatible WorkspaceBundleV2 (with mid-run checkpoint + paused/completed trunk)
  const lab = getLab("lab-12-resil-queue-backpressure");
  assert.ok(lab);

  const exportSession = createSimulationSession(lab.definition);
  let baseBundle;
  let baseCheckpointId;
  try {
    exportSession.step(25);
    const ckpt = exportSession.captureCheckpoint({ label: "Studio Fork Anchor", pinned: true });
    baseCheckpointId = ckpt.checkpointId;
    exportSession.runToCompletion();
    baseBundle = exportSession.exportWorkspaceBundle("2026-12-15T00:00:00.000Z");
  } finally {
    exportSession.dispose();
  }

  const bundleInPath = path.join(tmpDir, "studio-export.bundle.json");
  const mutationsPath = path.join(tmpDir, "mutations.json");
  const bundleOutPath = path.join(tmpDir, "cli-forked.bundle.json");
  fs.writeFileSync(bundleInPath, JSON.stringify(baseBundle, null, 2), "utf8");
  fs.writeFileSync(
    mutationsPath,
    JSON.stringify([
      {
        kind: "UPDATE_QUEUE_CONFIG",
        targetId: "mq-1",
        maxQueueDepth: 24,
        maxInFlightDeliveries: 6
      }
    ]),
    "utf8"
  );

  // 2. Validate bundle metadata via CLI (bounded JSON summary)
  const valRes = spawnSync(
    process.execPath,
    [cliBinPath, "validate", bundleInPath, "--kind", "bundle", "--json", "--quiet"],
    { encoding: "utf8" }
  );
  assert.equal(valRes.status, 0, valRes.stderr);
  const valSummary = JSON.parse(valRes.stdout);
  assert.equal(valSummary.valid, true);
  assert.equal(valSummary.kind, "bundle");

  // 3. Fork, run counterfactual, compare, and save updated WorkspaceBundleV2 via CLI
  const cmpRes = spawnSync(
    process.execPath,
    [
      cliBinPath,
      "compare",
      bundleInPath,
      "--fork-from",
      baseCheckpointId,
      "--name",
      "expanded-mq-consumer-slots",
      "--mutations",
      mutationsPath,
      "--bundle-out",
      bundleOutPath,
      "--json",
      "--quiet"
    ],
    { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 }
  );
  assert.equal(cmpRes.status, 0, cmpRes.stderr);
  const cliCompareReport = JSON.parse(cmpRes.stdout);
  assert.equal(cliCompareReport.lcaCheckpointId, baseCheckpointId);

  // 4. Re-import updated WorkspaceBundleV2 cleanly back into SDK / Studio-compatible session
  const updatedValidation = parseWorkspaceBundleJson(fs.readFileSync(bundleOutPath, "utf8"));
  assert.equal(updatedValidation.valid, true);
  assert.ok(updatedValidation.bundle);

  const importSession = createSimulationSession(updatedValidation.bundle.baseExperiment);
  try {
    importSession.loadWorkspaceBundle(updatedValidation.bundle, cliCompareReport.branchB.branchId);
    // Bundle restores child branch at its fork checkpoint (PAUSED) with completed outcomeSummary preserved on branch metadata.
    assert.equal(importSession.getState(), "PAUSED");
    const resumedChild = importSession.runToCompletion();
    assert.equal(resumedChild.canonicalStateHash, cliCompareReport.branchB.canonicalStateHash);
    assert.equal(resumedChild.reproducibility.branchAncestry?.forkCheckpointId, baseCheckpointId);

    stdout.write(
      `${JSON.stringify(
        {
          example: "09-studio-cli-portability",
          validatedSchemaVersion: valSummary.schemaVersion,
          forkedBranchId: cliCompareReport.branchB.branchId,
          lcaCheckpointId: cliCompareReport.lcaCheckpointId,
          reloadedHashMatched: resumedChild.canonicalStateHash === cliCompareReport.branchB.canonicalStateHash
        },
        null,
        2
      )}\n`
    );
  } finally {
    importSession.dispose();
  }
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
