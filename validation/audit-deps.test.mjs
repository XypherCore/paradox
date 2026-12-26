import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stdout } from "node:process";
import { auditOracleDependencies } from "./audit-deps.mjs";

const tmp = mkdtempSync(join(tmpdir(), "paradox-oracle-audit-test-"));
try {
  const fakeRepo = join(tmp, "repo");
  const pkgsDir = join(fakeRepo, "packages", "core", "dist");
  const oraclesDir = join(fakeRepo, "validation", "oracles");
  mkdirSync(pkgsDir, { recursive: true });
  mkdirSync(oraclesDir, { recursive: true });
  writeFileSync(join(pkgsDir, "index.js"), "export const X = 1;\n");

  const runCase = (name, files, expectedRule) => {
    const caseDir = join(tmp, name);
    const caseOracles = join(caseDir, "validation", "oracles");
    mkdirSync(caseOracles, { recursive: true });
    for (const [relPath, content] of Object.entries(files)) {
      const full = join(caseDir, relPath);
      mkdirSync(join(full, ".."), { recursive: true });
      writeFileSync(full, content);
    }
    const fakePkg = join(caseDir, "packages", "core", "dist");
    mkdirSync(fakePkg, { recursive: true });
    writeFileSync(join(fakePkg, "index.js"), "export const X = 1;\n");

    const res = auditOracleDependencies({ repoRoot: caseDir, oracleRoot: caseOracles });
    if (expectedRule === null) {
      assert.equal(res.passed, true, `${name} should pass: ${JSON.stringify(res.violations)}`);
    } else {
      assert.equal(res.passed, false, `${name} should fail with ${expectedRule}`);
      assert.ok(
        res.violations.some((v) => v.rule === expectedRule),
        `${name} expected rule ${expectedRule}, got ${JSON.stringify(res.violations)}`
      );
    }
  };

  runCase(
    "clean-oracle",
    {
      "validation/oracles/a.mjs": 'import crypto from "node:crypto";\nimport { b } from "./b.mjs";\nexport const h = () => crypto.createHash("sha256").update(b).digest("hex");\n',
      "validation/oracles/b.mjs": 'export const b = "ok";\n'
    },
    null
  );

  runCase(
    "direct-workspace-import",
    {
      "validation/oracles/bad.mjs": 'import { sha256Hex } from "@paradox/core";\nexport const x = sha256Hex("a");\n'
    },
    "PRODUCTION_PACKAGE_IMPORT"
  );

  runCase(
    "relative-packages-import",
    {
      "validation/oracles/bad.mjs": 'import { X } from "../../packages/core/dist/index.js";\nexport const x = X;\n'
    },
    "RELATIVE_PRODUCTION_IMPORT"
  );

  runCase(
    "transitive-escape-via-sibling",
    {
      "validation/oracles/entry.mjs": 'import { helper } from "./helper.mjs";\nexport const x = helper;\n',
      "validation/oracles/helper.mjs": 'export { X as helper } from "../../packages/core/dist/index.js";\n'
    },
    "RELATIVE_PRODUCTION_IMPORT"
  );

  runCase(
    "dynamic-production-import",
    {
      "validation/oracles/bad.mjs": 'export const load = () => import("@paradox/protocols");\n'
    },
    "PRODUCTION_PACKAGE_IMPORT"
  );

  runCase(
    "computed-dynamic-import",
    {
      "validation/oracles/bad.mjs": 'export const load = (p) => import(p);\n'
    },
    "FORBIDDEN_DYNAMIC_CONSTRUCT"
  );

  runCase(
    "node-module-create-require",
    {
      "validation/oracles/bad.mjs": 'import { createRequire } from "node:module";\nexport const req = createRequire(import.meta.url);\n'
    },
    "FORBIDDEN_DYNAMIC_CONSTRUCT"
  );

  runCase(
    "comment-safe-clean",
    {
      "validation/oracles/ok.mjs": '// import "@paradox/core"\n/* import "../../packages/core/dist/index.js" */\nexport const v = 42;\n'
    },
    null
  );

  stdout.write("ORACLE_DEP_AUDIT_SELF_TEST_PASS (8/8 cases)\n");
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
