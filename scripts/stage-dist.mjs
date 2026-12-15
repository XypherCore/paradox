import { dirname, join, resolve } from "node:path";
import { stdout } from "node:process";
import { rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  assertSourceWorkspaceManifestsClean,
  packStagedArtifacts,
  stageCliDist,
  stageSdkDist
} from "./lib/dist-staging.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, "..");

const stageRoot = join(repoRoot, ".dist-staging/release-candidates");
const sdkStageDir = join(stageRoot, "sdk");
const cliStageDir = join(stageRoot, "cli");
const tarballsDir = join(stageRoot, "tarballs");

const manifestCount = assertSourceWorkspaceManifestsClean(repoRoot);
rmSync(stageRoot, { recursive: true, force: true });

const sdkStats = stageSdkDist({ repoRoot, stageDir: sdkStageDir });
const cliStats = stageCliDist({ repoRoot, stageDir: cliStageDir });
const packed = packStagedArtifacts({
  repoRoot,
  sdkStageDir,
  cliStageDir,
  tarballsDir
});

stdout.write(
  `${JSON.stringify(
    {
      stageDist: "READY",
      sourceManifestsRetainedPrivate: manifestCount,
      stagingDir: ".dist-staging/release-candidates",
      sdkCandidate: "@xyphercore/paradox",
      cliCandidate: "@xyphercore/paradox-cli",
      publishedToNpm: false,
      sdkStats,
      cliStats,
      tarballs: packed
    },
    null,
    2
  )}\n`
);
