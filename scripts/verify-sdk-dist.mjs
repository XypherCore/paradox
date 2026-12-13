import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { stdout } from "node:process";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, "..");
const sdkRoot = join(repoRoot, "packages/sdk");

const stageRoot = join(repoRoot, ".dist-staging/sdk-verify");
const stagePkgDir = join(stageRoot, "pkg");
const tarballsDir = join(stageRoot, "tarballs");
const consumerDir = mkdtempSync(join(tmpdir(), "paradox-sdk-consumer-"));

try {
  rmSync(stageRoot, { recursive: true, force: true });
  mkdirSync(stagePkgDir, { recursive: true });
  mkdirSync(tarballsDir, { recursive: true });

  // 1. Ensure fresh declaration emit & validate zero @paradox/* declaration imports
  rmSync(join(sdkRoot, "dist"), { recursive: true, force: true });
  rmSync(join(sdkRoot, "tsconfig.build.tsbuildinfo"), { force: true });
  execFileSync(join(repoRoot, "node_modules/.bin/tsc"), ["-p", join(sdkRoot, "tsconfig.build.json")], {
    cwd: sdkRoot,
    stdio: "pipe"
  });

  const sdkPkg = JSON.parse(readFileSync(join(sdkRoot, "package.json"), "utf8"));
  if (sdkPkg.private !== true || sdkPkg.license !== "Apache-2.0") {
    throw new Error("packages/sdk/package.json must keep private:true and license:Apache-2.0");
  }

  for (const requiredDts of ["index.d.ts", "labs.d.ts", "types.d.ts"]) {
    if (!existsSync(join(sdkRoot, "dist", requiredDts))) {
      throw new Error(`Missing expected declaration output: packages/sdk/dist/${requiredDts}`);
    }
  }

  for (const entry of readdirSync(join(sdkRoot, "dist"), { recursive: true })) {
    const rel = String(entry);
    if (rel.endsWith(".d.ts")) {
      const text = readFileSync(join(sdkRoot, "dist", rel), "utf8");
      if (/from\s+["']@paradox\//.test(text)) {
        throw new Error(`Private @paradox/ import leaked into packages/sdk/dist/${rel}`);
      }
    }
  }

  // 2. Bundle @paradox/sdk via Vite/Rolldown into self-contained ES2022 entrypoints without mutating source manifests
  const viteCfgPath = join(stageRoot, "vite.sdk.config.mjs");
  writeFileSync(
    viteCfgPath,
    `export default {
  build: {
    outDir: ${JSON.stringify(join(stagePkgDir, "dist"))},
    emptyOutDir: true,
    sourcemap: false,
    minify: false,
    lib: {
      entry: {
        index: ${JSON.stringify(join(sdkRoot, "src/index.ts"))},
        labs: ${JSON.stringify(join(sdkRoot, "src/labs.ts"))}
      },
      formats: ["es"]
    },
    rolldownOptions: {
      external: ["zod", /^zod\\//],
      output: {
        entryFileNames: "[name].js",
        chunkFileNames: "chunks/[name]-[hash].js"
      }
    }
  },
  resolve: {
    alias: {
      "@paradox/core": ${JSON.stringify(join(repoRoot, "packages/core/dist/index.js"))},
      "@paradox/trace": ${JSON.stringify(join(repoRoot, "packages/trace/dist/index.js"))},
      "@paradox/metrics": ${JSON.stringify(join(repoRoot, "packages/metrics/dist/index.js"))},
      "@paradox/faults": ${JSON.stringify(join(repoRoot, "packages/faults/dist/index.js"))},
      "@paradox/resilience": ${JSON.stringify(join(repoRoot, "packages/resilience/dist/index.js"))},
      "@paradox/components": ${JSON.stringify(join(repoRoot, "packages/components/dist/index.js"))},
      "@paradox/protocols": ${JSON.stringify(join(repoRoot, "packages/protocols/dist/index.js"))},
      "@paradox/schema": ${JSON.stringify(join(repoRoot, "packages/schema/dist/index.js"))},
      "@paradox/branching": ${JSON.stringify(join(repoRoot, "packages/branching/dist/index.js"))},
      "@paradox/labs": ${JSON.stringify(join(repoRoot, "packages/labs/dist/index.js"))}
    }
  }
};
`
  );

  execFileSync(join(repoRoot, "node_modules/.bin/vite"), ["build", "--config", viteCfgPath], {
    cwd: repoRoot,
    stdio: "pipe"
  });

  // Copy compiled self-contained .d.ts declarations into staged dist
  for (const entry of readdirSync(join(sdkRoot, "dist"), { recursive: true })) {
    const rel = String(entry);
    if (rel.endsWith(".d.ts")) {
      cpSync(join(sdkRoot, "dist", rel), join(stagePkgDir, "dist", rel));
    }
  }

  // Verify zero .js.map files and verify @paradox/labs scenario payloads are absent from root index.js
  for (const entry of readdirSync(join(stagePkgDir, "dist"), { recursive: true })) {
    if (String(entry).endsWith(".js.map")) {
      throw new Error(`Unexpected source map in staged dist: ${String(entry)}`);
    }
  }
  const indexJs = readFileSync(join(stagePkgDir, "dist/index.js"), "utf8");
  if (
    indexJs.includes("LAB_HEALTHY_THREE_TIER") ||
    indexJs.includes("LAB_CONS_COUNTERFACTUAL_COMPARISON")
  ) {
    throw new Error("Reference labs leaked into bundled root index.js entrypoint");
  }

  // Stage candidate @xyphercore/paradox package.json + LICENSE + NOTICE + README
  writeFileSync(
    join(stagePkgDir, "package.json"),
    JSON.stringify(
      {
        name: "@xyphercore/paradox",
        version: sdkPkg.version,
        license: "Apache-2.0",
        type: "module",
        sideEffects: false,
        main: "./dist/index.js",
        types: "./dist/index.d.ts",
        exports: {
          ".": { types: "./dist/index.d.ts", import: "./dist/index.js" },
          "./labs": { types: "./dist/labs.d.ts", import: "./dist/labs.js" }
        },
        files: ["dist", "LICENSE", "NOTICE", "README.md"],
        engines: { node: ">=22.12.0" },
        dependencies: { zod: "4.6.7" }
      },
      null,
      2
    )
  );
  cpSync(join(repoRoot, "LICENSE"), join(stagePkgDir, "LICENSE"));
  cpSync(join(repoRoot, "NOTICE"), join(stagePkgDir, "NOTICE"));
  cpSync(join(sdkRoot, "README.md"), join(stagePkgDir, "README.md"));

  // Pack candidate tarball and already-installed zod tarball offline via pnpm
  const zodDir = resolve(repoRoot, "node_modules/.pnpm/zod@4.6.7/node_modules/zod");
  execFileSync("pnpm", ["--dir", stagePkgDir, "pack", "--pack-destination", tarballsDir], { stdio: "pipe" });
  execFileSync("pnpm", ["--dir", zodDir, "pack", "--pack-destination", tarballsDir], { stdio: "pipe" });

  const sdkTgz = join(tarballsDir, `xyphercore-paradox-${sdkPkg.version}.tgz`);
  const zodTgz = join(tarballsDir, "zod-4.6.7.tgz");

  // 3. Offline install & verify outside monorepo with strict TypeScript + runtime execution
  writeFileSync(
    join(consumerDir, "package.json"),
    JSON.stringify({ name: "paradox-sdk-offline-consumer", private: true, type: "module" }, null, 2)
  );
  execFileSync("npm", ["install", "--offline", "--no-audit", "--no-fund", "--cache", join(consumerDir, ".npm-cache"), zodTgz, sdkTgz], {
    cwd: consumerDir,
    stdio: "pipe"
  });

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
          noEmit: true,
          lib: ["ES2022"]
        },
        include: ["consumer.ts"]
      },
      null,
      2
    )
  );

  writeFileSync(
    join(consumerDir, "consumer.ts"),
    `import {
  SDK_VERSION,
  createExperimentBuilder,
  runExperimentAsync,
  type SdkRunResultV1
} from "@xyphercore/paradox";
import { listLabs, runLab } from "@xyphercore/paradox/labs";

const exp = createExperimentBuilder({ name: "Isolated Consumer Test", seed: 11 })
  .withTermination({ maxVirtualTimeMs: 250, stopWhenIdle: true })
  .addNode({
    id: "c",
    kind: "client",
    label: "Client",
    position: { x: 0, y: 0 },
    config: { targetId: "app", arrivalPattern: "finite_batch", rateRps: 10, maxRequests: 2, requestTimeoutMs: 100, readRatio: 1 }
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
    forward: { baseLatencyMs: 1, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
    reverse: { baseLatencyMs: 1, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
  })
  .build();

export async function runCheck(): Promise<{ sdkVersion: string; labCount: number; out: SdkRunResultV1; labHash: string }> {
  const out = await runExperimentAsync(exp, { maxSliceEvents: 10 });
  const labOut = runLab("01-healthy-three-tier");
  return {
    sdkVersion: SDK_VERSION,
    labCount: listLabs().length,
    out,
    labHash: labOut.canonicalStateHash
  };
}
`
  );

  execFileSync(join(repoRoot, "node_modules/.bin/tsc"), ["-p", join(consumerDir, "tsconfig.json")], {
    cwd: consumerDir,
    stdio: "pipe"
  });

  writeFileSync(
    join(consumerDir, "consumer.mjs"),
    `import { SDK_VERSION, createExperimentBuilder, runExperimentAsync } from "@xyphercore/paradox";
import { listLabs, runLab } from "@xyphercore/paradox/labs";

const exp = createExperimentBuilder({ name: "Consumer Runtime", seed: 9 })
  .withTermination({ maxVirtualTimeMs: 300, stopWhenIdle: true })
  .addNode({
    id: "c1",
    kind: "client",
    label: "C1",
    position: { x: 0, y: 0 },
    config: { targetId: "app1", arrivalPattern: "finite_batch", rateRps: 10, maxRequests: 3, requestTimeoutMs: 100, readRatio: 1 }
  })
  .addNode({
    id: "app1",
    kind: "app_server",
    label: "App",
    position: { x: 100, y: 0 },
    config: { serviceTimeMs: 2, maxConcurrency: 4, maxQueueDepth: 8 }
  })
  .addLink({
    id: "l1",
    sourceId: "c1",
    targetId: "app1",
    forward: { baseLatencyMs: 1, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
    reverse: { baseLatencyMs: 1, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
  })
  .build();

const asyncRes = await runExperimentAsync(exp, { maxSliceEvents: 3 });
const labRes = runLab("01-healthy-three-tier");
console.log(JSON.stringify({
  sdkVersion: SDK_VERSION,
  engineVersion: asyncRes.engineVersion,
  labCount: listLabs().length,
  customComplete: asyncRes.complete,
  customHash: asyncRes.canonicalStateHash,
  labHash: labRes.canonicalStateHash
}));
`
  );

  const runtimeOut = JSON.parse(
    execFileSync("node", [join(consumerDir, "consumer.mjs")], { cwd: consumerDir, encoding: "utf8" }).trim()
  );

  const installedSdkDir = join(consumerDir, "node_modules/@xyphercore/paradox");
  const hasLicense = existsSync(join(installedSdkDir, "LICENSE"));
  const hasNotice = existsSync(join(installedSdkDir, "NOTICE"));
  if (!hasLicense || !hasNotice) {
    throw new Error("Installed @xyphercore/paradox tarball missing LICENSE or NOTICE");
  }

  const sdkTgzStats = statSync(sdkTgz);
  const indexJsStats = statSync(join(stagePkgDir, "dist/index.js"));
  const labsJsStats = statSync(join(stagePkgDir, "dist/labs.js"));

  stdout.write(
    `${JSON.stringify(
      {
        verifySdkDist: "PASS",
        labsIsolatedFromRootIndex: true,
        zeroPrivateWorkspaceDtsImports: true,
        hasLicense,
        hasNotice,
        artifactBytes: {
          tarballBytes: sdkTgzStats.size,
          indexEntryBytes: indexJsStats.size,
          labsEntryBytes: labsJsStats.size
        },
        runtimeOut
      },
      null,
      2
    )}\n`
  );
} finally {
  rmSync(stageRoot, { recursive: true, force: true });
  rmSync(consumerDir, { recursive: true, force: true });
}
