import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import process, { stderr, stdout } from "node:process";
import { fileURLToPath } from "node:url";

const ALLOWED_NODE_BUILTINS = new Set([
  "node:buffer",
  "node:crypto",
  "node:util",
  "buffer",
  "crypto",
  "util"
]);

const CODE_EXTS = new Set([".mjs", ".js", ".cjs", ".mts", ".ts", ".cts"]);

function stripCommentsPreserveStrings(source) {
  let out = "";
  let i = 0;
  const n = source.length;
  while (i < n) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < n && source[i] !== "\n") i += 1;
      out += "\n";
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < n && !(source[i] === "*" && source[i + 1] === "/")) i += 1;
      i += 2;
      out += " ";
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      const quote = ch;
      out += ch;
      i += 1;
      while (i < n) {
        const c = source[i];
        out += c;
        if (c === "\\" && i + 1 < n) {
          i += 1;
          out += source[i];
          i += 1;
          continue;
        }
        i += 1;
        if (c === quote) break;
      }
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function collectSourceFiles(dirPath) {
  const out = [];
  if (!existsSync(dirPath)) return out;
  const entries = readdirSync(dirPath, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const full = join(dirPath, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectSourceFiles(full));
    } else {
      const dot = entry.name.lastIndexOf(".");
      const ext = dot >= 0 ? entry.name.slice(dot) : "";
      if (CODE_EXTS.has(ext)) {
        out.push(full);
      }
    }
  }
  return out;
}

function resolveCandidateFile(specifier, fromFile) {
  let targetBase;
  if (specifier.startsWith("file://")) {
    targetBase = fileURLToPath(specifier);
  } else {
    targetBase = resolve(dirname(fromFile), specifier);
  }
  const candidates = [targetBase];
  if (targetBase.endsWith(".js")) {
    candidates.push(`${targetBase.slice(0, -3)}.ts`, `${targetBase.slice(0, -3)}.mts`, `${targetBase.slice(0, -3)}.mjs`);
  }
  candidates.push(`${targetBase}.mjs`, `${targetBase}.js`, `${targetBase}.ts`, join(targetBase, "index.mjs"), join(targetBase, "index.js"), join(targetBase, "index.ts"));
  for (const c of candidates) {
    if (existsSync(c) && statSync(c).isFile()) {
      return resolve(c);
    }
  }
  return resolve(targetBase);
}

function extractImportsAndHazards(code) {
  const specifiers = [];
  const hazards = [];

  // Static import ... from "..." / export ... from "..."
  const fromRe = /\b(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?)\s+from\s*["']([^"']+)["']/g;
  for (const m of code.matchAll(fromRe)) {
    specifiers.push({ kind: "static", specifier: m[1] });
  }

  // Side-effect import "..."
  const sideEffectRe = /\bimport\s*["']([^"']+)["']/g;
  for (const m of code.matchAll(sideEffectRe)) {
    specifiers.push({ kind: "side-effect", specifier: m[1] });
  }

  // Dynamic import("...") vs computed import(expr)
  const dynRe = /\bimport\s*\(([^)]*)\)/g;
  for (const m of code.matchAll(dynRe)) {
    const inner = m[1].trim();
    const lit = /^["']([^"']+)["']$/.exec(inner);
    if (lit) {
      specifiers.push({ kind: "dynamic", specifier: lit[1] });
    } else {
      hazards.push(`Non-literal dynamic import(${inner}) forbidden in isolated oracle modules`);
    }
  }

  // require("...") vs computed require(expr)
  const reqRe = /\brequire\s*\(([^)]*)\)/g;
  for (const m of code.matchAll(reqRe)) {
    const inner = m[1].trim();
    const lit = /^["']([^"']+)["']$/.exec(inner);
    if (lit) {
      specifiers.push({ kind: "require", specifier: lit[1] });
    } else {
      hazards.push(`Non-literal require(${inner}) forbidden in isolated oracle modules`);
    }
  }

  if (/\beval\s*\(/.test(code)) {
    hazards.push("eval() forbidden in isolated oracle modules");
  }
  if (/\bnew\s+Function\s*\(/.test(code)) {
    hazards.push("new Function() forbidden in isolated oracle modules");
  }
  if (/\bcreateRequire\b/.test(code)) {
    hazards.push("createRequire forbidden in isolated oracle modules");
  }

  return { specifiers, hazards };
}

function isInsideDir(filePath, dirPath) {
  const rel = relative(resolve(dirPath), resolve(filePath));
  return rel === "" || (!rel.startsWith("..") && !rel.startsWith("/"));
}

/**
 * Audits all oracle modules under `oracleRoot` recursively, enforcing zero direct,
 * relative, or transitive imports into production packages or outside `allowedRoots`.
 */
export function auditOracleDependencies({ repoRoot, oracleRoot, extraAllowedRoots = [] }) {
  const absRepo = resolve(repoRoot);
  const absOracleRoot = resolve(oracleRoot);
  const allowedRoots = [absOracleRoot, ...extraAllowedRoots.map((r) => resolve(r))];
  const packagesDir = join(absRepo, "packages");

  const entryFiles = collectSourceFiles(absOracleRoot);
  const visited = new Set();
  const violations = [];
  const edges = [];

  const queue = entryFiles.map((file) => ({ file, chain: [file] }));

  while (queue.length > 0) {
    const { file, chain } = queue.shift();
    if (visited.has(file)) continue;
    visited.add(file);

    let raw;
    try {
      raw = readFileSync(file, "utf8");
    } catch (err) {
      violations.push({
        file: relative(absRepo, file),
        rule: "UNREADABLE_MODULE",
        detail: err instanceof Error ? err.message : String(err),
        chain: chain.map((c) => relative(absRepo, c))
      });
      continue;
    }

    const stripped = stripCommentsPreserveStrings(raw);
    const { specifiers, hazards } = extractImportsAndHazards(stripped);

    for (const hazard of hazards) {
      violations.push({
        file: relative(absRepo, file),
        rule: "FORBIDDEN_DYNAMIC_CONSTRUCT",
        detail: hazard,
        chain: chain.map((c) => relative(absRepo, c))
      });
    }

    for (const { kind, specifier } of specifiers) {
      edges.push({ from: relative(absRepo, file), kind, specifier });

      if (specifier.startsWith("@paradox/") || specifier === "@paradox") {
        violations.push({
          file: relative(absRepo, file),
          rule: "PRODUCTION_PACKAGE_IMPORT",
          specifier,
          detail: `Forbidden ${kind} import of production package "${specifier}"`,
          chain: chain.map((c) => relative(absRepo, c))
        });
        continue;
      }

      if (specifier.startsWith(".") || specifier.startsWith("/") || specifier.startsWith("file://")) {
        const target = resolveCandidateFile(specifier, file);
        const insidePackages = isInsideDir(target, packagesDir);
        const insideAllowed = allowedRoots.some((r) => isInsideDir(target, r));

        if (insidePackages) {
          violations.push({
            file: relative(absRepo, file),
            rule: "RELATIVE_PRODUCTION_IMPORT",
            specifier,
            resolved: relative(absRepo, target),
            detail: `Forbidden ${kind} import resolving into packages/: "${specifier}" -> "${relative(absRepo, target)}"`,
            chain: [...chain, target].map((c) => relative(absRepo, c))
          });
          continue;
        }

        if (!insideAllowed) {
          violations.push({
            file: relative(absRepo, file),
            rule: "ESCAPED_ORACLE_BOUNDARY",
            specifier,
            resolved: relative(absRepo, target),
            detail: `Forbidden ${kind} import escaping oracle boundary: "${specifier}" -> "${relative(absRepo, target)}"`,
            chain: [...chain, target].map((c) => relative(absRepo, c))
          });
          continue;
        }

        if (existsSync(target) && statSync(target).isFile()) {
          queue.push({ file: target, chain: [...chain, target] });
        } else {
          violations.push({
            file: relative(absRepo, file),
            rule: "UNRESOLVED_LOCAL_IMPORT",
            specifier,
            detail: `Could not resolve local oracle import "${specifier}"`,
            chain: chain.map((c) => relative(absRepo, c))
          });
        }
        continue;
      }

      if (!ALLOWED_NODE_BUILTINS.has(specifier)) {
        violations.push({
          file: relative(absRepo, file),
          rule: "FORBIDDEN_EXTERNAL_IMPORT",
          specifier,
          detail: `Forbidden ${kind} bare import "${specifier}" (only pure relative oracle modules and allowlisted node:* stdlib crypto/buffer/util permitted)`,
          chain: chain.map((c) => relative(absRepo, c))
        });
      }
    }
  }

  return {
    passed: violations.length === 0,
    filesAudited: visited.size,
    edgesChecked: edges.length,
    violations
  };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const here = dirname(fileURLToPath(import.meta.url));
  const repoRoot = resolve(here, "..");
  const oracleRoot = join(here, "oracles");
  const report = auditOracleDependencies({ repoRoot, oracleRoot });
  stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  if (!report.passed) {
    stderr.write(`ORACLE_DEP_AUDIT_FAIL: ${String(report.violations.length)} violation(s) detected.\n`);
    process.exitCode = 1;
  }
}
