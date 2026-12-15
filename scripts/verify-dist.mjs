import { existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { stdout } from "node:process";
import { fileURLToPath } from "node:url";
import {
  assertSourceWorkspaceManifestsClean,
  packStagedArtifacts,
  stageCliDist,
  stageSdkDist
} from "./lib/dist-staging.mjs";
import { verifyIsolatedConsumer } from "./lib/isolated-consumer-check.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, "..");

const stageRoot = join(repoRoot, ".dist-staging/full-verify");
const sdkStageDir = join(stageRoot, "sdk");
const cliStageDir = join(stageRoot, "cli");
const tarballsDir = join(stageRoot, "tarballs");

function auditStudioDistBundles() {
  const assetsDir = join(repoRoot, "packages/studio/dist/assets");
  if (!existsSync(assetsDir)) {
    return { present: false, assets: [] };
  }
  const assets = [];
  for (const name of readdirSync(assetsDir).sort()) {
    const full = join(assetsDir, name);
    if (name.endsWith(".map")) {
      throw new Error(`Unexpected source map in Studio dist/assets: ${name}`);
    }
    const bytes = statSync(full).size;
    const isWorker = name.includes("simulation.worker");
    const isJs = name.endsWith(".js");
    if (isJs && !isWorker && bytes > 327_680) {
      throw new Error(
        `Studio client JS chunk "${name}" (${String(bytes)} B) exceeded ~320 KiB ceiling (327_680 B)`
      );
    }
    assets.push({ name, bytes, role: isWorker ? "worker" : isJs ? "client-js" : "other" });
  }
  return { present: true, assets };
}

try {
  const manifestCount = assertSourceWorkspaceManifestsClean(repoRoot);
  const sdkStats = stageSdkDist({ repoRoot, stageDir: sdkStageDir });
  const cliStats = stageCliDist({ repoRoot, stageDir: cliStageDir });
  const packed = packStagedArtifacts({
    repoRoot,
    sdkStageDir,
    cliStageDir,
    tarballsDir
  });

  const consumer = verifyIsolatedConsumer({
    repoRoot,
    zodTgz: packed.zodTgz,
    sdkTgz: packed.sdkTgz,
    cliTgz: packed.cliTgz
  });

  const studioAudit = auditStudioDistBundles();

  stdout.write(
    `${JSON.stringify(
      {
        verifyDist: "PASS",
        sourceManifestsVerified: manifestCount,
        sdkAndCliIsolatedConsumer: consumer,
        artifactBytes: {
          sdkTarballBytes: statSync(packed.sdkTgz).size,
          cliTarballBytes: statSync(packed.cliTgz).size,
          sdkTarballEntries: packed.sdkTarEntries,
          cliTarballEntries: packed.cliTarEntries,
          sdkIndexBytes: sdkStats.indexEntryBytes,
          sdkLabsBytes: sdkStats.labsEntryBytes,
          cliBinBytes: cliStats.binBytes
        },
        studioBundleAudit: studioAudit
      },
      null,
      2
    )}\n`
  );
} finally {
  rmSync(stageRoot, { recursive: true, force: true });
}
