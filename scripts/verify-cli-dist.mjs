import { dirname, join, resolve } from "node:path";
import { rmSync, statSync } from "node:fs";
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

const stageRoot = join(repoRoot, ".dist-staging/cli-verify");
const sdkStageDir = join(stageRoot, "sdk");
const cliStageDir = join(stageRoot, "cli");
const tarballsDir = join(stageRoot, "tarballs");

try {
  assertSourceWorkspaceManifestsClean(repoRoot);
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

  stdout.write(
    `${JSON.stringify(
      {
        verifyCliDist: "PASS",
        hasSdkLicense: consumer.hasSdkLicense,
        hasSdkNotice: consumer.hasSdkNotice,
        hasCliLicense: consumer.hasCliLicense,
        hasCliNotice: consumer.hasCliNotice,
        downstreamDtsEmitted: consumer.downstreamDtsEmitted,
        artifactBytes: {
          sdkTarballBytes: statSync(packed.sdkTgz).size,
          cliTarballBytes: statSync(packed.cliTgz).size,
          sdkTarballEntries: packed.sdkTarEntries,
          cliTarballEntries: packed.cliTarEntries,
          sdkIndexEntryBytes: sdkStats.indexEntryBytes,
          sdkLabsEntryBytes: sdkStats.labsEntryBytes,
          cliBinBytes: cliStats.binBytes
        },
        cliCheck: consumer.cliCheck
      },
      null,
      2
    )}\n`
  );
} finally {
  rmSync(stageRoot, { recursive: true, force: true });
}
