import {
  DEFAULT_RESOURCE_LIMITS,
  PARADOX_CORE_VERSION,
  assertSafeJsonStructure,
  canonicalStringify,
  deepCloneJson,
  sha256Hex
} from "@paradox/core";
import { projectExperimentWithMutations } from "@paradox/branching";
import {
  evaluateAssertions,
  evaluateComparator,
  evaluateSingleAssertionOnOutcome,
  isValidComparatorShape,
  resolveMetricValueFromRun,
  rollupAssertionOutcome,
  validateAssertions,
  validateSingleAssertionTarget,
  type EvaluatableSimulationOutcome
} from "./assertions.js";
import { ParadoxSdkError, normalizeToSdkError } from "./errors.js";
import { createMacrotaskYieldScheduler, detectRuntimeKind, resolveHostNowMs } from "./scheduler.js";
import { createSimulationSession } from "./session.js";
import {
  BATCH_LIMIT_CEILINGS,
  BATCH_REPORT_VERSION,
  BATCH_SCHEMA_VERSION,
  SDK_VERSION,
  type AggregateAssertionEvaluation,
  type AggregateBatchAssertion,
  type AggregateBatchAssertionReport,
  type AssertionEvaluation,
  type AssertionOutcome,
  type AssertionReport,
  type BatchExecutionStatus,
  type BatchExperimentSpecV1,
  type BatchParameterAssignment,
  type BatchParameterTarget,
  type BatchReportV1,
  type BatchRunEntry,
  type BatchSeedSpec,
  type BatchTrialOutcome,
  type DeclarativeAssertion,
  type RunBatchOptions,
  type SdkBranchMutation,
  type SdkConsensusClusterReportView,
  type SdkExperimentDefinitionV1,
  type SdkRaftInvariantViolation,
  type SdkRunResultV1,
  type SdkTraceOverflowPolicy
} from "./types.js";
import { validateExperimentSpec } from "./validation.js";

function isUnknownArray(value: unknown): value is readonly unknown[] {
  return Array.isArray(value);
}

function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code <= 0x7f) {
      bytes += 1;
    } else if (code <= 0x7ff) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

interface ExpandedBatchTrial {
  readonly runIndex: number;
  readonly runKey: string;
  readonly seed: string | number;
  readonly assignments: readonly BatchParameterAssignment[];
  readonly mutations: readonly SdkBranchMutation[];
}

function expandSeeds(seedSpec: BatchSeedSpec, maxRuns: number): readonly (string | number)[] {
  if (!seedSpec || typeof seedSpec !== "object") {
    throw new ParadoxSdkError("INVALID_ARGUMENT", "Batch seedSpec must be an object");
  }
  if (seedSpec.mode === "LIST") {
    if (!isUnknownArray(seedSpec.seeds) || seedSpec.seeds.length === 0) {
      throw new ParadoxSdkError("INVALID_ARGUMENT", "Batch seedSpec.seeds must be a non-empty array");
    }
    if (seedSpec.seeds.length > maxRuns) {
      throw new ParadoxSdkError(
        "INVALID_ARGUMENT",
        `Seed count (${String(seedSpec.seeds.length)}) exceeds maxRunsPerBatch (${String(maxRuns)})`
      );
    }
    return seedSpec.seeds.map((s, idx) => {
      if ((typeof s === "string" && s.length > 0) || Number.isSafeInteger(s)) {
        return s;
      }
      throw new ParadoxSdkError(
        "INVALID_ARGUMENT",
        `Invalid seed at seedSpec.seeds[${String(idx)}]: must be non-empty string or safe integer`
      );
    });
  }

  if (seedSpec.mode === "RANGE") {
    const { startSeed, count, step = 1 } = seedSpec;
    if (!Number.isSafeInteger(startSeed) || startSeed < 0) {
      throw new ParadoxSdkError("INVALID_ARGUMENT", "seedSpec.startSeed must be a safe integer >= 0");
    }
    if (!Number.isSafeInteger(count) || count < 1) {
      throw new ParadoxSdkError("INVALID_ARGUMENT", "seedSpec.count must be a safe integer >= 1");
    }
    if (!Number.isSafeInteger(step) || step < 1) {
      throw new ParadoxSdkError("INVALID_ARGUMENT", "seedSpec.step must be a safe integer >= 1");
    }
    if (count > maxRuns) {
      throw new ParadoxSdkError(
        "INVALID_ARGUMENT",
        `Seed range count (${String(count)}) exceeds maxRunsPerBatch (${String(maxRuns)})`
      );
    }
    const list: number[] = [];
    for (let i = 0; i < count; i += 1) {
      const val = startSeed + i * step;
      if (!Number.isSafeInteger(val)) {
        throw new ParadoxSdkError("INVALID_ARGUMENT", "Seed range overflowed Number.MAX_SAFE_INTEGER");
      }
      list.push(val);
    }
    return list;
  }

  throw new ParadoxSdkError("INVALID_ARGUMENT", `Unsupported seedSpec.mode: ${String((seedSpec as { mode?: unknown }).mode)}`);
}

function validateAndCountAxisOptions(axis: BatchParameterTarget, axisIdx: number): number {
  if (!axis || typeof axis !== "object") {
    throw new ParadoxSdkError("INVALID_ARGUMENT", `sweepAxes[${String(axisIdx)}] must be an object`);
  }
  switch (axis.kind) {
    case "NODE_WORKLOAD_RPS":
    case "LINK_LATENCY_MS":
    case "LINK_PACKET_LOSS":
      if (!Array.isArray(axis.values) || axis.values.length === 0) {
        throw new ParadoxSdkError("INVALID_ARGUMENT", `${axis.kind} requires a non-empty values array`);
      }
      for (const v of axis.values) {
        if (typeof v !== "number" || !Number.isFinite(v)) {
          throw new ParadoxSdkError("INVALID_ARGUMENT", `${axis.kind} contains non-finite numeric value`);
        }
      }
      return axis.values.length;
    case "NODE_CAPACITY":
      if (
        axis.field !== "maxConcurrency" &&
        axis.field !== "maxQueueDepth" &&
        axis.field !== "maxConnections"
      ) {
        throw new ParadoxSdkError("INVALID_ARGUMENT", `Unsupported NODE_CAPACITY field: ${String(axis.field)}`);
      }
      if (!Array.isArray(axis.values) || axis.values.length === 0) {
        throw new ParadoxSdkError("INVALID_ARGUMENT", "NODE_CAPACITY requires a non-empty values array");
      }
      return axis.values.length;
    case "REPLICATION_MODE":
      if (
        !Array.isArray(axis.values) ||
        axis.values.length === 0 ||
        !axis.values.every((m) => m === "ASYNC" || m === "SEMI_SYNC" || m === "SYNC_ALL")
      ) {
        throw new ParadoxSdkError("INVALID_ARGUMENT", "REPLICATION_MODE requires valid replication mode values");
      }
      return axis.values.length;
    case "CONSENSUS_ELECTION_TIMEOUT_MS":
      if (
        typeof axis.clusterId !== "string" ||
        axis.clusterId.trim().length === 0 ||
        !Array.isArray(axis.minValues) ||
        !Array.isArray(axis.maxValues) ||
        axis.minValues.length === 0 ||
        axis.minValues.length !== axis.maxValues.length
      ) {
        throw new ParadoxSdkError(
          "INVALID_ARGUMENT",
          "CONSENSUS_ELECTION_TIMEOUT_MS requires clusterId and symmetric non-empty minValues/maxValues arrays"
        );
      }
      return axis.minValues.length;
    case "MUTATION_PRESET":
      if (!isUnknownArray(axis.presets) || axis.presets.length === 0) {
        throw new ParadoxSdkError("INVALID_ARGUMENT", "MUTATION_PRESET requires a non-empty presets array");
      }
      for (const preset of axis.presets) {
        if (!preset || typeof preset.label !== "string" || !isUnknownArray(preset.mutations)) {
          throw new ParadoxSdkError("INVALID_ARGUMENT", "MUTATION_PRESET entry requires label and mutations array");
        }
      }
      return axis.presets.length;
    default:
      throw new ParadoxSdkError(
        "INVALID_ARGUMENT",
        `Unsupported batch sweep axis kind: ${String((axis as { kind?: unknown }).kind)}`
      );
  }
}

function axisOptionToAssignmentAndMutations(
  axis: BatchParameterTarget,
  axisIndex: number,
  optIdx: number,
  baseExperiment: SdkExperimentDefinitionV1 | null
): {
  readonly assignment: BatchParameterAssignment;
  readonly mutations: readonly SdkBranchMutation[];
} {
  switch (axis.kind) {
    case "NODE_WORKLOAD_RPS": {
      const val = axis.values[optIdx]!;
      return {
        assignment: { axisIndex, axisKind: axis.kind, label: `${axis.nodeId}.rateRps=${String(val)}`, value: val },
        mutations: [{ kind: "UPDATE_WORKLOAD_CONFIG", targetId: axis.nodeId, rateRps: val }]
      };
    }
    case "NODE_CAPACITY": {
      const val = axis.values[optIdx]!;
      return {
        assignment: {
          axisIndex,
          axisKind: axis.kind,
          label: `${axis.nodeId}.${axis.field}=${String(val)}`,
          value: val
        },
        mutations: [{ kind: "UPDATE_NODE_CAPACITY", targetId: axis.nodeId, [axis.field]: val }]
      };
    }
    case "LINK_LATENCY_MS": {
      const val = axis.values[optIdx]!;
      return {
        assignment: {
          axisIndex,
          axisKind: axis.kind,
          label: `${axis.linkId}.${axis.direction}.latency=${String(val)}ms`,
          value: val
        },
        mutations: [
          {
            kind: "UPDATE_LINK_PARAMS",
            targetId: axis.linkId,
            direction: axis.direction,
            baseLatencyMs: val
          }
        ]
      };
    }
    case "LINK_PACKET_LOSS": {
      const val = axis.values[optIdx]!;
      return {
        assignment: {
          axisIndex,
          axisKind: axis.kind,
          label: `${axis.linkId}.${axis.direction}.loss=${String(val)}`,
          value: val
        },
        mutations: [
          {
            kind: "UPDATE_LINK_PARAMS",
            targetId: axis.linkId,
            direction: axis.direction,
            packetLossRate: val
          }
        ]
      };
    }
    case "REPLICATION_MODE": {
      const val = axis.values[optIdx]!;
      const ackPolicy =
        axis.writeAckPolicy ??
        (val === "ASYNC" ? "LEADER_ONLY" : val === "SEMI_SYNC" ? "SYNC_QUORUM" : "SYNC_ALL");
      return {
        assignment: {
          axisIndex,
          axisKind: axis.kind,
          label: `${axis.nodeId}.mode=${val}`,
          value: val
        },
        mutations: [
          {
            kind: "UPDATE_REPLICATION_POLICY",
            targetId: axis.nodeId,
            replicationMode: val,
            ...(ackPolicy !== undefined ? { writeAckPolicy: ackPolicy } : {})
          }
        ]
      };
    }
    case "CONSENSUS_ELECTION_TIMEOUT_MS": {
      const minMs = axis.minValues[optIdx]!;
      const maxMs = axis.maxValues[optIdx]!;
      if (!baseExperiment) {
        return {
          assignment: {
            axisIndex,
            axisKind: axis.kind,
            label: `${axis.clusterId}.election=[${String(minMs)},${String(maxMs)}]ms`,
            value: { minMs, maxMs }
          },
          mutations: []
        };
      }
      const clusterNode = baseExperiment.nodes.find(
        (n) => n.kind === "raft_node" && n.config.clusterId === axis.clusterId
      );
      if (!clusterNode) {
        throw new ParadoxSdkError(
          "INVALID_ARGUMENT",
          `Consensus cluster "${axis.clusterId}" referenced in sweepAxes does not exist in base experiment`
        );
      }
      return {
        assignment: {
          axisIndex,
          axisKind: axis.kind,
          label: `${axis.clusterId}.election=[${String(minMs)},${String(maxMs)}]ms`,
          value: { minMs, maxMs }
        },
        mutations: [
          {
            kind: "UPDATE_CONSENSUS_CONFIG",
            targetId: clusterNode.id,
            applyToCluster: true,
            electionTimeoutMinMs: minMs,
            electionTimeoutMaxMs: maxMs,
            ...(axis.heartbeatIntervalMs !== undefined ? { heartbeatIntervalMs: axis.heartbeatIntervalMs } : {})
          }
        ]
      };
    }
    case "MUTATION_PRESET": {
      const preset = axis.presets[optIdx]!;
      return {
        assignment: {
          axisIndex,
          axisKind: axis.kind,
          label: preset.label,
          value: preset.label
        },
        mutations: deepCloneJson(preset.mutations)
      };
    }
  }
}

export function validateAggregateAssertions(raw: unknown): readonly AggregateBatchAssertion[] {
  try {
    assertSafeJsonStructure(raw);
  } catch (err) {
    throw normalizeToSdkError(err, "INVALID_ARGUMENT");
  }
  if (!Array.isArray(raw)) {
    throw new ParadoxSdkError("INVALID_ARGUMENT", "aggregateAssertions must be an array");
  }
  if (raw.length > BATCH_LIMIT_CEILINGS.maxAggregateAssertionsPerBatch) {
    throw new ParadoxSdkError(
      "INVALID_ARGUMENT",
      `aggregateAssertions count (${String(raw.length)}) exceeds ceiling (${String(BATCH_LIMIT_CEILINGS.maxAggregateAssertionsPerBatch)})`
    );
  }
  return raw.map((entry, idx) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new ParadoxSdkError("INVALID_ARGUMENT", `aggregateAssertions[${String(idx)}] must be an object`);
    }
    const obj = entry as Record<string, unknown>;
    if (typeof obj.id !== "string" || obj.id.trim().length === 0) {
      throw new ParadoxSdkError("INVALID_ARGUMENT", `aggregateAssertions[${String(idx)}] requires non-empty id`);
    }
    if (
      obj.scope !== "ALL_RUNS" &&
      obj.scope !== "PASS_RATE" &&
      obj.scope !== "MEAN" &&
      obj.scope !== "MIN" &&
      obj.scope !== "MAX"
    ) {
      throw new ParadoxSdkError("INVALID_ARGUMENT", `aggregateAssertions "${obj.id}" has invalid scope`);
    }
    if (!validateSingleAssertionTarget(obj.target)) {
      throw new ParadoxSdkError("INVALID_ARGUMENT", `aggregateAssertions "${obj.id}" has invalid target`);
    }
    if (!isValidComparatorShape(obj.comparator)) {
      throw new ParadoxSdkError("INVALID_ARGUMENT", `aggregateAssertions "${obj.id}" has invalid comparator`);
    }
    if (obj.perRunComparator !== undefined && !isValidComparatorShape(obj.perRunComparator)) {
      throw new ParadoxSdkError("INVALID_ARGUMENT", `aggregateAssertions "${obj.id}" has invalid perRunComparator`);
    }
    const target = obj.target;
    const needsPerRunComparatorForPassRate =
      obj.scope === "PASS_RATE" &&
      (target.kind === "RUN_STATUS" ||
        target.kind === "METRIC" ||
        target.kind === "CANONICAL_HASH" ||
        (target.kind === "CONSENSUS_INVARIANT" && target.check === "MIN_MAX_TERM") ||
        (target.kind === "REPLICATION_INVARIANT" && target.check === "MAX_OBSERVED_LAG_OPS"));
    if (needsPerRunComparatorForPassRate && obj.perRunComparator === undefined) {
      throw new ParadoxSdkError(
        "INVALID_ARGUMENT",
        `aggregateAssertions "${obj.id}" with scope PASS_RATE and target kind "${target.kind}" requires perRunComparator`
      );
    }
    if (
      obj.minCompletedRunsFraction !== undefined &&
      (typeof obj.minCompletedRunsFraction !== "number" ||
        !Number.isFinite(obj.minCompletedRunsFraction) ||
        obj.minCompletedRunsFraction < 0 ||
        obj.minCompletedRunsFraction > 1)
    ) {
      throw new ParadoxSdkError(
        "INVALID_ARGUMENT",
        `aggregateAssertions "${obj.id}" minCompletedRunsFraction must be in [0, 1]`
      );
    }
    return deepCloneJson(obj) as unknown as AggregateBatchAssertion;
  });
}

export interface ValidatedBatchPlan {
  readonly spec: BatchExperimentSpecV1;
  readonly baseExperiment: SdkExperimentDefinitionV1 | null;
  readonly specDigest: string;
  readonly maxRunsPerBatch: number;
  readonly maxTotalEventsPerBatch: number;
  readonly traceOverflowPolicy: SdkTraceOverflowPolicy;
  readonly failFast: boolean;
  readonly failOnNotApplicable: boolean;
  readonly perRunAssertions: readonly DeclarativeAssertion[];
  readonly aggregateAssertions: readonly AggregateBatchAssertion[];
  readonly expandedTrials: readonly {
    readonly trial: ExpandedBatchTrial;
    readonly experiment: SdkExperimentDefinitionV1 | null;
  }[];
}

export function validateBatchSpec(
  rawSpec: unknown,
  options: Pick<RunBatchOptions, "maxRunsOverride" | "extraAssertions" | "failFast" | "failOnNotApplicable" | "resolveLab"> = {}
): ValidatedBatchPlan {
  if (!rawSpec || typeof rawSpec !== "object" || Array.isArray(rawSpec)) {
    throw new ParadoxSdkError("INVALID_ARGUMENT", "BatchExperimentSpecV1 must be a non-null JSON object");
  }
  try {
    assertSafeJsonStructure(rawSpec);
  } catch (err) {
    throw normalizeToSdkError(err, "INVALID_ARGUMENT");
  }

  const cloned = deepCloneJson(rawSpec) as Partial<BatchExperimentSpecV1>;
  if (cloned.batchSchemaVersion !== BATCH_SCHEMA_VERSION) {
    throw new ParadoxSdkError(
      "INCOMPATIBLE_SCHEMA",
      `Unsupported batchSchemaVersion: ${String(cloned.batchSchemaVersion)}`
    );
  }
  if (typeof cloned.name !== "string" || cloned.name.trim().length === 0) {
    throw new ParadoxSdkError("INVALID_ARGUMENT", "Batch specification requires a non-empty name");
  }

  const runLimits = cloned.runLimits ?? {};
  const requestedMaxRuns = options.maxRunsOverride ?? runLimits.maxRunsPerBatch ?? BATCH_LIMIT_CEILINGS.defaultMaxRunsPerBatch;
  if (!Number.isSafeInteger(requestedMaxRuns) || requestedMaxRuns < 1 || requestedMaxRuns > BATCH_LIMIT_CEILINGS.hardMaxRunsPerBatch) {
    throw new ParadoxSdkError(
      "INVALID_ARGUMENT",
      `maxRunsPerBatch (${String(requestedMaxRuns)}) must be an integer in [1, ${String(BATCH_LIMIT_CEILINGS.hardMaxRunsPerBatch)}]`
    );
  }

  const requestedTotalEvents = runLimits.maxTotalEventsPerBatch ?? BATCH_LIMIT_CEILINGS.defaultMaxTotalEventsPerBatch;
  if (
    !Number.isSafeInteger(requestedTotalEvents) ||
    requestedTotalEvents < 1 ||
    requestedTotalEvents > BATCH_LIMIT_CEILINGS.hardMaxTotalEventsPerBatch
  ) {
    throw new ParadoxSdkError(
      "INVALID_ARGUMENT",
      `maxTotalEventsPerBatch (${String(requestedTotalEvents)}) must be an integer in [1, ${String(BATCH_LIMIT_CEILINGS.hardMaxTotalEventsPerBatch)}]`
    );
  }

  if (runLimits.maxVirtualTimeMs !== undefined && (!Number.isFinite(runLimits.maxVirtualTimeMs) || runLimits.maxVirtualTimeMs <= 0)) {
    throw new ParadoxSdkError("INVALID_ARGUMENT", "runLimits.maxVirtualTimeMs must be finite and > 0");
  }
  if (
    runLimits.maxSimulationEvents !== undefined &&
    (!Number.isSafeInteger(runLimits.maxSimulationEvents) || runLimits.maxSimulationEvents < 1)
  ) {
    throw new ParadoxSdkError("INVALID_ARGUMENT", "runLimits.maxSimulationEvents must be a safe integer >= 1");
  }

  const traceOverflowPolicy: SdkTraceOverflowPolicy = runLimits.traceOverflowPolicy ?? "RING_BUFFER";
  if (traceOverflowPolicy !== "RING_BUFFER" && traceOverflowPolicy !== "HALT_ON_LIMIT") {
    throw new ParadoxSdkError("INVALID_ARGUMENT", `Unsupported traceOverflowPolicy: ${String(traceOverflowPolicy)}`);
  }

  const axes = cloned.sweepAxes ?? [];
  if (!isUnknownArray(axes)) {
    throw new ParadoxSdkError("INVALID_ARGUMENT", "sweepAxes must be an array");
  }
  if (axes.length > BATCH_LIMIT_CEILINGS.maxAxesPerBatch) {
    throw new ParadoxSdkError(
      "INVALID_ARGUMENT",
      `sweepAxes length (${String(axes.length)}) exceeds maxAxesPerBatch (${String(BATCH_LIMIT_CEILINGS.maxAxesPerBatch)})`
    );
  }

  const seeds = expandSeeds(cloned.seedSpec as BatchSeedSpec, requestedMaxRuns);
  const axisLengths = axes.map((a, idx) => validateAndCountAxisOptions(a, idx));

  let totalRuns = seeds.length;
  for (const len of axisLengths) {
    totalRuns *= len;
    if (totalRuns > requestedMaxRuns) {
      throw new ParadoxSdkError(
        "INVALID_ARGUMENT",
        `Cartesian batch sweep expansion exceeds maxRunsPerBatch (${String(requestedMaxRuns)})`
      );
    }
  }

  let resolvedBase: SdkExperimentDefinitionV1 | null = null;
  if (!cloned.source || typeof cloned.source !== "object") {
    throw new ParadoxSdkError("INVALID_ARGUMENT", "Batch specification requires source");
  }
  if (cloned.source.kind === "EXPERIMENT") {
    const val = validateExperimentSpec(cloned.source.experiment);
    if (!val.valid || !val.compatible || !val.normalizedExperiment) {
      const firstErr = val.issues.find((i) => i.severity === "error");
      throw new ParadoxSdkError(
        !val.compatible ? "INCOMPATIBLE_SCHEMA" : "INVALID_EXPERIMENT",
        firstErr?.message ?? "Batch base experiment failed validation"
      );
    }
    resolvedBase = val.normalizedExperiment;
  } else if (cloned.source.kind === "LAB") {
    if (typeof cloned.source.labId !== "string" || cloned.source.labId.trim().length === 0) {
      throw new ParadoxSdkError("INVALID_ARGUMENT", "Batch LAB source requires non-empty labId");
    }
    if (options.resolveLab) {
      const labDef = options.resolveLab(cloned.source.labId);
      if (!labDef) {
        throw new ParadoxSdkError("INVALID_ARGUMENT", `Unknown reference laboratory: "${cloned.source.labId}"`);
      }
      const val = validateExperimentSpec(labDef);
      if (!val.valid || !val.compatible || !val.normalizedExperiment) {
        throw new ParadoxSdkError("INVALID_EXPERIMENT", "Resolved laboratory failed schema validation");
      }
      resolvedBase = val.normalizedExperiment;
    }
  } else if (cloned.source.kind === "EXPERIMENT_FILE") {
    if (typeof cloned.source.path !== "string" || cloned.source.path.trim().length === 0) {
      throw new ParadoxSdkError("INVALID_ARGUMENT", "Batch EXPERIMENT_FILE source requires non-empty path");
    }
  } else {
    throw new ParadoxSdkError(
      "INVALID_ARGUMENT",
      `Unsupported batch source.kind: ${String((cloned.source as { kind?: unknown }).kind)}`
    );
  }

  const baseAssertions = cloned.assertions !== undefined ? validateAssertions(cloned.assertions) : [];
  const extraAssertions = options.extraAssertions !== undefined ? validateAssertions(options.extraAssertions) : [];
  const combinedAssertions = [...baseAssertions, ...extraAssertions];
  if (combinedAssertions.length > BATCH_LIMIT_CEILINGS.maxAssertionsPerRun) {
    throw new ParadoxSdkError(
      "INVALID_ARGUMENT",
      `Combined per-run assertions (${String(combinedAssertions.length)}) exceed ${String(BATCH_LIMIT_CEILINGS.maxAssertionsPerRun)}`
    );
  }

  const aggregateAssertions =
    cloned.aggregateAssertions !== undefined ? validateAggregateAssertions(cloned.aggregateAssertions) : [];

  // Pre-build deterministic lexical (axisIndexOrder, seedOrder) combinations
  let combos: { readonly assignments: BatchParameterAssignment[]; readonly mutations: SdkBranchMutation[] }[] = [
    { assignments: [], mutations: [] }
  ];
  for (let axisIdx = 0; axisIdx < axes.length; axisIdx += 1) {
    const axis = axes[axisIdx]!;
    const len = axisLengths[axisIdx]!;
    const nextCombos: { readonly assignments: BatchParameterAssignment[]; readonly mutations: SdkBranchMutation[] }[] = [];
    for (const prefix of combos) {
      for (let optIdx = 0; optIdx < len; optIdx += 1) {
        const mapped = axisOptionToAssignmentAndMutations(axis, axisIdx, optIdx, resolvedBase);
        nextCombos.push({
          assignments: [...prefix.assignments, mapped.assignment],
          mutations: [...prefix.mutations, ...mapped.mutations]
        });
      }
    }
    combos = nextCombos;
  }

  const baseForRunLimits: SdkExperimentDefinitionV1 | null = resolvedBase
    ? {
        ...resolvedBase,
        termination: {
          ...resolvedBase.termination,
          ...(runLimits.maxVirtualTimeMs !== undefined ? { maxVirtualTimeMs: runLimits.maxVirtualTimeMs } : {})
        },
        ...(runLimits.maxSimulationEvents !== undefined
          ? {
              limits: {
                ...(resolvedBase.limits ?? {}),
                maxSimulationEvents: runLimits.maxSimulationEvents
              }
            }
          : {})
      }
    : null;

  // Validate projected experiment once per unique axis combo (not redundantly per seed)
  const projectedByCombo = baseForRunLimits
    ? combos.map((c) => {
        let projected: SdkExperimentDefinitionV1;
        try {
          projected =
            c.mutations.length > 0
              ? projectExperimentWithMutations(
                  baseForRunLimits as unknown as Parameters<typeof projectExperimentWithMutations>[0],
                  c.mutations as unknown as Parameters<typeof projectExperimentWithMutations>[1]
                )
              : baseForRunLimits;
        } catch (err) {
          throw normalizeToSdkError(err, "INVALID_ARGUMENT");
        }
        const val = validateExperimentSpec(projected);
        if (!val.valid || !val.compatible || !val.normalizedExperiment) {
          const firstErr = val.issues.find((i) => i.severity === "error");
          throw new ParadoxSdkError(
            "INVALID_ARGUMENT",
            `Sweep configuration failed validation: ${firstErr?.message ?? "invalid topology"}`
          );
        }
        return val.normalizedExperiment;
      })
    : combos.map(() => null);

  const expandedTrials: ValidatedBatchPlan["expandedTrials"][number][] = [];
  let runIndex = 0;
  for (let comboIdx = 0; comboIdx < combos.length; comboIdx += 1) {
    const combo = combos[comboIdx]!;
    const projExp = projectedByCombo[comboIdx]!;
    for (const seed of seeds) {
      const axisPart =
        combo.assignments.length > 0 ? combo.assignments.map((a) => a.label).join("|") : "baseline";
      const trialExp: SdkExperimentDefinitionV1 | null = projExp
        ? { ...projExp, seed }
        : null;
      expandedTrials.push({
        trial: {
          runIndex,
          runKey: `${axisPart}#seed=${String(seed)}`,
          seed,
          assignments: combo.assignments,
          mutations: combo.mutations
        },
        experiment: trialExp
      });
      runIndex += 1;
    }
  }

  const normalizedSpec = cloned as BatchExperimentSpecV1;
  return {
    spec: normalizedSpec,
    baseExperiment: resolvedBase,
    specDigest: sha256Hex(canonicalStringify(normalizedSpec)),
    maxRunsPerBatch: requestedMaxRuns,
    maxTotalEventsPerBatch: requestedTotalEvents,
    traceOverflowPolicy,
    failFast: options.failFast ?? normalizedSpec.failFast ?? false,
    failOnNotApplicable: options.failOnNotApplicable ?? normalizedSpec.failOnNotApplicable ?? true,
    perRunAssertions: combinedAssertions,
    aggregateAssertions,
    expandedTrials
  };
}

export function parseBatchSpecJson(
  jsonText: string,
  maxBytes: number = BATCH_LIMIT_CEILINGS.maxBatchSweepSpecBytes,
  options?: Pick<RunBatchOptions, "maxRunsOverride" | "extraAssertions" | "failFast" | "failOnNotApplicable" | "resolveLab">
): ValidatedBatchPlan {
  if (typeof jsonText !== "string") {
    throw new ParadoxSdkError("INVALID_ARGUMENT", "Batch spec JSON must be a string");
  }
  if (utf8ByteLength(jsonText) > maxBytes) {
    throw new ParadoxSdkError(
      "INVALID_ARGUMENT",
      `Batch specification exceeds ${String(maxBytes)} byte limit`,
      { causeCode: "IMPORT_TOO_LARGE" }
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch (err) {
    throw new ParadoxSdkError(
      "INVALID_ARGUMENT",
      `Invalid batch specification JSON: ${err instanceof Error ? err.message : String(err)}`
    );
  }
  return validateBatchSpec(parsed, options);
}

function toBatchRunEntry(input: {
  readonly trial: ExpandedBatchTrial;
  readonly result: SdkRunResultV1;
  readonly assertions: AssertionReport | null;
}): BatchRunEntry {
  const { trial, result, assertions } = input;
  const trialOutcome: BatchTrialOutcome =
    result.termination.status === "COMPLETED_BY_CONDITION"
      ? "COMPLETED"
      : result.termination.status === "ABORTED_LIMIT_EXCEEDED"
        ? "RESOURCE_LIMIT"
        : result.termination.status === "ABORTED_USER_CANCEL" ||
            result.termination.status === "ABORTED_SAFETY_TIMEOUT"
          ? "CANCELLED"
          : "FAILED_INTERNAL";

  const retainedViolations: SdkRaftInvariantViolation[] = [];
  let totalViolations = 0;
  let summaryTruncated = false;

  const consensusClusterSummaries = result.consensusReports.map((c) => {
    totalViolations += c.invariantReport.violationCount;
    if (c.invariantReport.violationsTruncated) {
      summaryTruncated = true;
    }
    for (const v of c.invariantReport.violations) {
      if (retainedViolations.length < BATCH_LIMIT_CEILINGS.maxViolationsRetainedPerBatchRun) {
        retainedViolations.push(v);
      } else {
        summaryTruncated = true;
      }
    }
    return {
      clusterId: c.clusterId,
      observationCount: c.invariantReport.observationCount,
      violationCount: c.invariantReport.violationCount,
      incompleteEvidence: c.invariantReport.incompleteEvidence,
      maxTermObserved: Math.max(
        0,
        ...c.invariantReport.electionHistory.map((e) => e.term),
        ...c.observedLeaders.map((l) => l.term),
        ...Object.keys(c.invariantReport.leadersByTerm).map((k) => Number(k) || 0)
      ),
      observedLeaderCount: c.observedLeaders.filter((l) => !l.staleRelativeToMaxTerm).length
    };
  });

  if (totalViolations > retainedViolations.length) {
    summaryTruncated = true;
  }

  return {
    runIndex: trial.runIndex,
    runKey: trial.runKey,
    trialOutcome,
    effectiveSeed: trial.seed,
    parameterAssignments: trial.assignments,
    configDigest: result.reproducibility.configDigest,
    recordedCommandsDigest: result.reproducibility.recordedCommandsDigest,
    canonicalStateHash: result.canonicalStateHash,
    traceDigest: result.traceDigest,
    termination: result.termination,
    metrics: result.metrics,
    replicationSummary: result.replicationSummary,
    replicationMaxLagEntries: result.replicationMaxLagEntries,
    consensusViolationsRetained: retainedViolations,
    consensusViolationsTotal: totalViolations,
    violationsSummaryTruncated: summaryTruncated,
    consensusClusterSummaries,
    assertions,
    executionTelemetry: result.executionTelemetry
  };
}

function makeSkippedEntry(trial: ExpandedBatchTrial, outcome: BatchTrialOutcome): BatchRunEntry {
  return {
    runIndex: trial.runIndex,
    runKey: trial.runKey,
    trialOutcome: outcome,
    effectiveSeed: trial.seed,
    parameterAssignments: trial.assignments,
    configDigest: null,
    recordedCommandsDigest: null,
    canonicalStateHash: null,
    traceDigest: null,
    termination: null,
    metrics: null,
    replicationSummary: null,
    replicationMaxLagEntries: null,
    consensusViolationsRetained: [],
    consensusViolationsTotal: 0,
    violationsSummaryTruncated: false,
    consensusClusterSummaries: [],
    assertions: null,
    executionTelemetry: null
  };
}

function entryToEvaluatableOutcome(entry: BatchRunEntry): EvaluatableSimulationOutcome | null {
  if (!entry.termination || !entry.metrics || !entry.traceDigest || entry.canonicalStateHash === null) {
    return null;
  }
  const consensusReports: SdkConsensusClusterReportView[] = entry.consensusClusterSummaries.map((cs) => {
    const clusterViolations = entry.consensusViolationsRetained.filter((v) => v.clusterId === cs.clusterId);
    const observedLeaders = Array.from({ length: cs.observedLeaderCount }, (_, idx) => ({
      nodeId: `leader-${String(idx)}`,
      term: cs.maxTermObserved,
      reachablePeersCount: 0,
      clusterSize: 0,
      quorumSize: 0,
      staleRelativeToMaxTerm: false
    }));
    const leadersByTerm: Record<string, string> =
      cs.maxTermObserved > 0 && cs.observedLeaderCount > 0 ? { [String(cs.maxTermObserved)]: "observed" } : {};

    return {
      clusterId: cs.clusterId,
      branchId: "trunk",
      memberIds: [],
      quorumSize: 0,
      observedLeaders,
      invariantReport: {
        clusterId: cs.clusterId,
        branchId: "trunk",
        observationCount: cs.observationCount,
        violationCount: cs.violationCount,
        violationsTruncated: entry.violationsSummaryTruncated,
        violationsDroppedCount: Math.max(0, cs.violationCount - clusterViolations.length),
        incompleteEvidence: cs.incompleteEvidence,
        evidenceGaps: cs.incompleteEvidence ? ["incomplete_evidence"] : [],
        leadersByTerm,
        electionHistory: [],
        committedCount: 0,
        appliedCount: 0,
        violations: clusterViolations
      }
    };
  });

  return {
    complete: entry.termination.status === "COMPLETED_BY_CONDITION",
    canonicalStateHash: entry.canonicalStateHash,
    termination: entry.termination,
    traceDigest: entry.traceDigest,
    metrics: entry.metrics,
    replicationSummary: entry.replicationSummary,
    replicationMaxLagEntries: entry.replicationMaxLagEntries,
    consensusReports
  };
}

function evaluateAggregateBatchAssertions(input: {
  readonly runs: readonly BatchRunEntry[];
  readonly scheduledRunCount: number;
  readonly aggregateAssertions: readonly AggregateBatchAssertion[];
  readonly defaultFailOnNotApplicable: boolean;
}): AggregateBatchAssertionReport | null {
  if (input.aggregateAssertions.length === 0) {
    return null;
  }
  const completedRuns = input.runs.filter((r) => r.trialOutcome === "COMPLETED");
  const executedRuns = input.runs.filter((r) => entryToEvaluatableOutcome(r) !== null);
  const completedFraction =
    input.scheduledRunCount > 0 ? completedRuns.length / input.scheduledRunCount : 0;

  const evaluations: AggregateAssertionEvaluation[] = input.aggregateAssertions.map((agg) => {
    const minFraction = agg.minCompletedRunsFraction ?? 1.0;
    const allowAborted = agg.allowAbortedRuns === true;
    const failOnNa = agg.failOnNotApplicable ?? input.defaultFailOnNotApplicable;

    const finish = (
      outcome: AssertionOutcome,
      reasonCode: string,
      message: string,
      observedValue?: unknown,
      evalCount = completedRuns.length
    ): AggregateAssertionEvaluation => ({
      id: agg.id,
      ...(agg.description !== undefined ? { description: agg.description } : {}),
      scope: agg.scope,
      outcome,
      passed: outcome === "PASS" || (outcome === "NOT_APPLICABLE" && !failOnNa),
      reasonCode,
      message,
      ...(observedValue !== undefined ? { observedValue } : {}),
      completedRunsEvaluated: evalCount,
      totalScheduledRuns: input.scheduledRunCount
    });

    if (!allowAborted && completedFraction < minFraction) {
      return finish(
        "INCONCLUSIVE",
        "INSUFFICIENT_COMPLETED_RUNS",
        `Completed runs fraction ${completedFraction.toFixed(3)} is below required minCompletedRunsFraction ${minFraction.toFixed(3)}`,
        completedFraction
      );
    }

    const candidates = allowAborted ? executedRuns : completedRuns;
    if (candidates.length === 0) {
      return finish(
        "INCONCLUSIVE",
        "NO_EVALUATABLE_RUNS",
        "Zero completed/executed trials available to evaluate aggregate assertion",
        undefined,
        0
      );
    }

    if (agg.scope === "ALL_RUNS" || agg.scope === "PASS_RATE") {
      const rule: DeclarativeAssertion = {
        id: agg.id,
        target: agg.target,
        ...(agg.scope === "ALL_RUNS"
          ? { when: agg.comparator }
          : agg.perRunComparator !== undefined
            ? { when: agg.perRunComparator }
            : {}),
        failOnAborted: !allowAborted,
        failOnNotApplicable: failOnNa
      };
      const evals: AssertionEvaluation[] = candidates.map((r) => {
        const view = entryToEvaluatableOutcome(r)!;
        return evaluateSingleAssertionOnOutcome(view, rule, failOnNa);
      });

      if (agg.scope === "ALL_RUNS") {
        const worst = rollupAssertionOutcome(evals.map((e) => e.outcome));
        const failIdx = evals.findIndex((e) => e.outcome === worst);
        const sample = failIdx >= 0 ? evals[failIdx]! : evals[0]!;
        if (worst === "PASS") {
          return finish(
            "PASS",
            "ALL_RUNS_PASSED",
            `All ${String(candidates.length)} runs passed aggregate rule "${agg.id}"`,
            candidates.length,
            candidates.length
          );
        }
        return finish(
          worst,
          sample.reasonCode,
          `Aggregate ALL_RUNS "${agg.id}" hit ${worst} at run[${String(candidates[failIdx]!.runIndex)}]: ${sample.message}`,
          sample.observedValue,
          candidates.length
        );
      }

      const firstError = evals.find((e) => e.outcome === "ERROR");
      if (firstError) {
        return finish("ERROR", firstError.reasonCode, firstError.message, undefined, candidates.length);
      }
      if (evals.every((e) => e.outcome === "NOT_APPLICABLE")) {
        return finish(
          "NOT_APPLICABLE",
          "NOT_APPLICABLE_ACROSS_ALL_RUNS",
          `Target was NOT_APPLICABLE across all ${String(candidates.length)} runs`,
          undefined,
          candidates.length
        );
      }
      if (evals.some((e) => e.outcome === "INCONCLUSIVE")) {
        return finish(
          "INCONCLUSIVE",
          "INCONCLUSIVE_RUN_IN_PASS_RATE",
          "One or more candidate runs produced INCONCLUSIVE evidence for PASS_RATE calculation",
          undefined,
          candidates.length
        );
      }
      const applicableEvals = !failOnNa
        ? evals.filter((e) => e.outcome !== "NOT_APPLICABLE")
        : evals;
      const denom = applicableEvals.length > 0 ? applicableEvals.length : candidates.length;
      const passRate = applicableEvals.filter((e) => e.outcome === "PASS").length / denom;
      const cmp = evaluateComparator(passRate, agg.comparator);
      if (!cmp.ok) {
        return finish("ERROR", cmp.code, cmp.message, passRate, denom);
      }
      return finish(
        cmp.matched ? "PASS" : "FAIL",
        cmp.matched ? "PASS_RATE_SATISFIED" : "PASS_RATE_VIOLATED",
        `Observed pass rate=${passRate.toFixed(4)} across ${String(denom)} runs (expected ${cmp.summary})`,
        passRate,
        candidates.length
      );
    }

    // Numeric reduction: MEAN, MIN, MAX
    const numericVals: number[] = [];
    for (const r of candidates) {
      const view = entryToEvaluatableOutcome(r)!;
      if (agg.target.kind === "METRIC") {
        const res = resolveMetricValueFromRun(view, agg.target);
        if (res.status !== "OK") {
          return finish(res.status, res.code, `Run[${String(r.runIndex)}]: ${res.message}`, undefined, candidates.length);
        }
        numericVals.push(res.value);
      } else {
        const res = evaluateSingleAssertionOnOutcome(
          view,
          { id: agg.id, target: agg.target, when: agg.comparator, failOnAborted: !allowAborted },
          failOnNa
        );
        if (res.outcome === "ERROR" || res.outcome === "INCONCLUSIVE" || res.outcome === "NOT_APPLICABLE") {
          return finish(
            res.outcome,
            res.reasonCode,
            `Run[${String(r.runIndex)}]: ${res.message}`,
            undefined,
            candidates.length
          );
        }
        if (typeof res.observedValue !== "number" || !Number.isFinite(res.observedValue)) {
          return finish(
            "ERROR",
            "NON_NUMERIC_AGGREGATE_TARGET",
            `Aggregate "${agg.scope}" requires numeric observed values`,
            res.observedValue,
            candidates.length
          );
        }
        numericVals.push(res.observedValue);
      }
    }

    let reduced: number;
    if (agg.scope === "MEAN") {
      reduced = numericVals.reduce((a, b) => a + b, 0) / numericVals.length;
    } else if (agg.scope === "MIN") {
      reduced = Math.min(...numericVals);
    } else {
      reduced = Math.max(...numericVals);
    }

    const cmp = evaluateComparator(reduced, agg.comparator);
    if (!cmp.ok) {
      return finish("ERROR", cmp.code, cmp.message, reduced, candidates.length);
    }
    return finish(
      cmp.matched ? "PASS" : "FAIL",
      cmp.matched ? "AGGREGATE_THRESHOLD_SATISFIED" : "AGGREGATE_THRESHOLD_VIOLATED",
      `${agg.scope}=${String(reduced)} across ${String(numericVals.length)} runs (expected ${cmp.summary})`,
      reduced,
      numericVals.length
    );
  });

  let passedCount = 0;
  let failCount = 0;
  let inconclusiveCount = 0;
  let notApplicableCount = 0;
  let errorCount = 0;
  for (const ev of evaluations) {
    if (ev.outcome === "PASS") passedCount += 1;
    else if (ev.outcome === "FAIL") failCount += 1;
    else if (ev.outcome === "INCONCLUSIVE") inconclusiveCount += 1;
    else if (ev.outcome === "NOT_APPLICABLE") notApplicableCount += 1;
    else errorCount += 1;
  }

  return {
    total: evaluations.length,
    passedCount,
    failCount,
    inconclusiveCount,
    notApplicableCount,
    errorCount,
    rollupOutcome: rollupAssertionOutcome(evaluations.map((e) => e.outcome)),
    allPassed: evaluations.every((e) => e.passed),
    evaluations
  };
}

function finalizeBatchReport(input: {
  readonly plan: ValidatedBatchPlan;
  readonly baseExperiment: SdkExperimentDefinitionV1;
  readonly runs: readonly BatchRunEntry[];
  readonly totalEventsExecuted: number;
  readonly batchBudgetExhausted: boolean;
  readonly reportByteLimitReached: boolean;
  readonly retainedSerializedBytes: number;
  readonly cancelled: boolean;
  readonly safetyTimeout: boolean;
  readonly failedInternal: boolean;
  readonly failFastStopped: boolean;
  readonly batchWallDurationMs: number;
}): BatchReportV1 {
  const { plan, runs } = input;
  const completedRunCount = runs.filter((r) => r.trialOutcome === "COMPLETED").length;
  const skippedRunCount = runs.filter((r) => r.trialOutcome.startsWith("SKIPPED_")).length;
  const executedRunCount = runs.length - skippedRunCount;

  const status: BatchExecutionStatus = input.failedInternal
    ? "FAILED_INTERNAL"
    : input.cancelled
      ? "CANCELLED"
      : input.safetyTimeout
        ? "ABORTED_SAFETY_TIMEOUT"
        : input.reportByteLimitReached
          ? "PARTIAL_REPORT_LIMIT"
          : input.batchBudgetExhausted
            ? "PARTIAL_BUDGET_EXCEEDED"
            : input.failFastStopped
              ? "FAIL_FAST_STOPPED"
              : "COMPLETED";

  const deterministic = !input.cancelled && !input.safetyTimeout && !input.failedInternal;

  const aggReport = evaluateAggregateBatchAssertions({
    runs,
    scheduledRunCount: runs.length,
    aggregateAssertions: plan.aggregateAssertions,
    defaultFailOnNotApplicable: plan.failOnNotApplicable
  });

  let perRunAssertionsPassedCount = 0;
  let perRunAssertionsFailedCount = 0;
  for (const r of runs) {
    if (r.assertions) {
      if (r.assertions.allPassed) {
        perRunAssertionsPassedCount += 1;
      } else {
        perRunAssertionsFailedCount += 1;
      }
    }
  }

  const hasPerRunFailure = perRunAssertionsFailedCount > 0;
  const overallAssertionsPassed =
    !hasPerRunFailure && (aggReport ? aggReport.allPassed : true);

  // Strip non-deterministic executionTelemetry from canonical batchDigest!
  const canonicalRunsForDigest = runs.map((r) => ({
    runIndex: r.runIndex,
    runKey: r.runKey,
    trialOutcome: r.trialOutcome,
    effectiveSeed: r.effectiveSeed,
    parameterAssignments: r.parameterAssignments,
    configDigest: r.configDigest,
    recordedCommandsDigest: r.recordedCommandsDigest,
    canonicalStateHash: r.canonicalStateHash,
    traceDigest: r.traceDigest,
    termination: r.termination
      ? {
          status: r.termination.status,
          deterministic: r.termination.deterministic,
          virtualTimeUs: r.termination.virtualTimeUs,
          eventsProcessed: r.termination.eventsProcessed,
          pendingEventsCount: r.termination.pendingEventsCount
        }
      : null,
    metrics: r.metrics,
    replicationSummary: r.replicationSummary,
    replicationMaxLagEntries: r.replicationMaxLagEntries,
    consensusViolationsTotal: r.consensusViolationsTotal,
    violationsSummaryTruncated: r.violationsSummaryTruncated,
    consensusClusterSummaries: r.consensusClusterSummaries,
    assertions: r.assertions
  }));

  const batchDigest = sha256Hex(
    canonicalStringify({
      reportFormatVersion: BATCH_REPORT_VERSION,
      engineVersion: PARADOX_CORE_VERSION,
      specDigest: plan.specDigest,
      status,
      deterministic,
      scheduledRunCount: runs.length,
      executedRunCount,
      completedRunCount,
      skippedRunCount,
      totalEventsExecuted: input.totalEventsExecuted,
      batchBudgetExhausted: input.batchBudgetExhausted,
      reportByteLimitReached: input.reportByteLimitReached,
      runs: canonicalRunsForDigest,
      aggregateAssertions: aggReport
    })
  );

  return {
    reportFormatVersion: BATCH_REPORT_VERSION,
    sdkVersion: SDK_VERSION,
    engineVersion: PARADOX_CORE_VERSION,
    batchName: plan.spec.name,
    batchSchemaVersion: BATCH_SCHEMA_VERSION,
    status,
    deterministic,
    concurrency: 1,
    specDigest: plan.specDigest,
    batchDigest,
    scheduledRunCount: runs.length,
    executedRunCount,
    completedRunCount,
    skippedRunCount,
    totalEventsExecuted: input.totalEventsExecuted,
    batchBudgetExhausted: input.batchBudgetExhausted,
    reportByteLimitReached: input.reportByteLimitReached,
    retainedSerializedBytes: input.retainedSerializedBytes,
    limitsApplied: {
      maxRunsPerBatch: plan.maxRunsPerBatch,
      maxTotalEventsPerBatch: plan.maxTotalEventsPerBatch,
      maxAxesPerBatch: BATCH_LIMIT_CEILINGS.maxAxesPerBatch,
      maxAssertionsPerRun: BATCH_LIMIT_CEILINGS.maxAssertionsPerRun,
      maxViolationsRetainedPerBatchRun: BATCH_LIMIT_CEILINGS.maxViolationsRetainedPerBatchRun,
      maxRetainedTraceEventsInBatchReport: BATCH_LIMIT_CEILINGS.maxRetainedTraceEventsInBatchReport,
      progressiveReportAccumulationBytes: BATCH_LIMIT_CEILINGS.progressiveReportAccumulationBytes,
      maxBatchReportSerializedBytes: BATCH_LIMIT_CEILINGS.maxBatchReportSerializedBytes,
      traceOverflowPolicy: plan.traceOverflowPolicy
    },
    baseExperiment: deepCloneJson(input.baseExperiment),
    runs,
    perRunAssertionsPassedCount,
    perRunAssertionsFailedCount,
    aggregateAssertions: aggReport,
    overallAssertionsPassed,
    executionTelemetry: {
      deterministic: false,
      runtime: detectRuntimeKind(),
      batchWallDurationMs: input.batchWallDurationMs
    }
  };
}

function resolveBatchBaseOrThrow(plan: ValidatedBatchPlan): SdkExperimentDefinitionV1 {
  if (!plan.baseExperiment) {
    throw new ParadoxSdkError(
      "INVALID_ARGUMENT",
      plan.spec.source.kind === "EXPERIMENT_FILE"
        ? "EXPERIMENT_FILE batch sources require host CLI path resolution before calling @paradox/sdk runBatch"
        : `Batch source "${plan.spec.source.kind}" could not be resolved`
    );
  }
  return plan.baseExperiment;
}

function clampTrialEventLimit(
  trialExp: SdkExperimentDefinitionV1,
  remainingEvents: number
): SdkExperimentDefinitionV1 {
  const configuredCap =
    trialExp.limits?.maxSimulationEvents ?? DEFAULT_RESOURCE_LIMITS.maxSimulationEvents;
  const clamped = Math.max(1, Math.min(configuredCap, remainingEvents));
  return {
    ...trialExp,
    limits: {
      ...(trialExp.limits ?? {}),
      maxSimulationEvents: clamped
    }
  };
}

/**
 * Executes a validated BatchExperimentSpecV1 synchronously in sequential trial order (`concurrency: 1`).
 */
export function runBatch(
  spec: BatchExperimentSpecV1,
  options: Omit<RunBatchOptions, "scheduler" | "maxSliceWallMs" | "maxSliceEvents"> = {}
): BatchReportV1 {
  const plan = validateBatchSpec(spec, options);
  const baseExperiment = resolveBatchBaseOrThrow(plan);
  if (
    options.maxWallClockMs !== undefined &&
    (!Number.isFinite(options.maxWallClockMs) || options.maxWallClockMs <= 0)
  ) {
    throw new ParadoxSdkError("INVALID_ARGUMENT", "maxWallClockMs must be finite and > 0");
  }

  const nowMs = resolveHostNowMs(options.nowMs);
  const batchStartMs = nowMs();

  const runs: BatchRunEntry[] = [];
  let totalEventsExecuted = 0;
  let batchBudgetExhausted = false;
  let reportByteLimitReached = false;
  let cancelled = false;
  let safetyTimeout = false;
  let failedInternal = false;
  let failFastStopped = false;
  let accumulatedBytes = utf8ByteLength(JSON.stringify(baseExperiment)) + 2048;

  for (let i = 0; i < plan.expandedTrials.length; i += 1) {
    const item = plan.expandedTrials[i]!;
    if (options.signal?.aborted) {
      cancelled = true;
      runs.push(makeSkippedEntry(item.trial, "SKIPPED_CANCELLED"));
      continue;
    }
    const elapsedMs = nowMs() - batchStartMs;
    if (options.maxWallClockMs !== undefined && elapsedMs >= options.maxWallClockMs) {
      safetyTimeout = true;
      runs.push(makeSkippedEntry(item.trial, "SKIPPED_CANCELLED"));
      continue;
    }
    if (totalEventsExecuted >= plan.maxTotalEventsPerBatch) {
      batchBudgetExhausted = true;
      runs.push(makeSkippedEntry(item.trial, "SKIPPED_BATCH_BUDGET"));
      continue;
    }
    if (reportByteLimitReached || accumulatedBytes >= BATCH_LIMIT_CEILINGS.progressiveReportAccumulationBytes) {
      reportByteLimitReached = true;
      const skipped = makeSkippedEntry(item.trial, "SKIPPED_REPORT_SIZE_LIMIT");
      accumulatedBytes += utf8ByteLength(JSON.stringify(skipped));
      runs.push(skipped);
      continue;
    }
    if (failFastStopped) {
      runs.push(makeSkippedEntry(item.trial, "SKIPPED_FAIL_FAST"));
      continue;
    }
    if (cancelled || safetyTimeout || failedInternal) {
      runs.push(makeSkippedEntry(item.trial, "SKIPPED_CANCELLED"));
      continue;
    }

    const remainingEvents = plan.maxTotalEventsPerBatch - totalEventsExecuted;
    const trialExp = clampTrialEventLimit(item.experiment!, remainingEvents);
    const remainingWallMs =
      options.maxWallClockMs !== undefined
        ? Math.max(0.001, options.maxWallClockMs - (nowMs() - batchStartMs))
        : undefined;

    const session = createSimulationSession(trialExp, {
      traceOverflowPolicy: plan.traceOverflowPolicy
    });
    let result: SdkRunResultV1;
    try {
      result = session.runToCompletion({
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
        ...(remainingWallMs !== undefined ? { maxWallClockMs: remainingWallMs } : {}),
        ...(options.nowMs !== undefined ? { nowMs: options.nowMs } : {})
      });
    } finally {
      session.dispose();
    }

    totalEventsExecuted += result.termination.eventsProcessed;
    if (totalEventsExecuted >= plan.maxTotalEventsPerBatch && i + 1 < plan.expandedTrials.length) {
      batchBudgetExhausted = true;
    }

    const assertionReport =
      plan.perRunAssertions.length > 0
        ? evaluateAssertions(result, plan.perRunAssertions, {
            failOnNotApplicable: plan.failOnNotApplicable
          })
        : null;

    const entry = toBatchRunEntry({ trial: item.trial, result, assertions: assertionReport });
    const entryBytes = utf8ByteLength(JSON.stringify(entry));
    if (accumulatedBytes + entryBytes > BATCH_LIMIT_CEILINGS.maxBatchReportSerializedBytes) {
      reportByteLimitReached = true;
      runs.push(makeSkippedEntry(item.trial, "SKIPPED_REPORT_SIZE_LIMIT"));
      continue;
    }

    accumulatedBytes += entryBytes;
    runs.push(entry);

    if (entry.trialOutcome === "FAILED_INTERNAL") {
      failedInternal = true;
    } else if (result.termination.status === "ABORTED_USER_CANCEL") {
      cancelled = true;
    } else if (result.termination.status === "ABORTED_SAFETY_TIMEOUT") {
      safetyTimeout = true;
    }

    if (
      plan.failFast &&
      !cancelled &&
      !safetyTimeout &&
      (entry.trialOutcome === "FAILED_INTERNAL" ||
        (assertionReport !== null && !assertionReport.allPassed))
    ) {
      failFastStopped = true;
    }
  }

  return finalizeBatchReport({
    plan,
    baseExperiment,
    runs,
    totalEventsExecuted,
    batchBudgetExhausted,
    reportByteLimitReached,
    retainedSerializedBytes: accumulatedBytes,
    cancelled,
    safetyTimeout,
    failedInternal,
    failFastStopped,
    batchWallDurationMs: Math.max(0, nowMs() - batchStartMs)
  });
}

/**
 * Executes a validated BatchExperimentSpecV1 asynchronously across bounded simulation slices
 * in deterministic sequential trial order (`concurrency: 1`).
 */
export async function runBatchAsync(
  spec: BatchExperimentSpecV1,
  options: RunBatchOptions = {}
): Promise<BatchReportV1> {
  const plan = validateBatchSpec(spec, options);
  const baseExperiment = resolveBatchBaseOrThrow(plan);
  if (
    options.maxWallClockMs !== undefined &&
    (!Number.isFinite(options.maxWallClockMs) || options.maxWallClockMs <= 0)
  ) {
    throw new ParadoxSdkError("INVALID_ARGUMENT", "maxWallClockMs must be finite and > 0");
  }
  if (
    options.maxSliceEvents !== undefined &&
    (!Number.isSafeInteger(options.maxSliceEvents) || options.maxSliceEvents < 1)
  ) {
    throw new ParadoxSdkError("INVALID_ARGUMENT", "maxSliceEvents must be a safe integer >= 1");
  }
  if (
    options.maxSliceWallMs !== undefined &&
    (!Number.isFinite(options.maxSliceWallMs) || options.maxSliceWallMs <= 0)
  ) {
    throw new ParadoxSdkError("INVALID_ARGUMENT", "maxSliceWallMs must be finite and > 0");
  }

  const scheduler = options.scheduler ?? createMacrotaskYieldScheduler();
  const nowMs = resolveHostNowMs(options.nowMs);
  const batchStartMs = nowMs();

  const runs: BatchRunEntry[] = [];
  let totalEventsExecuted = 0;
  let batchBudgetExhausted = false;
  let reportByteLimitReached = false;
  let cancelled = false;
  let safetyTimeout = false;
  let failedInternal = false;
  let failFastStopped = false;
  let accumulatedBytes = utf8ByteLength(JSON.stringify(baseExperiment)) + 2048;

  for (let i = 0; i < plan.expandedTrials.length; i += 1) {
    const item = plan.expandedTrials[i]!;
    if (options.signal?.aborted) {
      cancelled = true;
      runs.push(makeSkippedEntry(item.trial, "SKIPPED_CANCELLED"));
      continue;
    }
    const elapsedMs = nowMs() - batchStartMs;
    if (options.maxWallClockMs !== undefined && elapsedMs >= options.maxWallClockMs) {
      safetyTimeout = true;
      runs.push(makeSkippedEntry(item.trial, "SKIPPED_CANCELLED"));
      continue;
    }
    if (totalEventsExecuted >= plan.maxTotalEventsPerBatch) {
      batchBudgetExhausted = true;
      runs.push(makeSkippedEntry(item.trial, "SKIPPED_BATCH_BUDGET"));
      continue;
    }
    if (reportByteLimitReached || accumulatedBytes >= BATCH_LIMIT_CEILINGS.progressiveReportAccumulationBytes) {
      reportByteLimitReached = true;
      const skipped = makeSkippedEntry(item.trial, "SKIPPED_REPORT_SIZE_LIMIT");
      accumulatedBytes += utf8ByteLength(JSON.stringify(skipped));
      runs.push(skipped);
      continue;
    }
    if (failFastStopped) {
      runs.push(makeSkippedEntry(item.trial, "SKIPPED_FAIL_FAST"));
      continue;
    }
    if (cancelled || safetyTimeout || failedInternal) {
      runs.push(makeSkippedEntry(item.trial, "SKIPPED_CANCELLED"));
      continue;
    }

    const remainingEvents = plan.maxTotalEventsPerBatch - totalEventsExecuted;
    const trialExp = clampTrialEventLimit(item.experiment!, remainingEvents);
    const remainingWallMs =
      options.maxWallClockMs !== undefined
        ? Math.max(0.001, options.maxWallClockMs - (nowMs() - batchStartMs))
        : undefined;

    const session = createSimulationSession(trialExp, {
      traceOverflowPolicy: plan.traceOverflowPolicy
    });
    let result: SdkRunResultV1;
    try {
      result = await session.runToCompletionAsync({
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
        ...(remainingWallMs !== undefined ? { maxWallClockMs: remainingWallMs } : {}),
        ...(options.maxSliceWallMs !== undefined ? { maxSliceWallMs: options.maxSliceWallMs } : {}),
        ...(options.maxSliceEvents !== undefined ? { maxSliceEvents: options.maxSliceEvents } : {}),
        scheduler,
        ...(options.nowMs !== undefined ? { nowMs: options.nowMs } : {})
      });
    } finally {
      session.dispose();
    }

    totalEventsExecuted += result.termination.eventsProcessed;
    if (totalEventsExecuted >= plan.maxTotalEventsPerBatch && i + 1 < plan.expandedTrials.length) {
      batchBudgetExhausted = true;
    }

    const assertionReport =
      plan.perRunAssertions.length > 0
        ? evaluateAssertions(result, plan.perRunAssertions, {
            failOnNotApplicable: plan.failOnNotApplicable
          })
        : null;

    const entry = toBatchRunEntry({ trial: item.trial, result, assertions: assertionReport });
    const entryBytes = utf8ByteLength(JSON.stringify(entry));
    if (accumulatedBytes + entryBytes > BATCH_LIMIT_CEILINGS.maxBatchReportSerializedBytes) {
      reportByteLimitReached = true;
      runs.push(makeSkippedEntry(item.trial, "SKIPPED_REPORT_SIZE_LIMIT"));
      continue;
    }

    accumulatedBytes += entryBytes;
    runs.push(entry);

    if (entry.trialOutcome === "FAILED_INTERNAL") {
      failedInternal = true;
    } else if (result.termination.status === "ABORTED_USER_CANCEL") {
      cancelled = true;
    } else if (result.termination.status === "ABORTED_SAFETY_TIMEOUT") {
      safetyTimeout = true;
    }

    if (
      plan.failFast &&
      !cancelled &&
      !safetyTimeout &&
      (entry.trialOutcome === "FAILED_INTERNAL" ||
        (assertionReport !== null && !assertionReport.allPassed))
    ) {
      failFastStopped = true;
    }

    if (options.onProgress) {
      await options.onProgress({
        completedRuns: i + 1,
        totalScheduledRuns: plan.expandedTrials.length,
        lastRunIndex: item.trial.runIndex,
        totalEventsExecuted
      });
    }

    if (i + 1 < plan.expandedTrials.length && !options.signal?.aborted) {
      await scheduler.yieldSlice(options.signal);
    }
  }

  return finalizeBatchReport({
    plan,
    baseExperiment,
    runs,
    totalEventsExecuted,
    batchBudgetExhausted,
    reportByteLimitReached,
    retainedSerializedBytes: accumulatedBytes,
    cancelled,
    safetyTimeout,
    failedInternal,
    failFastStopped,
    batchWallDurationMs: Math.max(0, nowMs() - batchStartMs)
  });
}
