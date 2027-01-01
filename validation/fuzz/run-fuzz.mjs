import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import process, { stderr, stdout } from "node:process";
import { fileURLToPath } from "node:url";

import {
  IncrementalSha256,
  ParadoxError,
  canonicalStringify,
  deepCloneJson,
  sha256Hex
} from "../../packages/core/dist/index.js";
import {
  BranchManager,
  CheckpointManager,
  TraceLineageStore,
  computeSnapshotV2Digest
} from "../../packages/branching/dist/index.js";
import {
  LAB_CONS_HEALTHY_CONSENSUS,
  LAB_HEALTHY_THREE_TIER,
  LAB_REPL_HEALTHY_BASELINE,
  LAB_RESIL_RETRY_STORM_BACKOFF
} from "../../packages/labs/dist/index.js";
import { safeParseExperimentJson } from "../../packages/schema/dist/index.js";
import {
  ParadoxSdkError,
  createExperimentBuilder,
  createSimulationSession,
  parseBatchSpecJson,
  parseWorkspaceBundleJson,
  reproduceFromArtifact,
  validateExperimentSpec
} from "../../packages/sdk/dist/index.js";
import {
  parseCommandArgs,
  parsePositiveIntFlag,
  parseSha256HexFlag,
  resolveOutputFormat
} from "../../packages/cli/dist/args.js";
import { CliFailureError } from "../../packages/cli/dist/exit-codes-core.js";
import { safeParseCliJson } from "../../packages/cli/dist/safe-json.js";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../..");

function createSfc32(seed) {
  let a = seed >>> 0;
  let b = 0x9e3779b9;
  let c = 0x243f6a88;
  let d = 0xb7e15162;
  const nextU32 = () => {
    a >>>= 0; b >>>= 0; c >>>= 0; d >>>= 0;
    let t = (a + b) | 0;
    a = b ^ (b >>> 9);
    b = (c + (c << 3)) | 0;
    c = (c << 21) | (c >>> 11);
    d = (d + 1) | 0;
    t = (t + d) | 0;
    c = (c + t) | 0;
    return t >>> 0;
  };
  for (let i = 0; i < 12; i += 1) nextU32();
  return {
    u32: nextU32,
    int(maxExclusive) {
      return nextU32() % maxExclusive;
    },
    pick(arr) {
      return arr[nextU32() % arr.length];
    }
  };
}

function isExpectedTypedError(err) {
  return (
    err instanceof ParadoxError ||
    err instanceof ParadoxSdkError ||
    err instanceof CliFailureError ||
    (err && typeof err === "object" && typeof err.code === "string" &&
      (err.name === "ParadoxError" || err.name === "ParadoxSdkError" || err.name === "CliFailureError"))
  );
}

function extractCode(err) {
  if (err && typeof err === "object" && "code" in err && typeof err.code === "string") {
    return err.code;
  }
  return err instanceof Error ? err.name : "UNKNOWN";
}

function makeStats() {
  return {
    attempted: 0,
    completed: 0,
    acceptedAsExpected: 0,
    rejectedAsExpected: 0,
    unexpectedAcceptance: 0,
    unexpectedRejection: 0,
    crashed: 0,
    timedOut: 0,
    skipped: 0,
    uniqueRejectionCodes: {}
  };
}

function recordRejection(stats, code) {
  stats.uniqueRejectionCodes[code] = (stats.uniqueRejectionCodes[code] ?? 0) + 1;
}

function cloneJson(v) {
  return JSON.parse(JSON.stringify(v));
}

function flipHexChar(hex, idx) {
  const ch = hex[idx % hex.length];
  const next = ch === "a" ? "b" : "a";
  return `${hex.slice(0, idx % hex.length)}${next}${hex.slice((idx % hex.length) + 1)}`;
}

function run() {
  const startedAtMs = performance.now();
  const masterSeed = 0x50415244;
  const rng = createSfc32(masterSeed);
  const overall = makeStats();
  const bySurface = {};
  const failures = [];

  function runCase(surface, caseId, expectAccept, fn) {
    const s = (bySurface[surface] ??= makeStats());
    s.attempted += 1;
    overall.attempted += 1;
    try {
      const accepted = fn();
      s.completed += 1;
      overall.completed += 1;
      if (accepted && expectAccept) {
        s.acceptedAsExpected += 1;
        overall.acceptedAsExpected += 1;
      } else if (!accepted && !expectAccept) {
        s.rejectedAsExpected += 1;
        overall.rejectedAsExpected += 1;
      } else if (accepted && !expectAccept) {
        s.unexpectedAcceptance += 1;
        overall.unexpectedAcceptance += 1;
        if (failures.length < 25) failures.push({ surface, caseId, kind: "UNEXPECTED_ACCEPTANCE" });
      } else {
        s.unexpectedRejection += 1;
        overall.unexpectedRejection += 1;
        if (failures.length < 25) failures.push({ surface, caseId, kind: "UNEXPECTED_REJECTION" });
      }
    } catch (err) {
      s.completed += 1;
      overall.completed += 1;
      if (!expectAccept && isExpectedTypedError(err)) {
        const code = extractCode(err);
        recordRejection(s, code);
        recordRejection(overall, code);
        s.rejectedAsExpected += 1;
        overall.rejectedAsExpected += 1;
      } else if (expectAccept) {
        s.unexpectedRejection += 1;
        overall.unexpectedRejection += 1;
        if (failures.length < 25) failures.push({ surface, caseId, kind: "UNEXPECTED_REJECTION_THROW", err: String(err) });
      } else {
        s.crashed += 1;
        overall.crashed += 1;
        if (failures.length < 25) failures.push({ surface, caseId, kind: "CRASH", err: err instanceof Error ? err.stack : String(err) });
      }
    }
  }

  function recordCode(surface, code) {
    const s = (bySurface[surface] ??= makeStats());
    recordRejection(s, code);
    recordRejection(overall, code);
  }

  // Pre-build valid seed fixtures
  const baseLabs = [
    LAB_HEALTHY_THREE_TIER.definition,
    LAB_REPL_HEALTHY_BASELINE.definition,
    LAB_RESIL_RETRY_STORM_BACKOFF.definition,
    LAB_CONS_HEALTHY_CONSENSUS.definition
  ];

  const validSession = createSimulationSession(LAB_HEALTHY_THREE_TIER.definition);
  validSession.step();
  validSession.captureCheckpoint({ label: "fuzz-ckpt" });
  const validBundle = validSession.exportWorkspaceBundle("2026-12-29T00:00:00.000Z");
  const validResult = validSession.runToCompletion();
  const validArtifact = validSession.exportReproducibilityArtifact("2026-12-29T00:00:00.000Z");
  validSession.dispose();

  // ---- SURFACE 1: JSON, UTF-8, Unicode & Canonicalizer (1,500 cases) ----
  const s1 = "1-json-utf8-canonical";
  // Run isolated subprocess deadline check for shallow JSON bombs (R-01)
  const bombRes = spawnSync(process.execPath, [join(here, "bomb-probe.mjs")], {
    cwd: repoRoot,
    encoding: "utf8",
    timeout: 15_000
  });
  let bombProbe = null;
  if (bombRes.error || bombRes.status !== 0) {
    const st = (bySurface[s1] ??= makeStats());
    st.attempted += 1;
    overall.attempted += 1;
    if (bombRes.error && bombRes.error.code === "ETIMEDOUT") {
      st.timedOut += 1;
      overall.timedOut += 1;
      failures.push({ surface: s1, caseId: "bomb-probe-subprocess", kind: "TIMEOUT" });
    } else {
      st.crashed += 1;
      overall.crashed += 1;
      failures.push({ surface: s1, caseId: "bomb-probe-subprocess", kind: "CRASH", err: bombRes.stderr });
    }
  } else {
    bombProbe = JSON.parse(bombRes.stdout);
    for (const r of bombProbe.results) {
      const expectOk = r.label === "depth32_valid_json" || r.label === "string_with_fake_braces";
      runCase(s1, `bomb-${r.label}`, expectOk, () => {
        if (!expectOk) recordCode(s1, r.outcome);
        return r.outcome === "ACCEPTED";
      });
    }
  }

  for (let i = 0; i < 1495; i += 1) {
    if (i < 120) {
      // Positive control: canonicalStringify + incremental SHA-256 chunk split + deepCloneJson
      const payload = { id: `k-${i}`, text: i % 2 === 0 ? `café-\uD83D\uDE80-${i}` : `plain-${i}`, arr: [i, -0, true, null] };
      runCase(s1, `pos-${i}`, true, () => {
        const s = canonicalStringify(payload);
        const h1 = sha256Hex(s);
        const inc = new IncrementalSha256();
        const split = 1 + (i % Math.max(1, s.length - 1));
        inc.updateUtf8(s.slice(0, split));
        inc.updateUtf8(s.slice(split));
        const cloned = deepCloneJson(payload);
        return h1 === inc.digestHex() && canonicalStringify(cloned) === s;
      });
    } else {
      const mode = i % 10;
      if (mode === 0) {
        const depth = 33 + (i % 15);
        const raw = `${"[".repeat(depth)}1${"]".repeat(depth)}`;
        runCase(s1, `depth-${i}`, false, () => { safeParseExperimentJson(raw, 4096); return true; });
      } else if (mode === 1) {
        const key = rng.pick(["__proto__", "constructor", "prototype"]);
        const raw = `{"a":{"${key}":{"p":${i}}}}`;
        runCase(s1, `proto-${i}`, false, () => { safeParseExperimentJson(raw, 4096); return true; });
      } else if (mode === 2) {
        const raw = `{"v":${rng.pick(["1e309", "NaN", "Infinity", "{"])},"i":${i}}`;
        runCase(s1, `malformed-${i}`, false, () => { safeParseExperimentJson(raw, 4096); return true; });
      } else if (mode === 3) {
        const cyc = { idx: i }; cyc.self = cyc;
        runCase(s1, `cyc-canon-${i}`, false, () => { canonicalStringify(cyc); return true; });
      } else if (mode === 4) {
        let deep = { i }; for (let d = 0; d < 35 + (i % 20); d += 1) deep = { n: deep };
        runCase(s1, `deep-canon-${i}`, false, () => { canonicalStringify(deep); return true; });
      } else if (mode === 5) {
        const badObj = i % 20 === 5 ? new Date(i) : i % 30 === 5 ? new Map([[String(i), i]]) : new Set([i]);
        runCase(s1, `nonplain-${i}`, false, () => { deepCloneJson(badObj); return true; });
      } else if (mode === 6) {
        const g = Object.defineProperty({}, `g${i}`, { enumerable: true, get() { throw new Error(`boom-${i}`); } });
        runCase(s1, `getter-${i}`, false, () => { deepCloneJson(g); return true; });
      } else if (mode === 7) {
        const v = rng.pick([NaN, Infinity, -Infinity, Symbol(`s${i}`), BigInt(i), () => i]);
        runCase(s1, `nonjson-${i}`, false, () => { deepCloneJson({ v }); return true; });
      } else if (mode === 8) {
        // Unpaired surrogate RFC 3629 conformance (positive property)
        const rawStr = i % 2 === 0 ? `a\uD800b-${i}` : `a\uDC00b-${i}`;
        runCase(s1, `surrogate-${i}`, false, () => {
          const h = sha256Hex(rawStr);
          const inc = new IncrementalSha256();
          inc.updateUtf8(rawStr.slice(0, 2)).updateUtf8(rawStr.slice(2));
          if (h !== inc.digestHex()) throw new Error("SURROGATE_CHUNK_MISMATCH");
          recordCode(s1, "SURROGATE_NORMALIZED_OK");
          return false;
        });
      } else {
        // Oversized UTF-8 rejection
        const big = `{"x":"${"a".repeat(200)}"}`;
        runCase(s1, `oversize-${i}`, false, () => { safeParseExperimentJson(big, 128 + (i % 64)); return true; });
      }
    }
  }

  // ---- SURFACE 2: Experiment Schema & Topology (2,000 cases) ----
  const s2 = "2-schema-topology";
  for (let i = 0; i < 2000; i += 1) {
    const base = cloneJson(baseLabs[i % baseLabs.length]);
    base.metadata.id = `${base.metadata.id}-fuzz-${i}`;
    if (i < 120) {
      base.seed = i + 1;
      runCase(s2, `pos-${i}`, true, () => validateExperimentSpec(base).valid);
    } else {
      const m = i % 10;
      if (m === 0 && base.nodes.length >= 2) {
        base.nodes[1].id = base.nodes[0].id;
      } else if (m === 1 && base.links.length >= 1) {
        base.links[0].sourceId = base.links[0].targetId;
      } else if (m === 2 && base.links.length >= 1) {
        base.links[0].targetId = `missing-node-${i}`;
      } else if (m === 3) {
        base.engineCompatibility = rng.pick([">=0.9.0 <0.10.0", "bad-semver", "", ">=0.8.0-alpha.1 <0.8.0"]);
      } else if (m === 4) {
        base.schemaVersion = rng.pick(["1.4.0", "2.0.0", "0.9.0", "invalid"]);
      } else if (m === 5) {
        base.unexpectedExtraKey = i;
      } else if (m === 6 && base.links.length >= 1) {
        base.links[0].forward.packetLossRate = rng.pick([-0.1, 1.5, 999]);
      } else if (m === 7 && base.nodes.length >= 1) {
        base.nodes[0].position = { x: rng.pick([1e20, -1e20, "bad"]), y: i };
      } else if (m === 8) {
        base.metadata.name = "";
      } else {
        base.termination = { maxVirtualTimeMs: rng.pick([0, -100, 999_999_999_999]) };
      }
      runCase(s2, `neg-${i}`, false, () => {
        const res = validateExperimentSpec(base);
        if (!res.valid) recordCode(s2, res.issues[0]?.code ?? "INVALID");
        return res.valid;
      });
    }
  }

  // ---- SURFACE 3: Faults & Recorded Commands (1,200 cases) ----
  const s3 = "3-faults-commands";
  for (let i = 0; i < 1200; i += 1) {
    const base = cloneJson(LAB_HEALTHY_THREE_TIER.definition);
    base.metadata.id = `f3-${i}`;
    if (i < 80) {
      base.faults = [
        { id: `ft-${i}`, type: "LINK_LATENCY_SPIKE", targetId: base.links[0].id, direction: rng.pick(["BOTH", "FORWARD", "REVERSE"]), atTimeMs: 50 + (i % 200), durationMs: 50, addedLatencyMs: 5 + (i % 20) }
      ];
      runCase(s3, `pos-${i}`, true, () => validateExperimentSpec(base).valid);
    } else {
      const m = i % 8;
      if (m === 0) {
        base.faults = [{ id: `f-${i}`, type: "NODE_CRASH", targetId: "client-1", atTimeMs: 10, params: {} }];
      } else if (m === 1) {
        base.faults = [{ id: `f-${i}`, type: "LINK_DISCONNECT", targetId: base.links[0].id, direction: "SIDEWAYS", atTimeMs: 10, params: {} }];
      } else if (m === 2) {
        base.faults = [{ id: `f-${i}`, type: "NODE_CRASH", targetId: "app-1", atTimeMs: -5 - (i % 20), params: {} }];
      } else if (m === 3) {
        base.faults = [{ id: `f-${i}`, type: "UNKNOWN_FAULT", targetId: "app-1", atTimeMs: 10, params: {} }];
      } else if (m === 4) {
        base.recordedCommands = [
          { commandSeq: 2, atTimeUs: 10_000, afterSeq: 1, action: { kind: "NODE_CRASH", targetId: "app-1", params: {} } },
          { commandSeq: 1, atTimeUs: 5_000, afterSeq: 0, action: { kind: "NODE_CRASH", targetId: "app-1", params: {} } }
        ];
      } else if (m === 5) {
        base.recordedCommands = [
          { commandSeq: 1, atTimeUs: -1, afterSeq: 0, action: { kind: "NODE_CRASH", targetId: "app-1", params: {} } }
        ];
      } else if (m === 6) {
        base.recordedCommands = [
          { commandSeq: 1, atTimeUs: 10_000, afterSeq: -1, action: { kind: "NODE_CRASH", targetId: "app-1", params: {} } }
        ];
      } else {
        base.recordedCommands = [
          { commandSeq: 1, atTimeUs: 10_000, afterSeq: 0, action: { kind: "NODE_CRASH", targetId: "app-1", params: { bloat: "x".repeat(20_000) } } }
        ];
      }
      runCase(s3, `neg-${i}`, false, () => {
        const res = validateExperimentSpec(base);
        if (!res.valid) recordCode(s3, res.issues[0]?.code ?? "INVALID");
        return res.valid;
      });
    }
  }

  // ---- SURFACE 4: Snapshots & Workspace Bundles (1,500 cases) ----
  const s4 = "4-snapshots-bundles";
  for (let i = 0; i < 1500; i += 1) {
    if (i < 60) {
      runCase(s4, `pos-${i}`, true, () => parseWorkspaceBundleJson(JSON.stringify(validBundle)).valid);
    } else {
      const b = cloneJson(validBundle);
      const m = i % 9;
      if (m === 0 && b.checkpoints.length > 0) {
        const flipped = flipHexChar(b.checkpoints[0].snapshot.integrity.snapshotDigest, i);
        b.checkpoints[0].snapshot.integrity.snapshotDigest = flipped;
        b.checkpoints[0].snapshotDigest = flipped;
      } else if (m === 1 && b.checkpoints.length > 0) {
        // Correctly re-hashed but semantically invalid engineVersion! (Integrity != authenticity)
        b.checkpoints[0].snapshot.engineVersion = "0.7.0";
        const rehashed = computeSnapshotV2Digest(b.checkpoints[0].snapshot);
        b.checkpoints[0].snapshot.integrity.snapshotDigest = rehashed;
        b.checkpoints[0].snapshotDigest = rehashed;
      } else if (m === 2 && b.branches.length > 0) {
        b.branches[0].parentBranchId = b.branches[0].branchId;
      } else if (m === 3 && b.branches.length > 0) {
        b.branches[0].forkCheckpointId = `missing-ckpt-${i}`;
      } else if (m === 4 && b.branches.length > 0) {
        b.branches[0].headCheckpointId = `missing-head-${i}`;
      } else if (m === 5 && b.branches.length > 0) {
        b.branches[0].branchTraceSegmentIds = [`missing-seg-${i}`];
      } else if (m === 6 && b.traceSegments.length > 0) {
        b.traceSegments[0].eventsDigest = flipHexChar(b.traceSegments[0].eventsDigest, i);
      } else if (m === 7) {
        b.bundleVersion = "9.9.9";
      } else {
        b.baseExperiment.metadata.id = `mismatch-${i}`;
      }
      runCase(s4, `neg-${i}`, false, () => {
        const res = parseWorkspaceBundleJson(JSON.stringify(b));
        if (!res.valid) {
          recordCode(s4, res.issues[0]?.code ?? "INVALID");
          return false;
        }
        const tl = new TraceLineageStore();
        const cm = new CheckpointManager(tl);
        const bm = new BranchManager(cm, tl);
        bm.loadWorkspaceBundle(res.bundle);
        return true;
      });
    }
  }

  // ---- SURFACE 5: Reproducibility Artifacts & Batch Specs (1,000 cases) ----
  const s5 = "5-artifacts-batches";
  const validBatchObj = {
    batchSchemaVersion: "1.0.0",
    name: "fuzz-batch",
    source: { kind: "EXPERIMENT", experiment: LAB_HEALTHY_THREE_TIER.definition },
    seedSpec: { mode: "LIST", seeds: [1, 2] },
    axes: []
  };
  for (let i = 0; i < 1000; i += 1) {
    if (i < 50) {
      if (i % 2 === 0) {
        runCase(s5, `pos-art-${i}`, true, () => reproduceFromArtifact(validArtifact).canonicalStateHash === validResult.canonicalStateHash);
      } else {
        runCase(s5, `pos-batch-${i}`, true, () => parseBatchSpecJson(JSON.stringify(validBatchObj)).expandedTrials.length === 2);
      }
    } else if (i % 2 === 0) {
      const art = cloneJson(validArtifact);
      const m = i % 5;
      if (m === 0) art.configDigest = flipHexChar(art.configDigest, i);
      else if (m === 1) art.recordedCommandsDigest = flipHexChar(art.recordedCommandsDigest, i);
      else if (m === 2) art.engineVersion = "0.7.0";
      else if (m === 3) art.reproducibilityFormatVersion = "9.0.0";
      else art.branchAncestry = { branchId: "b1", parentBranchId: "trunk", forkCheckpointId: "c1", forkAfterSeq: 5 };
      runCase(s5, `neg-art-${i}`, false, () => { reproduceFromArtifact(art); return true; });
    } else {
      const spec = cloneJson(validBatchObj);
      const m = i % 5;
      if (m === 0) spec.seedSpec = { mode: "RANGE", startSeed: 1, count: 200 };
      else if (m === 1) spec.batchSchemaVersion = "9.0.0";
      else if (m === 2) spec.assertions = [{ id: `a-${i}`, target: { kind: "METRIC", metric: "eval(1)" }, comparator: { op: "EQ", value: 1 } }];
      else if (m === 3) spec.aggregateAssertions = [{ id: `ag-${i}`, aggregation: "PASS_RATE", target: { kind: "RUN_STATUS" }, comparator: { op: "GTE", value: 2.5 }, perRunComparator: { op: "EQ", value: "COMPLETED_BY_CONDITION" } }];
      else spec.extraKey = { ["__proto__"]: { polluted: i } };
      runCase(s5, `neg-batch-${i}`, false, () => { parseBatchSpecJson(JSON.stringify(spec)); return true; });
    }
  }

  // ---- SURFACE 6: CLI Arguments, Flags & Safe JSON (1,000 cases) ----
  const s6 = "6-cli-args-io";
  const cliSpecs = [
    { name: "json", kind: "boolean" },
    { name: "format", kind: "string" },
    { name: "seed", kind: "string" },
    { name: "out", kind: "string" },
    { name: "verify-hash", kind: "string" }
  ];
  for (let i = 0; i < 1000; i += 1) {
    if (i < 60) {
      runCase(s6, `pos-${i}`, true, () => {
        const p = parseCommandArgs(["--json", "--seed", String(i), "--", `pos-${i}.json`], cliSpecs);
        return resolveOutputFormat(p.flags) === "json" && p.positionals[0] === `pos-${i}.json`;
      });
    } else {
      const m = i % 7;
      if (m === 0) runCase(s6, `unk-${i}`, false, () => { parseCommandArgs([`--bogus-${i}`], cliSpecs); return true; });
      else if (m === 1) runCase(s6, `dup-${i}`, false, () => { parseCommandArgs(["--seed", "1", "--seed", String(i)], cliSpecs); return true; });
      else if (m === 2) runCase(s6, `conflict-${i}`, false, () => { resolveOutputFormat(parseCommandArgs(["--json", "--format", "text"], cliSpecs).flags); return true; });
      else if (m === 3) runCase(s6, `badint-${i}`, false, () => { parsePositiveIntFlag(rng.pick(["0", "-1", "1.5", "99999999999999999999", "abc"]), "max-runs"); return true; });
      else if (m === 4) runCase(s6, `badhex-${i}`, false, () => { parseSha256HexFlag(`zz${"0".repeat(62)}`, "verify-hash"); return true; });
      else if (m === 5) runCase(s6, `missing-${i}`, false, () => { parseCommandArgs(["--seed"], cliSpecs); return true; });
      else runCase(s6, `safejson-${i}`, false, () => { safeParseCliJson(`{"__proto__":{"k":${i}}}`, "fuzz", 1024); return true; });
    }
  }

  // ---- SURFACE 7: SDK Lifecycle & Ownership (800 cases) ----
  const s7 = "7-sdk-lifecycle";
  for (let i = 0; i < 800; i += 1) {
    if (i < 40) {
      runCase(s7, `pos-${i}`, true, () => {
        const exp = cloneJson(LAB_HEALTHY_THREE_TIER.definition);
        exp.seed = i + 1;
        const ses = createSimulationSession(exp);
        const r = ses.step();
        ses.dispose();
        return r.eventsProcessed >= 0;
      });
    } else {
      const m = i % 5;
      if (m === 0) {
        runCase(s7, `post-dispose-${i}`, false, () => {
          const ses = createSimulationSession(LAB_HEALTHY_THREE_TIER.definition);
          ses.dispose();
          ses.step();
          return true;
        });
      } else if (m === 1) {
        runCase(s7, `bad-fault-${i}`, false, () => {
          const ses = createSimulationSession(LAB_HEALTHY_THREE_TIER.definition);
          try {
            ses.injectFault({ type: "FAKE_FAULT", targetId: "app-1", params: {} });
            return true;
          } finally {
            ses.dispose();
          }
        });
      } else if (m === 2) {
        runCase(s7, `builder-mut-${i}`, true, () => {
          const node = { id: "app1", kind: "app_server", label: `Orig-${i}`, position: { x: 100, y: 0 }, config: { serviceTimeMs: 4, maxConcurrency: 2, maxQueueDepth: 8 } };
          const def = createExperimentBuilder({ name: `b-${i}`, seed: i + 1 })
            .withTermination({ maxVirtualTimeMs: 100, stopWhenIdle: true })
            .addNode({ id: "c1", kind: "client", label: "C", position: { x: 0, y: 0 }, config: { targetId: "app1", arrivalPattern: "finite_batch", rateRps: 10, maxRequests: 1, requestTimeoutMs: 100, readRatio: 1 } })
            .addNode(node)
            .addLink({ id: "l1", sourceId: "c1", targetId: "app1", forward: { baseLatencyMs: 1, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }, reverse: { baseLatencyMs: 1, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true } })
            .build();
          node.label = "MUTATED";
          return def.nodes.find((n) => n.id === "app1")?.label === `Orig-${i}`;
        });
      } else if (m === 3) {
        runCase(s7, `bad-nowms-${i}`, false, () => {
          const ses = createSimulationSession(LAB_HEALTHY_THREE_TIER.definition);
          try {
            ses.runToCompletion({ maxWallClockMs: 50, nowMs: () => { throw new Error("NOW_BOOM"); } });
            return true;
          } finally {
            ses.dispose();
          }
        });
      } else {
        runCase(s7, `missing-branch-${i}`, false, () => {
          const ses = createSimulationSession(LAB_HEALTHY_THREE_TIER.definition);
          try {
            ses.switchBranch(`no-such-branch-${i}`);
            return true;
          } finally {
            ses.dispose();
          }
        });
      }
    }
  }

  // ---- SURFACE 8: Trace Query / Filter / Protocol Contract Boundaries (1,000 cases) ----
  const s8 = "8-trace-contract-boundaries";
  const traceSes = createSimulationSession(LAB_HEALTHY_THREE_TIER.definition);
  traceSes.runToCompletion();
  for (let i = 0; i < 1000; i += 1) {
    if (i < 50) {
      runCase(s8, `pos-${i}`, true, () => {
        const page = traceSes.queryTrace({ eventType: "REQUEST_GENERATED" }, { offset: 0, limit: 5 });
        return page.events.length <= 5 && page.totalMatched >= page.events.length;
      });
    } else {
      const m = i % 5;
      if (m === 0) runCase(s8, `causal-missing-${i}`, true, () => traceSes.getCausalChain(`missing-trace-${i}`).targetEvent === null);
      else if (m === 1) runCase(s8, `offset-oob-${i}`, true, () => traceSes.queryTrace({}, { offset: 999_999 + i, limit: 10 }).events.length === 0);
      else if (m === 2) runCase(s8, `bad-filter-${i}`, true, () => traceSes.queryTrace({ componentId: `ghost-${i}` }, { offset: 0, limit: 10 }).totalMatched === 0);
      else if (m === 3) runCase(s8, `bad-ckpt-restore-${i}`, false, () => { traceSes.restoreCheckpoint(`missing-${i}`); return true; });
      else runCase(s8, `bad-fork-${i}`, false, () => { traceSes.forkBranch({ fromCheckpointId: `missing-${i}`, name: `f-${i}`, mutations: [] }); return true; });
    }
  }
  traceSes.dispose();

  const durationMs = Number((performance.now() - startedAtMs).toFixed(2));
  const passed =
    overall.unexpectedAcceptance === 0 &&
    overall.unexpectedRejection === 0 &&
    overall.crashed === 0 &&
    overall.timedOut === 0 &&
    overall.attempted >= 10_000;

  const report = {
    schemaVersion: "1.0.0",
    phase: "P8.1",
    masterSeed: `0x${masterSeed.toString(16)}`,
    durationMs,
    passed,
    bombProbe,
    overall,
    bySurface,
    failures
  };

  const outIdx = process.argv.indexOf("--out");
  const outPath = outIdx >= 0 && process.argv[outIdx + 1] ? resolve(repoRoot, process.argv[outIdx + 1]) : null;
  const text = `${JSON.stringify(report, null, 2)}\n`;
  if (outPath) {
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, text, "utf8");
  }
  stdout.write(text);
  if (!passed) {
    stderr.write(`FUZZ_FAILED: unexpectedAcc=${overall.unexpectedAcceptance} unexpectedRej=${overall.unexpectedRejection} crashed=${overall.crashed} timedOut=${overall.timedOut}\n`);
    process.exitCode = 1;
  }
}

run();
