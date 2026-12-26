import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync
} from "node:fs";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

function resolvePinnedZodDependency(repoRoot) {
  const schemaPkgPath = join(repoRoot, "packages/schema/package.json");
  const schemaPkg = JSON.parse(readFileSync(schemaPkgPath, "utf8"));
  const version = schemaPkg.dependencies?.zod;
  if (typeof version !== "string" || !/^\d+\.\d+\.\d+$/.test(version)) {
    throw new Error(`Expected exact pinned zod version in packages/schema/package.json, found ${String(version)}`);
  }
  const req = createRequire(schemaPkgPath);
  const zodPkgPath = req.resolve("zod/package.json");
  return { version, zodDir: dirname(zodPkgPath) };
}

const WORKSPACE_PACKAGE_NAMES = [
  "core",
  "trace",
  "metrics",
  "faults",
  "resilience",
  "components",
  "protocols",
  "schema",
  "branching",
  "labs",
  "sdk",
  "cli",
  "studio"
];

const INTERNAL_MUTABLE_SYMBOLS = [
  "SimulationEngine",
  "IndexedEventMinHeap",
  "PrngRegistry",
  "Sfc32Prng",
  "TraceStore",
  "MetricsCollector",
  "CheckpointManager",
  "BranchManager",
  "RaftNodeComponent",
  "LinkDirectory"
];

const FORBIDDEN_SECRET_PATTERNS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\bsk_live_[0-9A-Za-z]{16,}/,
  /\bghp_[0-9A-Za-z]{20,}/,
  /\bxoxb-[0-9A-Za-z-]{16,}/
];

export function assertSourceWorkspaceManifestsClean(repoRoot) {
  const manifestPaths = [
    join(repoRoot, "package.json"),
    ...WORKSPACE_PACKAGE_NAMES.map((pkg) => join(repoRoot, "packages", pkg, "package.json"))
  ];
  for (const manifestPath of manifestPaths) {
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    if (manifest.private !== true || manifest.license !== "Apache-2.0") {
      throw new Error(`${manifestPath} must retain private:true and license:"Apache-2.0"`);
    }
    for (const section of ["dependencies", "devDependencies", "peerDependencies"]) {
      const deps = manifest[section] ?? {};
      for (const [depName, depRange] of Object.entries(deps)) {
        if (typeof depRange === "string" && (depRange.startsWith("^") || depRange.startsWith("~"))) {
          throw new Error(`Unpinned dependency range "${depName}: ${depRange}" in ${manifestPath}`);
        }
      }
    }
  }
  return manifestPaths.length;
}

export function assertBundleHygiene(options) {
  const { distDir, label, forbidLabSymbolsInEntryJs = false, auditPublicDtsNoInternals = false } = options;
  for (const entry of readdirSync(distDir, { recursive: true })) {
    const rel = String(entry);
    const full = join(distDir, rel);
    if (statSync(full).isDirectory()) {
      continue;
    }
    if (rel.endsWith(".map") || rel.endsWith(".tsbuildinfo")) {
      throw new Error(`[${label}] Forbidden artifact inside dist/: ${rel}`);
    }
    const content = readFileSync(full, "utf8");
    if (content.includes('"workspace:*') || content.includes("'workspace:*")) {
      throw new Error(`[${label}] Unresolved workspace:* reference leaked into dist/${rel}`);
    }
    if (/from\s+["']@paradox\//.test(content) || /\bimport\s*\(\s*["']@paradox\//.test(content)) {
      throw new Error(`[${label}] Unresolved private @paradox/ module specifier leaked into dist/${rel}`);
    }
    for (const secretPattern of FORBIDDEN_SECRET_PATTERNS) {
      if (secretPattern.test(content)) {
        throw new Error(`[${label}] Potential credential pattern matched in dist/${rel}`);
      }
    }
    if (rel.endsWith(".d.ts") && auditPublicDtsNoInternals) {
      for (const internalSym of INTERNAL_MUTABLE_SYMBOLS) {
        const exportPattern = new RegExp(`\\bexport\\s+(?:declare\\s+)?(?:class|function|const|type|interface)\\s+${internalSym}\\b`);
        const namedExportPattern = new RegExp(`\\bexport\\s*\\{[^}]*\\b${internalSym}\\b[^}]*\\}`);
        if (exportPattern.test(content) || namedExportPattern.test(content)) {
          throw new Error(`[${label}] Internal mutable engine/protocol symbol "${internalSym}" exported in dist/${rel}`);
        }
      }
    }
  }

  if (forbidLabSymbolsInEntryJs) {
    const indexJs = readFileSync(join(distDir, "index.js"), "utf8");
    if (
      indexJs.includes("LAB_HEALTHY_THREE_TIER") ||
      indexJs.includes("LAB_CONS_COUNTERFACTUAL_COMPARISON")
    ) {
      throw new Error(`[${label}] Reference labs payload leaked into root dist/index.js`);
    }
  }
}

export function stageSdkDist({ repoRoot, stageDir }) {
  const sdkRoot = join(repoRoot, "packages/sdk");
  const sdkPkg = JSON.parse(readFileSync(join(sdkRoot, "package.json"), "utf8"));
  if (sdkPkg.private !== true || sdkPkg.license !== "Apache-2.0") {
    throw new Error("packages/sdk/package.json must keep private:true and license:Apache-2.0");
  }

  rmSync(stageDir, { recursive: true, force: true });
  mkdirSync(join(stageDir, "dist"), { recursive: true });

  // 1. Recompile clean TypeScript declarations
  rmSync(join(sdkRoot, "dist"), { recursive: true, force: true });
  rmSync(join(sdkRoot, "tsconfig.build.tsbuildinfo"), { force: true });
  execFileSync(join(repoRoot, "node_modules/.bin/tsc"), ["-p", join(sdkRoot, "tsconfig.build.json")], {
    cwd: sdkRoot,
    stdio: "pipe"
  });

  for (const requiredDts of ["index.d.ts", "labs.d.ts", "types.d.ts"]) {
    if (!existsSync(join(sdkRoot, "dist", requiredDts))) {
      throw new Error(`Missing expected declaration output: packages/sdk/dist/${requiredDts}`);
    }
  }

  // 2. Bundle @paradox/sdk with Vite/Rolldown into self-contained ES2022 entrypoints
  const viteCfgPath = join(stageDir, ".vite.sdk.config.mjs");
  writeFileSync(
    viteCfgPath,
    `export default {
  build: {
    outDir: ${JSON.stringify(join(stageDir, "dist"))},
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

  try {
    execFileSync(join(repoRoot, "node_modules/.bin/vite"), ["build", "--config", viteCfgPath], {
      cwd: repoRoot,
      stdio: "pipe"
    });
  } finally {
    rmSync(viteCfgPath, { force: true });
  }

  for (const entry of readdirSync(join(sdkRoot, "dist"), { recursive: true })) {
    const rel = String(entry);
    if (rel.endsWith(".d.ts")) {
      cpSync(join(sdkRoot, "dist", rel), join(stageDir, "dist", rel));
    }
  }

  assertBundleHygiene({
    distDir: join(stageDir, "dist"),
    label: "@xyphercore/paradox",
    forbidLabSymbolsInEntryJs: true,
    auditPublicDtsNoInternals: true
  });

  writeFileSync(
    join(stageDir, "package.json"),
    `${JSON.stringify(
      {
        name: "@xyphercore/paradox",
        version: sdkPkg.version,
        description:
          "Programmatic deterministic distributed-systems simulation SDK for PARADOX (pre-1.0.0 provisional candidate).",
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
        dependencies: { zod: resolvePinnedZodDependency(repoRoot).version }
      },
      null,
      2
    )}\n`
  );
  cpSync(join(repoRoot, "LICENSE"), join(stageDir, "LICENSE"));
  cpSync(join(repoRoot, "NOTICE"), join(stageDir, "NOTICE"));
  cpSync(join(sdkRoot, "README.md"), join(stageDir, "README.md"));

  return {
    version: sdkPkg.version,
    indexEntryBytes: statSync(join(stageDir, "dist/index.js")).size,
    labsEntryBytes: statSync(join(stageDir, "dist/labs.js")).size
  };
}

export function stageCliDist({ repoRoot, stageDir }) {
  const cliRoot = join(repoRoot, "packages/cli");
  const cliPkg = JSON.parse(readFileSync(join(cliRoot, "package.json"), "utf8"));
  if (cliPkg.private !== true || cliPkg.license !== "Apache-2.0") {
    throw new Error("packages/cli/package.json must keep private:true and license:Apache-2.0");
  }

  rmSync(stageDir, { recursive: true, force: true });
  mkdirSync(join(stageDir, "dist"), { recursive: true });

  // Compile CLI cleanly before staging (retaining dependency on external @xyphercore/paradox without engine duplication)
  rmSync(join(cliRoot, "dist"), { recursive: true, force: true });
  rmSync(join(cliRoot, "tsconfig.build.tsbuildinfo"), { force: true });
  execFileSync(join(repoRoot, "node_modules/.bin/tsc"), ["-p", join(cliRoot, "tsconfig.build.json")], {
    cwd: cliRoot,
    stdio: "pipe"
  });
  execFileSync("node", [join(cliRoot, "scripts/chmod-bin.mjs")], {
    cwd: cliRoot,
    stdio: "pipe"
  });

  for (const entry of readdirSync(join(cliRoot, "dist"), { recursive: true })) {
    const rel = String(entry);
    const srcPath = join(cliRoot, "dist", rel);
    if (statSync(srcPath).isDirectory()) {
      continue;
    }
    if (rel.endsWith(".js") || rel.endsWith(".d.ts")) {
      const destPath = join(stageDir, "dist", rel);
      const updated = readFileSync(srcPath, "utf8")
        .replace(/(["'])@paradox\/sdk\/labs\1/g, "$1@xyphercore/paradox/labs$1")
        .replace(/(["'])@paradox\/sdk\1/g, "$1@xyphercore/paradox$1");
      cpSync(srcPath, destPath);
      writeFileSync(destPath, updated, "utf8");
    }
  }

  const binPath = join(stageDir, "dist/bin.js");
  if (!existsSync(binPath)) {
    throw new Error("Missing staged CLI executable dist/bin.js");
  }
  const binText = readFileSync(binPath, "utf8");
  if (!binText.startsWith("#!/usr/bin/env node")) {
    throw new Error("Staged dist/bin.js missing #!/usr/bin/env node shebang");
  }
  chmodSync(binPath, 0o755);

  assertBundleHygiene({
    distDir: join(stageDir, "dist"),
    label: "@xyphercore/paradox-cli"
  });

  writeFileSync(
    join(stageDir, "package.json"),
    `${JSON.stringify(
      {
        name: "@xyphercore/paradox-cli",
        version: cliPkg.version,
        description:
          "Headless Node.js CLI for PARADOX deterministic simulation, batch sweeps, and CI gates (pre-1.0.0 provisional candidate).",
        license: "Apache-2.0",
        type: "module",
        sideEffects: false,
        bin: { paradox: "./dist/bin.js" },
        main: "./dist/index.js",
        types: "./dist/index.d.ts",
        exports: {
          ".": { types: "./dist/index.d.ts", import: "./dist/index.js" }
        },
        files: ["dist", "LICENSE", "NOTICE", "README.md"],
        engines: { node: ">=22.12.0" },
        dependencies: {
          "@xyphercore/paradox": cliPkg.version
        }
      },
      null,
      2
    )}\n`
  );
  cpSync(join(repoRoot, "LICENSE"), join(stageDir, "LICENSE"));
  cpSync(join(repoRoot, "NOTICE"), join(stageDir, "NOTICE"));
  cpSync(join(cliRoot, "README.md"), join(stageDir, "README.md"));

  return {
    version: cliPkg.version,
    binBytes: statSync(binPath).size
  };
}

export function verifyPackedTarballContents(tgzPath, expectedFiles) {
  const listRaw = execFileSync("tar", ["-tzf", tgzPath], { encoding: "utf8" });
  const entries = listRaw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  for (const rel of expectedFiles) {
    if (!entries.includes(rel)) {
      throw new Error(`Tarball ${tgzPath} missing required entry: ${rel}`);
    }
  }
  for (const item of entries) {
    if (item.endsWith(".map") || item.endsWith(".tsbuildinfo") || item.includes("node_modules/")) {
      throw new Error(`Tarball ${tgzPath} contains forbidden artifact entry: ${item}`);
    }
  }
  return entries.length;
}

export function packStagedArtifacts({ repoRoot, sdkStageDir, cliStageDir, tarballsDir }) {
  mkdirSync(tarballsDir, { recursive: true });
  const { version: zodVersion, zodDir } = resolvePinnedZodDependency(repoRoot);
  execFileSync("pnpm", ["--dir", zodDir, "pack", "--pack-destination", tarballsDir], { stdio: "pipe" });
  const zodTgz = join(tarballsDir, `zod-${zodVersion}.tgz`);

  let sdkTgz = null;
  let sdkTarEntries = 0;
  if (sdkStageDir) {
    const sdkPkg = JSON.parse(readFileSync(join(sdkStageDir, "package.json"), "utf8"));
    execFileSync("pnpm", ["--dir", sdkStageDir, "pack", "--pack-destination", tarballsDir], { stdio: "pipe" });
    sdkTgz = join(tarballsDir, `xyphercore-paradox-${sdkPkg.version}.tgz`);
    sdkTarEntries = verifyPackedTarballContents(sdkTgz, [
      "package/package.json",
      "package/LICENSE",
      "package/NOTICE",
      "package/README.md",
      "package/dist/index.js",
      "package/dist/index.d.ts",
      "package/dist/labs.js",
      "package/dist/labs.d.ts",
      "package/dist/types.d.ts"
    ]);
  }

  let cliTgz = null;
  let cliTarEntries = 0;
  if (cliStageDir) {
    const cliPkg = JSON.parse(readFileSync(join(cliStageDir, "package.json"), "utf8"));
    execFileSync("pnpm", ["--dir", cliStageDir, "pack", "--pack-destination", tarballsDir], { stdio: "pipe" });
    cliTgz = join(tarballsDir, `xyphercore-paradox-cli-${cliPkg.version}.tgz`);
    cliTarEntries = verifyPackedTarballContents(cliTgz, [
      "package/package.json",
      "package/LICENSE",
      "package/NOTICE",
      "package/README.md",
      "package/dist/index.js",
      "package/dist/index.d.ts",
      "package/dist/bin.js"
    ]);
  }

  return {
    zodTgz,
    sdkTgz,
    sdkTarEntries,
    cliTgz,
    cliTarEntries
  };
}
