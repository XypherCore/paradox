import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createSimulationSession, type SdkRunResultV1 } from "@paradox/sdk";
import { getLab, runLab, runLabAsync } from "@paradox/sdk/labs";

const CLI_BIN_PATH = new URL("../dist/bin.js", import.meta.url).pathname;

function runCliJson<T>(args: readonly string[]): { readonly status: number | null; readonly data: T; readonly stderr: string } {
  const res = spawnSync(process.execPath, [CLI_BIN_PATH, ...args], {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024
  });
  const data = (res.stdout.trim().length > 0 ? JSON.parse(res.stdout) : null) as T;
  return { status: res.status, data, stderr: res.stderr };
}

describe("@paradox/cli & @paradox/sdk cross-runtime parity (P6.5)", () => {
  it("matches CLI subprocess outputs bit-for-bit with SDK sync and async execution across schema eras", async () => {
    const sampleLabIds = [
      "lab-01-healthy-three-tier",
      "lab-03-node-crash-failover",
      "lab-06-repl-async-stale-reads",
      "lab-11-repl-counterfactual-divergence",
      "lab-12-resil-queue-backpressure",
      "lab-17-resil-disk-failure-durability",
      "20-cons-healthy-consensus",
      "27-cons-prior-term-commit-trap",
      "29-cons-counterfactual-comparison"
    ] as const;

    for (const labId of sampleLabIds) {
      const sdkSync = runLab(labId);
      const sdkAsync = await runLabAsync(labId, { maxSliceEvents: 29, maxSliceWallMs: 2 });
      const cli = runCliJson<SdkRunResultV1>(["labs", "run", labId, "--json", "--quiet"]);

      expect(cli.status).toBe(0);
      expect(cli.data.canonicalStateHash).toBe(sdkSync.canonicalStateHash);
      expect(cli.data.canonicalStateHash).toBe(sdkAsync.canonicalStateHash);
      expect(cli.data.traceDigest.digest).toBe(sdkSync.traceDigest.digest);
      expect(cli.data.termination.status).toBe(sdkSync.termination.status);
      expect(cli.data.termination.virtualTimeUs).toBe(sdkSync.termination.virtualTimeUs);
      expect(cli.data.termination.eventsProcessed).toBe(sdkSync.termination.eventsProcessed);
      expect(cli.data.metrics.generatedRequests).toBe(sdkSync.metrics.generatedRequests);
      expect(cli.data.metrics.completedRequests).toBe(sdkSync.metrics.completedRequests);
      expect(cli.data.metrics.failedRequests).toBe(sdkSync.metrics.failedRequests);
      expect(cli.data.consensusReports.length).toBe(sdkSync.consensusReports.length);
      for (let i = 0; i < sdkSync.consensusReports.length; i += 1) {
        expect(cli.data.consensusReports[i]!.invariantReport.violationCount).toBe(
          sdkSync.consensusReports[i]!.invariantReport.violationCount
        );
      }
    }
  }, 45_000);

  it("preserves live-command reproducibility across SDK export and CLI replay", () => {
    const dir = mkdtempSync(join(tmpdir(), "paradox-cli-repro-parity-"));
    try {
      const lab = getLab("20-cons-healthy-consensus")!;
      expect(lab).toBeDefined();
      const session = createSimulationSession(lab.definition);
      let expectedResult: SdkRunResultV1;
      let artifactJson: string;
      try {
        session.step(15);
        session.injectFault({ type: "LINK_DISCONNECT", targetId: "link-raft-1-raft-2", direction: "BOTH" });
        expectedResult = session.runToCompletion();
        artifactJson = JSON.stringify(session.exportReproducibilityArtifact());
      } finally {
        session.dispose();
      }

      const artifactPath = join(dir, "live-fault.artifact.json");
      writeFileSync(artifactPath, artifactJson, "utf8");

      const replayed = runCliJson<SdkRunResultV1>([
        "replay",
        artifactPath,
        "--verify-hash",
        expectedResult.canonicalStateHash,
        "--json",
        "--quiet"
      ]);
      expect(replayed.status).toBe(0);
      expect(replayed.data.canonicalStateHash).toBe(expectedResult.canonicalStateHash);
      expect(replayed.data.traceDigest.digest).toBe(expectedResult.traceDigest.digest);
      expect(replayed.data.termination.eventsProcessed).toBe(expectedResult.termination.eventsProcessed);

      const mismatch = runCliJson<SdkRunResultV1>([
        "replay",
        artifactPath,
        "--verify-hash",
        "0000000000000000000000000000000000000000000000000000000000000000",
        "--json",
        "--quiet"
      ]);
      expect(mismatch.status).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);
});
