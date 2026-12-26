import { execFileSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import process, { stderr, stdout } from "node:process";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_RESOURCE_LIMITS,
  EventPriority,
  IncrementalSha256,
  PARADOX_CORE_VERSION,
  PrngRegistry,
  SimulationEngine,
  asSimTimeUs,
  canonicalStringify,
  deepCloneJson,
  sha256Hex
} from "../packages/core/dist/index.js";
import { BranchManager, CheckpointManager, TraceLineageStore } from "../packages/branching/dist/index.js";
import {
  LAB_DB_SATURATION_CASCADE,
  LAB_DIRECTIONAL_PARTITION,
  LAB_HEALTHY_THREE_TIER,
  LAB_NODE_CRASH_FAILOVER
} from "../packages/labs/dist/index.js";
import { hydrateExperiment } from "../packages/schema/dist/index.js";
import { TraceStore } from "../packages/trace/dist/index.js";
import { auditOracleDependencies } from "./audit-deps.mjs";
import { runDefectiveFixtureSuite } from "./fixtures/defective-fixtures.mjs";
import { verifyCheckpointAndBranchInvariants } from "./oracles/checkpoint-branch-oracle.mjs";
import { verifyEventOrdering, verifyZeroTimeCycleGuard } from "./oracles/des-ordering-oracle.mjs";
import {
  NIST_FIPS_180_4_VECTORS,
  verifyCanonicalObjectDigest,
  verifyDigestSamples
} from "./oracles/digest-oracle.mjs";
import { verifyFaultsAndResources } from "./oracles/fault-resource-oracle.mjs";
import { rollupResults } from "./oracles/outcomes.mjs";
import { verifyPrngBehavior } from "./oracles/prng-oracle.mjs";
import { verifyAnchorAndSegmentIntegrity, verifyTraceIntegrity } from "./oracles/trace-oracle.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..");

function runDigestChecks() {
  const samples = [];
  for (const vec of NIST_FIPS_180_4_VECTORS) {
    samples.push({
      label: `nist:${vec.label}`,
      input: vec.input,
      expectedDigest: vec.expected,
      actualDigest: sha256Hex(vec.input)
    });
  }
  for (const len of [1, 54, 55, 56, 57, 63, 64, 65, 127, 128, 129]) {
    const s = "z".repeat(len);
    samples.push({ label: `pad:${String(len)}`, input: s, actualDigest: sha256Hex(s) });
  }
  const unicodeCases = [
    ["bmp-greek-cjk", "PARADOX-αβγ-漢字"],
    ["astral-emoji", "😀-𐐷-🚀"],
    ["lone-high-d800", "\uD800"],
    ["lone-high-dbff", "\uDBFF"],
    ["lone-low-dc00", "\uDC00"],
    ["lone-low-dfff", "\uDFFF"],
    ["lone-high-then-ascii", "\uD800a"],
    ["two-lone-high", "\uD800\uD800"],
    ["reversed-pair", "\uDC00\uD800"],
    ["mixed-surrogates", "x\uD83D\uD83D\uDE00\uDC00y"]
  ];
  for (const [label, input] of unicodeCases) {
    samples.push({ label: `utf8:${label}`, input, actualDigest: sha256Hex(input) });
  }

  // Incremental chunk boundary cases
  const splitPair = new IncrementalSha256()
    .updateUtf8("\uD83D")
    .updateUtf8("")
    .updateBytes(new Uint8Array(0));
  const previewDigest = splitPair.digestHex();
  splitPair.updateUtf8("\uDE00");
  samples.push({ label: "chunk:non-destructive-preview-lone-high", input: "\uD83D", actualDigest: previewDigest });
  samples.push({ label: "chunk:rejoined-pair-across-empty-chunks", input: "😀", actualDigest: splitPair.digestHex() });

  const splitHighThenByte = new IncrementalSha256()
    .updateUtf8("\uD83D")
    .updateBytes(new Uint8Array([0x61]));
  samples.push({ label: "chunk:high-surrogate-then-byte", input: "\uD83Da", actualDigest: splitHighThenByte.digestHex() });

  const multiChunkMixed = "a\uD83D\uDE00\uD800\uDC00b";
  const byteByCodeUnit = new IncrementalSha256();
  for (let i = 0; i < multiChunkMixed.length; i += 1) {
    byteByCodeUnit.updateUtf8(multiChunkMixed.slice(i, i + 1));
  }
  samples.push({ label: "chunk:1-code-unit-step", input: multiChunkMixed, actualDigest: byteByCodeUnit.digestHex() });

  const rawObj = { z: [1, true, "é😀", undefined], a: { nested: 42, flag: null, empty: "" } };
  return [
    verifyDigestSamples(samples),
    verifyCanonicalObjectDigest("mixed-object", rawObj, canonicalStringify(rawObj), sha256Hex(canonicalStringify(rawObj)))
  ];
}

function runDesAndCycleChecks() {
  const results = [];
  for (const lab of [LAB_HEALTHY_THREE_TIER, LAB_NODE_CRASH_FAILOVER, LAB_DIRECTIONAL_PARTITION]) {
    const sim = hydrateExperiment(lab.definition);
    sim.engine.initialize();
    const observed = [];
    let maxPendingSeen = 0;
    while (true) {
      const pendingBefore = sim.engine.getPendingEventsCount();
      if (pendingBefore > maxPendingSeen) maxPendingSeen = pendingBefore;
      const stepRes = sim.engine.step();
      if (!stepRes.executed || !stepRes.event) break;
      observed.push({
        timestampUs: stepRes.event.timestampUs,
        priority: stepRes.event.priority,
        seq: stepRes.event.seq
      });
    }
    results.push(
      verifyEventOrdering(observed, {
        maxSameTimestampEvents: sim.engine.limits.maxSameTimestampEvents,
        maxVirtualTimeUs: sim.engine.limits.maxVirtualTimeUs
      })
    );
  }

  // Zero-time cycle guard test
  const maxSame = 25;
  const eng = new SimulationEngine({
    engineVersion: PARADOX_CORE_VERSION,
    experimentSchemaVersion: "1.0.0",
    masterSeed: "cycle-guard-seed",
    limits: { ...DEFAULT_RESOURCE_LIMITS, maxSameTimestampEvents: maxSame }
  });
  eng.registerComponent({
    id: "spin",
    kind: "spinner",
    init(ctx) {
      ctx.schedule({
        timestampUs: asSimTimeUs(100),
        priority: EventPriority.COMPONENT_WORK,
        kind: "spin",
        targetComponentId: "spin",
        causalParentEventId: null
      });
    },
    onEvent(ev, ctx) {
      ctx.schedule({
        timestampUs: ev.timestampUs,
        priority: EventPriority.COMPONENT_WORK,
        kind: "spin",
        targetComponentId: "spin",
        causalParentEventId: ev.eventId
      });
    },
    snapshot: () => ({}),
    restore: () => {}
  });
  const out = eng.runToCompletion();
  results.push(
    verifyZeroTimeCycleGuard({
      status: out.status,
      deterministic: out.status === "ABORTED_LIMIT_EXCEEDED",
      errorCode: out.error?.code,
      eventsProcessed: out.eventsProcessed,
      maxSameTimestampEvents: maxSame
    })
  );
  return results;
}

function runPrngChecks() {
  const regA = new PrngRegistry("p71-prng-seed");
  const regB = new PrngRegistry("p71-prng-seed");
  const sA = regA.getStream("client-1");
  const observedUint32 = Array.from({ length: 500 }, () => sA.nextUint32());

  const isoBaseReg = new PrngRegistry("p71-iso");
  const isoPertReg = new PrngRegistry("p71-iso");
  const isoSibling = isoPertReg.getStream("link-9:reverse");
  for (let i = 0; i < 10_000; i += 1) isoSibling.nextUint32();
  const isolatedBaselineUint32 = Array.from({ length: 100 }, () => isoBaseReg.getStream("client-1").nextUint32());
  const isolatedAfterPerturbUint32 = Array.from({ length: 100 }, () => isoPertReg.getStream("client-1").nextUint32());

  const saved = regA.snapshot();
  const continuedBeforeRestore = Array.from({ length: 100 }, () => sA.nextUint32());
  regB.restore(saved);
  const continuedAfterRestore = Array.from({ length: 100 }, () => regB.getStream("client-1").nextUint32());

  const uniStream = new PrngRegistry("p71-chi-square").getStream("uniform");
  const uniformityFloats = Array.from({ length: 160_000 }, () => uniStream.nextFloat());

  return [
    verifyPrngBehavior({
      masterSeed: "p71-prng-seed",
      streamKey: "client-1",
      observedUint32,
      isolatedBaselineUint32,
      isolatedAfterPerturbUint32,
      continuedBeforeRestore,
      continuedAfterRestore,
      uniformityFloats
    })
  ];
}

function runTraceChecks() {
  // 1. Untruncated healthy lab
  const simHealthy = hydrateExperiment(LAB_HEALTHY_THREE_TIER.definition);
  simHealthy.engine.runToCompletion();
  const resHealthy = verifyTraceIntegrity(simHealthy.trace.snapshot());

  // 2. Truncated ring-buffer lab (force truncation with maxTraceEvents=50)
  const truncatedDef = deepCloneJson(LAB_DB_SATURATION_CASCADE.definition);
  truncatedDef.limits = { ...(truncatedDef.limits ?? {}), maxTraceEvents: 50 };
  const simTrunc = hydrateExperiment(truncatedDef, { traceOverflowPolicy: "RING_BUFFER" });
  simTrunc.engine.runToCompletion();
  const resTrunc = verifyTraceIntegrity(simTrunc.trace.snapshot());

  // 3. Anchor idempotence + digest-only snapshot restore + truncated ancestor propagation
  const a1 = simTrunc.trace.getAnchor();
  const probe = new TraceStore({ maxTraceEvents: 50, overflowPolicy: "RING_BUFFER" });
  probe.restoreAnchor(a1);
  const a2 = probe.getAnchor();

  const lineage = new TraceLineageStore();
  const ckpts = new CheckpointManager(lineage);
  const bm = new BranchManager(ckpts, lineage);
  const { sim: trunkSim } = bm.initTrunkWorkspace(truncatedDef, { traceOverflowPolicy: "RING_BUFFER" });
  trunkSim.engine.initialize();
  for (let i = 0; i < 80; i += 1) {
    if (!trunkSim.engine.step().executed) break;
  }
  const c1 = bm.recordCheckpointOnBranch({
    sim: trunkSim,
    effectiveConfig: truncatedDef,
    branchId: "trunk",
    kind: "MANUAL",
    label: "trunc-ckpt"
  });
  const forked = bm.forkBranch({ parentCheckpointId: c1.checkpointId, name: "child-trunc" });
  const rawCollected = lineage.collectRawBranchTrace({
    branch: forked.branch,
    ancestryForkMarkers: bm.getForkBoundariesForBranch(forked.branch.branchId),
    liveTailTraceStore: forked.sim.trace
  });
  const resAnchorAndSeg = verifyAnchorAndSegmentIntegrity({
    anchorBefore: a1,
    anchorAfterImmediateGet: a2,
    segments: lineage.getAllSegments(),
    collectedTrace: rawCollected
  });

  return [resHealthy, resTrunc, resAnchorAndSeg];
}

function runFaultResourceAndBranchChecks() {
  // Fault & resource check against Lab 04 with recorded live command replay
  const def = deepCloneJson(LAB_DIRECTIONAL_PARTITION.definition);
  const sim = hydrateExperiment(def);
  sim.engine.initialize();
  for (let i = 0; i < 20; i += 1) {
    if (!sim.engine.step().executed) break;
  }
  sim.engine.enqueueLiveCommand({ kind: "LINK_LATENCY_SPIKE", targetId: def.links[0].id, params: { direction: "FORWARD", addedLatencyMs: 20 } });
  let maxPending = 0;
  let maxSameTs = 0;
  let lastTs = -1;
  let sameTs = 0;
  while (true) {
    maxPending = Math.max(maxPending, sim.engine.getPendingEventsCount());
    const r = sim.engine.step();
    if (!r.executed || !r.event) break;
    if (r.event.timestampUs === lastTs) sameTs += 1;
    else {
      lastTs = r.event.timestampUs;
      sameTs = 1;
    }
    maxSameTs = Math.max(maxSameTs, sameTs);
  }
  const snap = sim.engine.snapshot();
  const traceAll = sim.trace.getAll();
  const LINK_FAULT_TRACE_TYPES = new Set([
    "LINK_DISCONNECTED",
    "LINK_RECONNECTED",
    "LINK_LATENCY_SPIKED",
    "LINK_PACKET_LOSS_SET"
  ]);
  const directionObs = def.faults
    .filter((f) => f.type.startsWith("LINK_"))
    .map((f) => {
      const observedDirs = new Set();
      for (const ev of traceAll) {
        if (
          LINK_FAULT_TRACE_TYPES.has(ev.type) &&
          ev.details?.faultId === f.id &&
          typeof ev.stateAfter?.direction === "string"
        ) {
          observedDirs.add(ev.stateAfter.direction);
        }
      }
      return {
        faultId: f.id,
        declaredDirection: f.direction ?? "BOTH",
        affectedDirections: [...observedDirs]
      };
    });
  const resFault = verifyFaultsAndResources({
    nodes: def.nodes,
    links: def.links,
    faults: def.faults,
    recordedCommands: snap.recordedCommands,
    directionObservations: directionObs,
    limits: sim.engine.limits,
    observedUsage: {
      nodes: def.nodes.length,
      links: def.links.length,
      maxPendingEventsSeen: maxPending,
      eventsProcessed: sim.engine.getEventsProcessed(),
      maxSameTimestampEventsSeen: maxSameTs,
      retainedTraceEvents: sim.trace.size,
      endTimeUs: sim.engine.getVirtualTimeUs()
    }
  });

  // 3-level branch tree checkpoint/lineage/immutability verification (D-02, D-03 regression)
  const lineage = new TraceLineageStore();
  const ckpts = new CheckpointManager(lineage);
  const bm = new BranchManager(ckpts, lineage);
  const baseDef = LAB_HEALTHY_THREE_TIER.definition;
  const { sim: trunk } = bm.initTrunkWorkspace(baseDef);
  trunk.engine.initialize();
  for (let i = 0; i < 15; i += 1) trunk.engine.step();
  const cRoot = bm.recordCheckpointOnBranch({ sim: trunk, effectiveConfig: baseDef, branchId: "trunk", kind: "MANUAL", label: "root" });
  const rootDigestBefore = cRoot.snapshot.integrity.snapshotDigest;

  const b1 = bm.forkBranch({
    parentCheckpointId: cRoot.checkpointId,
    name: "b1",
    mutations: [{ kind: "UPDATE_NODE_CAPACITY", targetId: "app-1", maxConcurrency: 6 }]
  });
  for (let i = 0; i < 10; i += 1) b1.sim.engine.step();
  const c1 = bm.recordCheckpointOnBranch({ sim: b1.sim, effectiveConfig: b1.baseCheckpoint.snapshot.effectiveConfig, branchId: b1.branch.branchId, kind: "MANUAL", label: "c1" });

  const b2 = bm.forkBranch({
    parentCheckpointId: c1.checkpointId,
    name: "b2",
    mutations: [{ kind: "UPDATE_NODE_CAPACITY", targetId: "app-1", maxConcurrency: 10 }]
  });
  for (let i = 0; i < 10; i += 1) b2.sim.engine.step();
  const c2 = bm.recordCheckpointOnBranch({ sim: b2.sim, effectiveConfig: b2.baseCheckpoint.snapshot.effectiveConfig, branchId: b2.branch.branchId, kind: "MANUAL", label: "c2" });

  const b3 = bm.forkBranch({
    parentCheckpointId: c2.checkpointId,
    name: "b3",
    mutations: [{ kind: "UPDATE_LINK_PARAMS", targetId: baseDef.links[0].id, direction: "BOTH", baseLatencyMs: 8 }]
  });
  for (let i = 0; i < 10; i += 1) b3.sim.engine.step();
  bm.recordCheckpointOnBranch({ sim: b3.sim, effectiveConfig: b3.baseCheckpoint.snapshot.effectiveConfig, branchId: b3.branch.branchId, kind: "MANUAL", label: "c3" });

  const rootDigestAfter = ckpts.getCheckpoint(cRoot.checkpointId).snapshot.integrity.snapshotDigest;
  const resBranch = verifyCheckpointAndBranchInvariants({
    expectedEngineVersion: PARADOX_CORE_VERSION,
    canonicalStateHash: trunk.engine.getCanonicalStateHash(),
    checkpoints: ckpts.listCheckpoints(baseDef.metadata.id),
    branches: bm.listBranches(baseDef.metadata.id),
    parentImmutabilityChecks: [{ checkpointId: cRoot.checkpointId, digestBefore: rootDigestBefore, digestAfter: rootDigestAfter }]
  });

  return [resFault, resBranch];
}

function main() {
  // 1. Dependency isolation audit + self-test
  execFileSync(process.execPath, [join(here, "audit-deps.test.mjs")], { stdio: "inherit" });
  const depAudit = auditOracleDependencies({ repoRoot, oracleRoot: join(here, "oracles") });
  if (!depAudit.passed) {
    stderr.write(`ORACLE_DEP_AUDIT_FAIL: ${JSON.stringify(depAudit.violations, null, 2)}\n`);
    process.exitCode = 1;
    return;
  }

  // 2. Defective synthetic fixture verification (must catch 100%!)
  const fixtureSuite = runDefectiveFixtureSuite();
  if (!fixtureSuite.allDetected) {
    stderr.write(`DEFECTIVE_FIXTURE_MISS: ${JSON.stringify(fixtureSuite.results.filter((r) => !r.detected), null, 2)}\n`);
    process.exitCode = 1;
    return;
  }

  // 3. Live independent oracle checks against compiled production packages
  const allResults = [
    ...runDigestChecks(),
    ...runDesAndCycleChecks(),
    ...runPrngChecks(),
    ...runTraceChecks(),
    ...runFaultResourceAndBranchChecks()
  ];
  const rollup = rollupResults(allResults);

  const report = {
    phase: "P7.1",
    engineVersion: PARADOX_CORE_VERSION,
    dependencyAudit: depAudit,
    defectiveFixtures: {
      totalFixtures: fixtureSuite.totalFixtures,
      detectedCount: fixtureSuite.detectedCount,
      allDetected: fixtureSuite.allDetected
    },
    liveOracles: rollup
  };
  stdout.write(`${JSON.stringify(report, null, 2)}\n`);

  if (!rollup.allMandatoryPassed) {
    process.exitCode = 1;
  }
}

main();
