import { dirname, join, resolve } from "node:path";
import { rmSync, statSync } from "node:fs";
import { stdout } from "node:process";
import { fileURLToPath } from "node:url";
import {
  assertSourceWorkspaceManifestsClean,
  packStagedArtifacts,
  stageSdkDist
} from "./lib/dist-staging.mjs";
import { verifyIsolatedConsumer } from "./lib/isolated-consumer-check.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, "..");

const stageRoot = join(repoRoot, ".dist-staging/sdk-verify");
const sdkStageDir = join(stageRoot, "pkg");
const tarballsDir = join(stageRoot, "tarballs");

try {
  assertSourceWorkspaceManifestsClean(repoRoot);
  const sdkStats = stageSdkDist({ repoRoot, stageDir: sdkStageDir });
  const packed = packStagedArtifacts({
    repoRoot,
    sdkStageDir,
    cliStageDir: null,
    tarballsDir
  });

  const consumer = verifyIsolatedConsumer({
    repoRoot,
    zodTgz: packed.zodTgz,
    sdkTgz: packed.sdkTgz,
    cliTgz: null
  });

  stdout.write(
    `${JSON.stringify(
      {
        verifySdkDist: "PASS",
        labsIsolatedFromRootIndex: true,
        zeroPrivateWorkspaceDtsImports: true,
        hasLicense: consumer.hasSdkLicense,
        hasNotice: consumer.hasSdkNotice,
        downstreamDtsEmitted: consumer.downstreamDtsEmitted,
        artifactBytes: {
          tarballBytes: statSync(packed.sdkTgz).size,
          tarballEntries: packed.sdkTarEntries,
          indexEntryBytes: sdkStats.indexEntryBytes,
          labsEntryBytes: sdkStats.labsEntryBytes
        },
        runtimeOut: consumer.consumerRuntimeSummary
      },
      null,
      2
    )}\n`
  );
} finally {
  rmSync(stageRoot, { recursive: true, force: true });
}
