import {
  BRANCHING_LIMITS,
  BranchManager,
  CheckpointManager,
  TraceLineageStore,
  captureSnapshotV2,
  createBranchComparisonSession,
  extractReplicationStats,
  verifyAndRestoreSnapshotV2,
  type AutoCheckpointPolicy,
  type BranchMutation,
  type CheckpointRecord
} from "@paradox/branching";
import {
  DEFAULT_RESOURCE_LIMITS,
  EventPriority,
  PARADOX_CORE_VERSION,
  PARADOX_SNAPSHOT_FORMAT_VERSION,
  assertSafeJsonStructure,
  canonicalStringify,
  deepCloneJson,
  msToUs,
  sha256Hex,
  type RunStatus,
  type SimTimeUs
} from "@paradox/core";
import { classifyFaultTargetScope, faultInputToExternalCommand } from "@paradox/faults";
import { RaftNodeComponent } from "@paradox/protocols";
import {
  hydrateExperiment,
  type ExperimentDefinitionV1,
  type HydratedSimulation
} from "@paradox/schema";
import {
  TraceStore,
  computeTraceDigest,
  computeTraceEventsDigest,
  type TraceEvent,
  type TraceFilter,
  type TraceOverflowPolicy
} from "@paradox/trace";
import { ParadoxSdkError, errorToSdkDiagnostic, normalizeToSdkError } from "./errors.js";
import { createMacrotaskYieldScheduler, detectRuntimeKind, resolveHostNowMs } from "./scheduler.js";
import {
  REPRODUCIBILITY_FORMAT_VERSION,
  RESULT_FORMAT_VERSION,
  SDK_VERSION,
  type CooperativeSignal,
  type CooperativeYieldScheduler,
  type ParadoxSdkDiagnostic,
  type RunExecutionOptions,
  type SdkAutoCheckpointPolicy,
  type SdkBranchAncestryReference,
  type SdkBranchComparisonReport,
  type SdkBranchMutation,
  type SdkCausalChainView,
  type SdkCheckpointSummary,
  type SdkComparisonWindowMode,
  type SdkConsensusClusterReportView,
  type SdkConsensusObservedLeaderEntry,
  type SdkExperimentBranch,
  type SdkExperimentDefinitionV1,
  type SdkLiveFaultInput,
  type SdkMetricsSnapshot,
  type SdkReplicationConsistencySummary,
  type SdkReproducibilityArtifactV1,
  type SdkReproducibilityMetadata,
  type SdkResilienceSummaryView,
  type SdkRunResultV1,
  type SdkStepOutcome,
  type SdkTerminationCondition,
  type SdkTraceFilter,
  type SdkTraceOverflowPolicy,
  type SdkTraceQueryPage,
  type SdkWorkspaceBundleV2,
  type SessionLifecycleState,
  type SessionProgressEvent
} from "./types.js";
import { parseWorkspaceBundleJson, validateExperimentSpec } from "./validation.js";

function isTerminalStatus(status: RunStatus): boolean {
  return (
    status === "COMPLETED_BY_CONDITION" ||
    status === "ABORTED_LIMIT_EXCEEDED" ||
    status === "ABORTED_SAFETY_TIMEOUT" ||
    status === "ABORTED_USER_CANCEL" ||
    status === "FAILED_INTERNAL"
  );
}

function isNondeterministicAbortOrFail(status: RunStatus): boolean {
  return (
    status === "ABORTED_SAFETY_TIMEOUT" ||
    status === "ABORTED_USER_CANCEL" ||
    status === "FAILED_INTERNAL"
  );
}

function resolveAppliedLimits(def: ExperimentDefinitionV1): SdkReproducibilityMetadata["appliedLimits"] {
  return {
    maxNodes: def.limits?.maxNodes ?? DEFAULT_RESOURCE_LIMITS.maxNodes,
    maxLinks: def.limits?.maxLinks ?? DEFAULT_RESOURCE_LIMITS.maxLinks,
    maxVirtualTimeUs:
      def.limits?.maxVirtualTimeMs !== undefined
        ? msToUs(def.limits.maxVirtualTimeMs)
        : DEFAULT_RESOURCE_LIMITS.maxVirtualTimeUs,
    maxPendingEvents: def.limits?.maxPendingEvents ?? DEFAULT_RESOURCE_LIMITS.maxPendingEvents,
    maxSimulationEvents: def.limits?.maxSimulationEvents ?? DEFAULT_RESOURCE_LIMITS.maxSimulationEvents,
    maxSameTimestampEvents:
      def.limits?.maxSameTimestampEvents ?? DEFAULT_RESOURCE_LIMITS.maxSameTimestampEvents,
    maxQueueDepthPerComponent:
      def.limits?.maxQueueDepthPerComponent ?? DEFAULT_RESOURCE_LIMITS.maxQueueDepthPerComponent,
    maxTraceEvents: def.limits?.maxTraceEvents ?? DEFAULT_RESOURCE_LIMITS.maxTraceEvents,
    maxTrackedRequestLatencies:
      def.limits?.maxTrackedRequestLatencies ?? DEFAULT_RESOURCE_LIMITS.maxTrackedRequestLatencies
  };
}

function toCheckpointSummary(record: CheckpointRecord, effectiveConfig: ExperimentDefinitionV1): SdkCheckpointSummary {
  return {
    checkpointId: record.checkpointId,
    experimentId: record.experimentId,
    branchId: record.branchId,
    parentCheckpointId: record.parentCheckpointId,
    kind: record.kind,
    label: record.label,
    createdAtIso: record.createdAtIso,
    pinned: record.pinned,
    virtualTimeUs: record.virtualTimeUs,
    lastProcessedSeq: record.lastProcessedSeq,
    eventsProcessed: record.eventsProcessed,
    atTimestampBoundary: record.atTimestampBoundary,
    canonicalStateHash: record.canonicalStateHash,
    snapshotDigest: record.snapshotDigest,
    traceCutoffSeq: record.traceCutoffSeq,
    traceSegmentIds: [...record.traceSegmentIds],
    snapshotByteSize: record.snapshotByteSize,
    metricsSummary: record.metricsSummary ? deepCloneJson(record.metricsSummary) : null,
    effectiveConfigSummary: {
      nodeCount: effectiveConfig.nodes.length,
      linkCount: effectiveConfig.links.length,
      faultCount: effectiveConfig.faults.length,
      appliedMutationsCount: record.snapshot.branchMutationsApplied.length
    }
  };
}

function shouldCaptureAuto(input: {
  readonly policy: AutoCheckpointPolicy;
  readonly virtualTimeUs: SimTimeUs;
  readonly eventsProcessed: number;
  readonly lastAutoTimeUs: SimTimeUs;
  readonly lastAutoEvents: number;
  readonly nextEventIsFault: boolean;
  readonly pendingLiveFault: boolean;
}): boolean {
  const { policy } = input;
  if (policy.mode === "OFF") {
    return false;
  }
  if (policy.mode === "ON_FAULT_INJECTION") {
    return input.nextEventIsFault || input.pendingLiveFault;
  }
  if (policy.mode === "INTERVAL_TIME") {
    const intervalUs = msToUs(policy.everyVirtualMs);
    return intervalUs > 0 && input.virtualTimeUs - input.lastAutoTimeUs >= intervalUs;
  }
  return policy.everyEvents > 0 && input.eventsProcessed > 0 && input.eventsProcessed - input.lastAutoEvents >= policy.everyEvents;
}

export interface CreateSimulationSessionOptions {
  readonly traceOverflowPolicy?: SdkTraceOverflowPolicy | undefined;
  readonly seedOverride?: string | number | undefined;
  readonly autoCheckpointPolicy?: SdkAutoCheckpointPolicy | undefined;
  readonly metricsWindowMs?: number | undefined;
}

export interface CompareBranchesSyncInput {
  readonly branchIdA: string;
  readonly branchIdB: string;
  readonly windowMode?: SdkComparisonWindowMode | undefined;
}

export interface CompareBranchesAsyncInput extends CompareBranchesSyncInput {
  readonly maxSliceWallMs?: number | undefined;
  readonly maxWallClockMs?: number | undefined;
  readonly scheduler?: CooperativeYieldScheduler | undefined;
  readonly nowMs?: (() => number) | undefined;
  readonly signal?: CooperativeSignal | undefined;
  readonly onProgress?: ((progressFraction: number) => void | Promise<void>) | undefined;
}

export interface SimulationSession {
  readonly activeBranchId: string;
  readonly engineVersion: string;
  readonly snapshotFormatVersion: 2;

  getState(): SessionLifecycleState;
  getEffectiveConfig(): SdkExperimentDefinitionV1;
  getSummary(): SessionProgressEvent;

  step(count?: number): SdkStepOutcome;
  runToCompletion(
    options?: Omit<RunExecutionOptions, "scheduler" | "maxSliceWallMs" | "maxSliceEvents">
  ): SdkRunResultV1;
  runToCompletionAsync(options?: RunExecutionOptions): Promise<SdkRunResultV1>;

  injectFault(fault: SdkLiveFaultInput): {
    readonly commandSeq: number;
    readonly atTimeUs: number;
    readonly afterSeq: number;
  };

  setAutoCheckpointPolicy(policy: SdkAutoCheckpointPolicy): void;
  captureCheckpoint(options?: {
    readonly label?: string | undefined;
    readonly pinned?: boolean | undefined;
    readonly createdAtIso?: string | undefined;
  }): SdkCheckpointSummary;
  restoreCheckpoint(checkpointId: string): void;
  setCheckpointPinned(checkpointId: string, pinned: boolean): void;
  deleteCheckpoint(
    checkpointId: string,
    options?: { readonly cascade?: boolean | undefined }
  ): {
    readonly deletedCheckpointIds: readonly string[];
    readonly deletedBranchIds: readonly string[];
    readonly deletedSegmentIds: readonly string[];
  };
  listCheckpoints(branchId?: string): readonly SdkCheckpointSummary[];

  forkBranch(input: {
    readonly fromCheckpointId: string;
    readonly name: string;
    readonly mutations?: readonly SdkBranchMutation[] | undefined;
    readonly nowIso?: string | undefined;
  }): {
    readonly branch: SdkExperimentBranch;
    readonly baseCheckpoint: SdkCheckpointSummary;
  };
  switchBranch(branchId: string): void;
  deleteBranch(
    branchId: string,
    options?: { readonly cascade?: boolean | undefined }
  ): {
    readonly deletedBranchIds: readonly string[];
    readonly deletedCheckpointIds: readonly string[];
    readonly deletedSegmentIds: readonly string[];
  };
  listBranches(): readonly SdkExperimentBranch[];

  compareBranches(input: CompareBranchesSyncInput): SdkBranchComparisonReport;
  compareBranchesAsync(input: CompareBranchesAsyncInput): Promise<SdkBranchComparisonReport>;

  exportWorkspaceBundle(exportedAtIso?: string): SdkWorkspaceBundleV2;
  loadWorkspaceBundle(bundle: unknown, activeBranchId?: string): void;
  exportReproducibilityArtifact(): SdkReproducibilityArtifactV1;

  getMetrics(): SdkMetricsSnapshot;
  getConsensusReport(clusterId?: string): readonly SdkConsensusClusterReportView[];
  getReplicationSummary(): SdkReplicationConsistencySummary | null;
  getResilienceSummary(): SdkResilienceSummaryView | null;
  queryTrace(
    filter?: SdkTraceFilter,
    options?: { readonly offset?: number | undefined; readonly limit?: number | undefined }
  ): SdkTraceQueryPage;
  getCausalChain(traceId: string): SdkCausalChainView;
  getResult(): SdkRunResultV1;

  dispose(): void;
}

class EncapsulatedSimulationSession implements SimulationSession {
  public readonly engineVersion: string = PARADOX_CORE_VERSION;
  public readonly snapshotFormatVersion = PARADOX_SNAPSHOT_FORMAT_VERSION;

  #baseExperiment: ExperimentDefinitionV1 | null;
  #activeEffectiveConfig: ExperimentDefinitionV1 | null;
  #activeBranchId: string;
  #hydrated: HydratedSimulation | null;
  #traceOverflowPolicy: TraceOverflowPolicy;
  #metricsWindowMs: number | undefined;
  #autoCheckpointPolicy: AutoCheckpointPolicy;
  #lastAutoTimeUs: SimTimeUs = 0 as SimTimeUs;
  #lastAutoEvents = 0;

  #traceLineage: TraceLineageStore | null;
  #checkpointManager: CheckpointManager | null;
  #branchManager: BranchManager | null;
  #branchLatestSnapshots = new Map<
    string,
    { readonly snapshot: ReturnType<typeof captureSnapshotV2>["snapshot"]; readonly config: ExperimentDefinitionV1 }
  >();

  #activeAsyncOperation: "RUN" | "COMPARE" | null = null;
  #activeBranchModified = true;
  #branchSyncDirty = false;
  #disposed = false;
  #disposeRequested = false;
  #lastRunTelemetry: { readonly wallDurationMs: number; readonly slicesExecuted: number } = {
    wallDurationMs: 0,
    slicesExecuted: 0
  };
  #lastTerminalDiagnostic: ParadoxSdkDiagnostic | undefined = undefined;

  public constructor(experiment: SdkExperimentDefinitionV1, options: CreateSimulationSessionOptions = {}) {
    if (!options || typeof options !== "object" || Array.isArray(options)) {
      throw new ParadoxSdkError("INVALID_ARGUMENT", "Session options must be an object");
    }
    const validation = validateExperimentSpec(experiment);
    if (!validation.valid || !validation.normalizedExperiment) {
      const firstErr = validation.issues.find((i) => i.severity === "error");
      throw new ParadoxSdkError(
        !validation.compatible || firstErr?.fieldPath === "engineCompatibility"
          ? "INCOMPATIBLE_SCHEMA"
          : "INVALID_EXPERIMENT",
        firstErr?.message ?? "Invalid experiment definition",
        {
          ...(firstErr?.fieldPath !== undefined ? { path: firstErr.fieldPath } : {}),
          ...(firstErr?.code !== undefined ? { causeCode: firstErr.code } : {}),
          details: { issues: validation.issues }
        }
      );
    }

    const effectiveInput = deepCloneJson(validation.normalizedExperiment) as unknown as ExperimentDefinitionV1;
    let seedApplied = effectiveInput;
    if (options.seedOverride !== undefined) {
      if (
        (typeof options.seedOverride !== "string" || options.seedOverride.length === 0) &&
        !Number.isSafeInteger(options.seedOverride)
      ) {
        throw new ParadoxSdkError(
          "INVALID_ARGUMENT",
          "seedOverride must be a non-empty string or safe integer"
        );
      }
      seedApplied = {
        ...effectiveInput,
        seed: options.seedOverride
      };
    }

    if (
      options.traceOverflowPolicy !== undefined &&
      options.traceOverflowPolicy !== "RING_BUFFER" &&
      options.traceOverflowPolicy !== "HALT_ON_LIMIT"
    ) {
      throw new ParadoxSdkError(
        "INVALID_ARGUMENT",
        `Unsupported traceOverflowPolicy: ${String(options.traceOverflowPolicy)}`
      );
    }
    this.#traceOverflowPolicy = options.traceOverflowPolicy ?? "RING_BUFFER";
    if (
      options.metricsWindowMs !== undefined &&
      (!Number.isFinite(options.metricsWindowMs) || options.metricsWindowMs <= 0)
    ) {
      throw new ParadoxSdkError("INVALID_ARGUMENT", "metricsWindowMs must be finite and > 0");
    }
    this.#metricsWindowMs = options.metricsWindowMs;
    this.#autoCheckpointPolicy = options.autoCheckpointPolicy
      ? (deepCloneJson(options.autoCheckpointPolicy) as AutoCheckpointPolicy)
      : { mode: "OFF" };

    this.#traceLineage = new TraceLineageStore();
    this.#checkpointManager = new CheckpointManager(this.#traceLineage);
    this.#branchManager = new BranchManager(this.#checkpointManager, this.#traceLineage);

    try {
      const { trunk, sim } = this.#branchManager.initTrunkWorkspace(seedApplied, this.#hydrateOptions());
      this.#baseExperiment = deepCloneJson(sim.experiment);
      this.#activeEffectiveConfig = deepCloneJson(sim.experiment);
      this.#activeBranchId = trunk.branchId;
      this.#hydrated = sim;
    } catch (err) {
      this.#finalizeDisposed();
      throw normalizeToSdkError(err);
    }
  }

  public get activeBranchId(): string {
    return this.#activeBranchId;
  }

  public getState(): SessionLifecycleState {
    if (this.#disposed || !this.#hydrated) {
      return "DISPOSED";
    }
    return this.#hydrated.engine.getRunStatus();
  }

  public getEffectiveConfig(): SdkExperimentDefinitionV1 {
    this.#requireAlive();
    return deepCloneJson(this.#activeEffectiveConfig!);
  }

  public getSummary(): SessionProgressEvent {
    const sim = this.#requireAlive();
    return this.#buildProgressEvent(sim);
  }

  public step(count = 1): SdkStepOutcome {
    this.#requireNoActiveAsync();
    const sim = this.#requireAlive();
    if (!Number.isSafeInteger(count) || count < 1 || count > 1_000_000) {
      throw new ParadoxSdkError("INVALID_ARGUMENT", "step count must be a safe integer in [1, 1000000]");
    }

    const { engine } = sim;
    this.#activeBranchModified = true;
    let stepsExecuted = 0;
    try {
      if (engine.getRunStatus() === "IDLE") {
        engine.initialize();
      }
      if (engine.getRunStatus() === "RUNNING") {
        engine.pause();
      }
      for (let i = 0; i < count; i++) {
        if (isTerminalStatus(engine.getRunStatus())) {
          break;
        }
        this.#maybeTriggerAutoCheckpoint(false);
        const res = engine.step();
        if (!res.executed) {
          break;
        }
        stepsExecuted += 1;
      }
      this.#syncBranchProgressSafe();
    } catch (err) {
      this.#syncBranchProgressSafe();
      const sdkErr = normalizeToSdkError(err);
      this.#lastTerminalDiagnostic = sdkErr.diagnostic;
      throw sdkErr;
    }

    return {
      stepsExecuted,
      status: engine.getRunStatus(),
      virtualTimeUs: engine.getVirtualTimeUs(),
      eventsProcessed: engine.getEventsProcessed(),
      pendingEventsCount: engine.getPendingEventsCount()
    };
  }

  public runToCompletion(
    options: Omit<RunExecutionOptions, "scheduler" | "maxSliceWallMs" | "maxSliceEvents"> = {}
  ): SdkRunResultV1 {
    this.#requireNoActiveAsync();
    const sim = this.#requireAlive();
    if (!options || typeof options !== "object") {
      throw new ParadoxSdkError("INVALID_ARGUMENT", "runToCompletion options must be an object");
    }
    if (
      options.maxWallClockMs !== undefined &&
      (!Number.isFinite(options.maxWallClockMs) || options.maxWallClockMs <= 0)
    ) {
      throw new ParadoxSdkError("INVALID_ARGUMENT", "maxWallClockMs must be finite and > 0");
    }

    const rawNowMs = resolveHostNowMs(options.nowMs);
    const nowMs = (): number => {
      try {
        const val = rawNowMs();
        if (!Number.isFinite(val)) {
          throw new Error(`Expected finite number from nowMs(), received ${String(val)}`);
        }
        return val;
      } catch (err) {
        throw normalizeToSdkError(err, "INTERNAL_ERROR");
      }
    };
    const runStartMs = nowMs();
    const { engine } = sim;
    this.#activeBranchModified = true;
    this.#lastTerminalDiagnostic = undefined;

    if (options.signal?.aborted) {
      if (!isTerminalStatus(engine.getRunStatus())) {
        engine.abortNonDeterministic("ABORTED_USER_CANCEL", "Aborted prior to execution");
        this.#syncBranchProgressSafe();
      }
      const wallMs = Math.max(0, nowMs() - runStartMs);
      this.#lastRunTelemetry = { wallDurationMs: wallMs, slicesExecuted: 0 };
      return this.#buildRunResult(wallMs, 0);
    }

    if (engine.getRunStatus() === "IDLE") {
      try {
        engine.initialize();
      } catch (err) {
        this.#syncBranchProgressSafe();
        this.#lastTerminalDiagnostic = errorToSdkDiagnostic(err);
        const wallMs = Math.max(0, nowMs() - runStartMs);
        this.#lastRunTelemetry = { wallDurationMs: wallMs, slicesExecuted: 0 };
        return this.#buildRunResult(wallMs, 0);
      }
    }

    if (!isTerminalStatus(engine.getRunStatus())) {
      engine.markRunning();
    }

    let slices = 0;
    try {
      while (engine.getRunStatus() === "RUNNING") {
        if (options.signal?.aborted) {
          engine.abortNonDeterministic("ABORTED_USER_CANCEL", "Aborted by caller signal");
          break;
        }
        const elapsed = nowMs() - runStartMs;
        if (options.maxWallClockMs !== undefined && elapsed >= options.maxWallClockMs) {
          engine.abortNonDeterministic(
            "ABORTED_SAFETY_TIMEOUT",
            `Wall-clock limit ${String(options.maxWallClockMs)} ms exceeded`
          );
          break;
        }
        const sliceCapMs =
          options.maxWallClockMs !== undefined
            ? Math.max(0.001, Math.min(8, options.maxWallClockMs - elapsed))
            : 8;

        this.#executeBoundedSlice(2_000, sliceCapMs, nowMs);
        slices += 1;

        if (options.onProgress) {
          try {
            const ret = options.onProgress(this.#buildProgressEvent(sim));
            if (typeof ret === "object" && ret !== null && typeof ret.then === "function") {
              throw new ParadoxSdkError(
                "INVALID_ARGUMENT",
                "Synchronous runToCompletion() does not await async onProgress callbacks; use runToCompletionAsync()"
              );
            }
          } catch (cbErr) {
            const failErr = engine.markFailedInternal(cbErr);
            const sdkErr = new ParadoxSdkError("INTERNAL_ERROR", failErr.message, {
              causeCode:
                cbErr instanceof ParadoxSdkError
                  ? cbErr.code
                  : cbErr instanceof Error
                    ? cbErr.name
                    : failErr.code
            });
            this.#lastTerminalDiagnostic = errorToSdkDiagnostic(sdkErr);
            this.#syncBranchProgressSafe();
            throw sdkErr;
          }
        }
      }
    } catch (err) {
      this.#syncBranchProgressSafe();
      if (engine.getRunStatus() === "FAILED_INTERNAL") {
        this.#lastTerminalDiagnostic = errorToSdkDiagnostic(err);
        if (err instanceof ParadoxSdkError) {
          throw err;
        }
      }
      this.#lastTerminalDiagnostic = errorToSdkDiagnostic(err);
    }

    this.#syncBranchProgressSafe();
    const wallMs = Math.max(0, nowMs() - runStartMs);
    this.#lastRunTelemetry = { wallDurationMs: wallMs, slicesExecuted: slices };
    return this.#buildRunResult(wallMs, slices);
  }

  public async runToCompletionAsync(options: RunExecutionOptions = {}): Promise<SdkRunResultV1> {
    this.#requireNoActiveAsync();
    const sim = this.#requireAlive();
    if (!options || typeof options !== "object") {
      throw new ParadoxSdkError("INVALID_ARGUMENT", "runToCompletionAsync options must be an object");
    }

    const maxSliceEvents = options.maxSliceEvents ?? 2_000;
    const maxSliceWallMs = options.maxSliceWallMs ?? 8;
    if (!Number.isSafeInteger(maxSliceEvents) || maxSliceEvents < 1) {
      throw new ParadoxSdkError("INVALID_ARGUMENT", "maxSliceEvents must be an integer >= 1");
    }
    if (!Number.isFinite(maxSliceWallMs) || maxSliceWallMs <= 0) {
      throw new ParadoxSdkError("INVALID_ARGUMENT", "maxSliceWallMs must be finite and > 0");
    }
    if (
      options.maxWallClockMs !== undefined &&
      (!Number.isFinite(options.maxWallClockMs) || options.maxWallClockMs <= 0)
    ) {
      throw new ParadoxSdkError("INVALID_ARGUMENT", "maxWallClockMs must be finite and > 0");
    }

    const scheduler = options.scheduler ?? createMacrotaskYieldScheduler();
    const rawNowMs = resolveHostNowMs(options.nowMs);
    const nowMs = (): number => {
      try {
        const val = rawNowMs();
        if (!Number.isFinite(val)) {
          throw new Error(`Expected finite number from nowMs(), received ${String(val)}`);
        }
        return val;
      } catch (err) {
        throw normalizeToSdkError(err, "INTERNAL_ERROR");
      }
    };
    const runStartMs = nowMs();
    const { engine } = sim;

    this.#activeAsyncOperation = "RUN";
    this.#activeBranchModified = true;
    this.#disposeRequested = false;
    this.#lastTerminalDiagnostic = undefined;

    let slices = 0;
    try {
      if (options.signal?.aborted) {
        if (!isTerminalStatus(engine.getRunStatus())) {
          engine.abortNonDeterministic("ABORTED_USER_CANCEL", "Aborted prior to slice execution");
          this.#syncBranchProgressSafe();
        }
        const wallMs = Math.max(0, nowMs() - runStartMs);
        this.#lastRunTelemetry = { wallDurationMs: wallMs, slicesExecuted: 0 };
        return this.#buildRunResult(wallMs, 0);
      }

      if (engine.getRunStatus() === "IDLE") {
        try {
          engine.initialize();
        } catch (err) {
          this.#syncBranchProgressSafe();
          this.#lastTerminalDiagnostic = errorToSdkDiagnostic(err);
          const wallMs = Math.max(0, nowMs() - runStartMs);
          this.#lastRunTelemetry = { wallDurationMs: wallMs, slicesExecuted: 0 };
          return this.#buildRunResult(wallMs, 0);
        }
      }

      if (!isTerminalStatus(engine.getRunStatus())) {
        engine.markRunning();
      }

      while (engine.getRunStatus() === "RUNNING") {
        if (this.#disposeRequested) {
          this.#finalizeDisposed();
          throw new ParadoxSdkError("CANCELLED", "Session disposed during execution");
        }
        if (options.signal?.aborted) {
          engine.abortNonDeterministic("ABORTED_USER_CANCEL", "Aborted during async execution");
          break;
        }
        const elapsed = nowMs() - runStartMs;
        if (options.maxWallClockMs !== undefined && elapsed >= options.maxWallClockMs) {
          engine.abortNonDeterministic(
            "ABORTED_SAFETY_TIMEOUT",
            `Wall-clock limit ${String(options.maxWallClockMs)} ms exceeded`
          );
          break;
        }

        const sliceBudgetMs =
          options.maxWallClockMs !== undefined
            ? Math.max(0.001, Math.min(maxSliceWallMs, options.maxWallClockMs - elapsed))
            : maxSliceWallMs;

        try {
          this.#executeBoundedSlice(maxSliceEvents, sliceBudgetMs, nowMs);
        } catch (stepErr) {
          this.#syncBranchProgressSafe();
          this.#lastTerminalDiagnostic = errorToSdkDiagnostic(stepErr);
          break;
        }
        slices += 1;

        if (options.onProgress) {
          try {
            await options.onProgress(this.#buildProgressEvent(sim));
          } catch (cbErr) {
            if (this.#disposeRequested) {
              this.#finalizeDisposed();
              throw new ParadoxSdkError("CANCELLED", "Session disposed during execution");
            }
            const failErr = engine.markFailedInternal(cbErr);
            const sdkErr = new ParadoxSdkError("INTERNAL_ERROR", failErr.message, {
              causeCode:
                cbErr instanceof ParadoxSdkError
                  ? cbErr.code
                  : cbErr instanceof Error
                    ? cbErr.name
                    : failErr.code
            });
            this.#lastTerminalDiagnostic = errorToSdkDiagnostic(sdkErr);
            this.#syncBranchProgressSafe();
            throw sdkErr;
          }
          if (this.#disposeRequested) {
            this.#finalizeDisposed();
            throw new ParadoxSdkError("CANCELLED", "Session disposed during execution");
          }
        }

        if (engine.getRunStatus() !== "RUNNING") {
          break;
        }
        if (options.signal?.aborted) {
          engine.abortNonDeterministic("ABORTED_USER_CANCEL", "Aborted after slice execution");
          break;
        }
        if (
          options.maxWallClockMs !== undefined &&
          nowMs() - runStartMs >= options.maxWallClockMs
        ) {
          engine.abortNonDeterministic(
            "ABORTED_SAFETY_TIMEOUT",
            `Wall-clock limit ${String(options.maxWallClockMs)} ms exceeded`
          );
          break;
        }

        try {
          await scheduler.yieldSlice(options.signal);
        } catch (schedErr) {
          if (this.#disposeRequested) {
            this.#finalizeDisposed();
            throw new ParadoxSdkError("CANCELLED", "Session disposed during execution");
          }
          const failErr = engine.markFailedInternal(schedErr);
          const sdkErr = new ParadoxSdkError("INTERNAL_ERROR", failErr.message, {
            causeCode:
              schedErr instanceof ParadoxSdkError
                ? schedErr.code
                : schedErr instanceof Error
                  ? schedErr.name
                  : failErr.code
          });
          this.#lastTerminalDiagnostic = errorToSdkDiagnostic(sdkErr);
          this.#syncBranchProgressSafe();
          throw sdkErr;
        }

        if (this.#disposeRequested) {
          this.#finalizeDisposed();
          throw new ParadoxSdkError("CANCELLED", "Session disposed during execution");
        }
        if (options.signal?.aborted) {
          engine.abortNonDeterministic("ABORTED_USER_CANCEL", "Aborted during yield interval");
          break;
        }
      }

      this.#syncBranchProgressSafe();
      const wallMs = Math.max(0, nowMs() - runStartMs);
      this.#lastRunTelemetry = { wallDurationMs: wallMs, slicesExecuted: slices };
      return this.#buildRunResult(wallMs, slices);
    } finally {
      this.#activeAsyncOperation = null;
      if (this.#disposeRequested && this.#hydrated !== null) {
        this.#finalizeDisposed();
      }
    }
  }

  public injectFault(fault: SdkLiveFaultInput): {
    readonly commandSeq: number;
    readonly atTimeUs: number;
    readonly afterSeq: number;
  } {
    this.#requireNoActiveAsync();
    const sim = this.#requireAlive();
    if (!fault || typeof fault !== "object" || typeof (fault as { type?: unknown }).type !== "string") {
      throw new ParadoxSdkError("INVALID_ARGUMENT", "fault must be a valid LiveFaultInput object");
    }
    const clonedFault = deepCloneJson(fault);
    const scope = classifyFaultTargetScope(clonedFault.type);
    if (scope === null) {
      throw new ParadoxSdkError("INVALID_ARGUMENT", `Unsupported live fault type: ${clonedFault.type}`);
    }
    if (scope === "node" && !sim.nodes.has(clonedFault.targetId)) {
      throw new ParadoxSdkError(
        "INVALID_ARGUMENT",
        `Fault ${clonedFault.type} targets unknown node "${clonedFault.targetId}"`
      );
    }
    if (scope === "link" && !sim.links.has(clonedFault.targetId)) {
      throw new ParadoxSdkError(
        "INVALID_ARGUMENT",
        `Fault ${clonedFault.type} targets unknown link "${clonedFault.targetId}"`
      );
    }

    const { engine } = sim;
    if (isTerminalStatus(engine.getRunStatus())) {
      throw new ParadoxSdkError(
        "INVALID_STATE",
        `Cannot inject live fault while status is ${engine.getRunStatus()}`
      );
    }

    try {
      this.#activeBranchModified = true;
      if (engine.getRunStatus() === "IDLE") {
        engine.initialize();
      }
      this.#maybeTriggerAutoCheckpoint(true);
      const action = faultInputToExternalCommand(clonedFault);
      const cmd = engine.enqueueLiveCommand(action);
      this.#syncBranchProgressSafe();
      return {
        commandSeq: cmd.commandSeq,
        atTimeUs: cmd.atTimeUs,
        afterSeq: cmd.afterSeq
      };
    } catch (err) {
      throw normalizeToSdkError(err);
    }
  }

  public setAutoCheckpointPolicy(policy: SdkAutoCheckpointPolicy): void {
    this.#requireNoActiveAsync();
    const sim = this.#requireAlive();
    if (!policy || typeof policy !== "object") {
      throw new ParadoxSdkError("INVALID_ARGUMENT", "autoCheckpointPolicy must be an object");
    }
    if (policy.mode === "INTERVAL_TIME" && (!Number.isFinite(policy.everyVirtualMs) || policy.everyVirtualMs <= 0)) {
      throw new ParadoxSdkError("INVALID_ARGUMENT", "everyVirtualMs must be finite and > 0");
    }
    if (policy.mode === "INTERVAL_EVENTS" && (!Number.isSafeInteger(policy.everyEvents) || policy.everyEvents <= 0)) {
      throw new ParadoxSdkError("INVALID_ARGUMENT", "everyEvents must be an integer > 0");
    }
    this.#autoCheckpointPolicy = deepCloneJson(policy) as AutoCheckpointPolicy;
    this.#lastAutoTimeUs = sim.engine.getVirtualTimeUs();
    this.#lastAutoEvents = sim.engine.getEventsProcessed();
  }

  public captureCheckpoint(options: {
    readonly label?: string | undefined;
    readonly pinned?: boolean | undefined;
    readonly createdAtIso?: string | undefined;
  } = {}): SdkCheckpointSummary {
    this.#requireNoActiveAsync();
    const sim = this.#requireAlive();
    const mgr = this.#branchManager!;
    const effective = this.#activeEffectiveConfig!;

    try {
      this.#activeBranchModified = true;
      if (sim.engine.getRunStatus() === "RUNNING") {
        sim.engine.pause();
      }
      if (sim.engine.getRunStatus() === "IDLE") {
        sim.engine.initialize();
      }
      const ckpt = mgr.recordCheckpointOnBranch({
        sim,
        effectiveConfig: effective,
        branchId: this.#activeBranchId,
        kind: "MANUAL",
        ...(options.label !== undefined ? { label: options.label } : {}),
        pinned: options.pinned ?? true,
        createdAtIso: options.createdAtIso ?? "1970-01-01T00:00:00.000Z"
      });
      this.#branchLatestSnapshots.delete(this.#activeBranchId);
      this.#branchSyncDirty = false;
      return toCheckpointSummary(ckpt, effective);
    } catch (err) {
      throw normalizeToSdkError(err);
    }
  }

  public restoreCheckpoint(checkpointId: string): void {
    this.#requireNoActiveAsync();
    this.#requireAlive();
    if (typeof checkpointId !== "string" || checkpointId.length === 0) {
      throw new ParadoxSdkError("INVALID_ARGUMENT", "checkpointId must be a non-empty string");
    }
    if (!this.#checkpointManager!.getCheckpoint(checkpointId)) {
      throw new ParadoxSdkError("INVALID_ARGUMENT", `Checkpoint "${checkpointId}" not found`);
    }
    try {
      const { checkpoint, sim } = this.#checkpointManager!.restoreCheckpoint(
        checkpointId,
        this.#hydrateOptions()
      );
      if (sim.engine.getRunStatus() === "RUNNING") {
        sim.engine.pause();
      }
      this.#hydrated = sim;
      this.#activeEffectiveConfig = deepCloneJson(sim.experiment);
      this.#activeBranchId = checkpoint.branchId;
      this.#activeBranchModified = true;
      this.#branchSyncDirty = false;
      this.#branchLatestSnapshots.delete(checkpoint.branchId);
      this.#lastAutoTimeUs = sim.engine.getVirtualTimeUs();
      this.#lastAutoEvents = sim.engine.getEventsProcessed();
      this.#lastTerminalDiagnostic = undefined;
    } catch (err) {
      throw normalizeToSdkError(err);
    }
  }

  public setCheckpointPinned(checkpointId: string, pinned: boolean): void {
    this.#requireNoActiveAsync();
    this.#requireAlive();
    try {
      this.#checkpointManager!.setPinned(checkpointId, pinned);
    } catch (err) {
      throw normalizeToSdkError(err);
    }
  }

  public deleteCheckpoint(
    checkpointId: string,
    options: { readonly cascade?: boolean | undefined } = {}
  ): {
    readonly deletedCheckpointIds: readonly string[];
    readonly deletedBranchIds: readonly string[];
    readonly deletedSegmentIds: readonly string[];
  } {
    this.#requireNoActiveAsync();
    this.#requireAlive();
    try {
      const res = this.#branchManager!.deleteCheckpointWithCascade(checkpointId, {
        ...(options.cascade !== undefined ? { cascade: options.cascade } : {})
      });
      for (const id of res.deletedBranchIds) {
        this.#branchLatestSnapshots.delete(id);
      }
      if (res.deletedBranchIds.includes(this.#activeBranchId)) {
        this.#restoreBranchIntoSession("trunk");
      }
      return deepCloneJson(res);
    } catch (err) {
      throw normalizeToSdkError(err);
    }
  }

  public listCheckpoints(branchId?: string): readonly SdkCheckpointSummary[] {
    this.#requireAlive();
    const expId = this.#baseExperiment!.metadata.id;
    return this.#checkpointManager!
      .listCheckpoints(expId, branchId)
      .map((c) => toCheckpointSummary(c, c.snapshot.effectiveConfig));
  }

  public forkBranch(input: {
    readonly fromCheckpointId: string;
    readonly name: string;
    readonly mutations?: readonly SdkBranchMutation[] | undefined;
    readonly nowIso?: string | undefined;
  }): {
    readonly branch: SdkExperimentBranch;
    readonly baseCheckpoint: SdkCheckpointSummary;
  } {
    this.#requireNoActiveAsync();
    this.#requireAlive();
    if (!input || typeof input !== "object") {
      throw new ParadoxSdkError("INVALID_ARGUMENT", "forkBranch input must be an object");
    }
    assertSafeJsonStructure(input);
    if (typeof input.fromCheckpointId !== "string" || !this.#checkpointManager!.getCheckpoint(input.fromCheckpointId)) {
      throw new ParadoxSdkError(
        "INVALID_ARGUMENT",
        `Parent checkpoint "${String(input.fromCheckpointId)}" not found`
      );
    }

    try {
      if (this.#activeBranchModified) {
        this.#saveOutgoingBranchState();
      }
      const clonedMutations = input.mutations ? deepCloneJson(input.mutations) : [];
      const forked = this.#branchManager!.forkBranch({
        parentCheckpointId: input.fromCheckpointId,
        name: input.name,
        mutations: clonedMutations as unknown as readonly BranchMutation[],
        nowIso: input.nowIso ?? "1970-01-01T00:00:00.000Z",
        hydrateOptions: this.#hydrateOptions()
      });
      this.#hydrated = forked.sim;
      this.#activeEffectiveConfig = deepCloneJson(forked.baseCheckpoint.snapshot.effectiveConfig);
      this.#activeBranchId = forked.branch.branchId;
      this.#activeBranchModified = true;
      this.#branchLatestSnapshots.delete(this.#activeBranchId);
      this.#lastAutoTimeUs = forked.sim.engine.getVirtualTimeUs();
      this.#lastAutoEvents = forked.sim.engine.getEventsProcessed();
      this.#lastTerminalDiagnostic = undefined;
      return {
        branch: deepCloneJson(forked.branch),
        baseCheckpoint: toCheckpointSummary(forked.baseCheckpoint, forked.baseCheckpoint.snapshot.effectiveConfig)
      };
    } catch (err) {
      throw normalizeToSdkError(err);
    }
  }

  public switchBranch(branchId: string): void {
    this.#requireNoActiveAsync();
    const sim = this.#requireAlive();
    if (typeof branchId !== "string" || branchId.length === 0) {
      throw new ParadoxSdkError("INVALID_ARGUMENT", "branchId must be a non-empty string");
    }
    if (!this.#branchManager!.getBranch(branchId)) {
      throw new ParadoxSdkError("INVALID_ARGUMENT", `Branch "${branchId}" not found`);
    }
    if (branchId === this.#activeBranchId) {
      return;
    }
    try {
      if (sim.engine.getRunStatus() === "RUNNING") {
        sim.engine.pause();
      }
      if (this.#activeBranchModified) {
        this.#saveOutgoingBranchState();
      }
      this.#restoreBranchIntoSession(branchId);
    } catch (err) {
      throw normalizeToSdkError(err);
    }
  }

  public deleteBranch(
    branchId: string,
    options: { readonly cascade?: boolean | undefined } = {}
  ): {
    readonly deletedBranchIds: readonly string[];
    readonly deletedCheckpointIds: readonly string[];
    readonly deletedSegmentIds: readonly string[];
  } {
    this.#requireNoActiveAsync();
    this.#requireAlive();
    try {
      const deleted = this.#branchManager!.deleteBranch(branchId, {
        ...(options.cascade !== undefined ? { cascade: options.cascade } : {})
      });
      for (const id of deleted.deletedBranchIds) {
        this.#branchLatestSnapshots.delete(id);
      }
      if (deleted.deletedBranchIds.includes(this.#activeBranchId)) {
        this.#restoreBranchIntoSession("trunk");
      }
      return deepCloneJson(deleted);
    } catch (err) {
      throw normalizeToSdkError(err);
    }
  }

  public listBranches(): readonly SdkExperimentBranch[] {
    this.#requireAlive();
    this.#ensureBranchSynced();
    const expId = this.#baseExperiment!.metadata.id;
    return this.#branchManager!.listBranches(expId).map((b) => deepCloneJson(b));
  }

  public compareBranches(input: CompareBranchesSyncInput): SdkBranchComparisonReport {
    this.#requireNoActiveAsync();
    const sim = this.#requireAlive();
    if (!input || typeof input !== "object") {
      throw new ParadoxSdkError("INVALID_ARGUMENT", "compareBranches input must be an object");
    }
    if (!this.#branchManager!.getBranch(input.branchIdA)) {
      throw new ParadoxSdkError("INVALID_ARGUMENT", `Branch "${String(input.branchIdA)}" not found`);
    }
    if (!this.#branchManager!.getBranch(input.branchIdB)) {
      throw new ParadoxSdkError("INVALID_ARGUMENT", `Branch "${String(input.branchIdB)}" not found`);
    }
    try {
      if (sim.engine.getRunStatus() === "RUNNING") {
        sim.engine.pause();
      }
      if (this.#activeBranchModified || this.#branchSyncDirty) {
        this.#ensureBranchSynced();
      }
      const hydratedMap = this.#buildHydratedCompareMap(sim);
      const session = createBranchComparisonSession({
        baseExperiment: this.#baseExperiment!,
        branchIdA: input.branchIdA,
        branchIdB: input.branchIdB,
        branchManager: this.#branchManager!,
        checkpointManager: this.#checkpointManager!,
        traceLineage: this.#traceLineage!,
        windowMode: input.windowMode ?? "FULL_RUN",
        hydratedBranches: hydratedMap,
        hydrateOptions: this.#hydrateOptions()
      });
      const res = session.stepSlice();
      if (!res.done || !res.report) {
        throw new ParadoxSdkError("INTERNAL_ERROR", "Synchronous branch comparison failed to complete");
      }
      return deepCloneJson(res.report);
    } catch (err) {
      throw normalizeToSdkError(err);
    }
  }

  public async compareBranchesAsync(input: CompareBranchesAsyncInput): Promise<SdkBranchComparisonReport> {
    this.#requireNoActiveAsync();
    const sim = this.#requireAlive();
    if (!input || typeof input !== "object") {
      throw new ParadoxSdkError("INVALID_ARGUMENT", "compareBranchesAsync input must be an object");
    }
    if (!this.#branchManager!.getBranch(input.branchIdA)) {
      throw new ParadoxSdkError("INVALID_ARGUMENT", `Branch "${String(input.branchIdA)}" not found`);
    }
    if (!this.#branchManager!.getBranch(input.branchIdB)) {
      throw new ParadoxSdkError("INVALID_ARGUMENT", `Branch "${String(input.branchIdB)}" not found`);
    }
    const maxSliceWallMs = input.maxSliceWallMs ?? 8;
    if (!Number.isFinite(maxSliceWallMs) || maxSliceWallMs <= 0) {
      throw new ParadoxSdkError("INVALID_ARGUMENT", "maxSliceWallMs must be finite and > 0");
    }
    if (
      input.maxWallClockMs !== undefined &&
      (!Number.isFinite(input.maxWallClockMs) || input.maxWallClockMs <= 0)
    ) {
      throw new ParadoxSdkError("INVALID_ARGUMENT", "maxWallClockMs must be finite and > 0");
    }

    const scheduler = input.scheduler ?? createMacrotaskYieldScheduler();
    const nowMs = resolveHostNowMs(input.nowMs);
    const startMs = nowMs();

    this.#activeAsyncOperation = "COMPARE";
    this.#disposeRequested = false;

    try {
      if (input.signal?.aborted) {
        throw new ParadoxSdkError("CANCELLED", "Branch comparison cancelled prior to start", {
          causeCode: "ABORTED_USER_CANCEL"
        });
      }
      if (sim.engine.getRunStatus() === "RUNNING") {
        sim.engine.pause();
      }
      if (this.#activeBranchModified || this.#branchSyncDirty) {
        this.#ensureBranchSynced();
      }
      const hydratedMap = this.#buildHydratedCompareMap(sim);
      const compSession = createBranchComparisonSession({
        baseExperiment: this.#baseExperiment!,
        branchIdA: input.branchIdA,
        branchIdB: input.branchIdB,
        branchManager: this.#branchManager!,
        checkpointManager: this.#checkpointManager!,
        traceLineage: this.#traceLineage!,
        windowMode: input.windowMode ?? "FULL_RUN",
        hydratedBranches: hydratedMap,
        hydrateOptions: this.#hydrateOptions()
      });

      while (true) {
        if (this.#disposeRequested) {
          this.#finalizeDisposed();
          throw new ParadoxSdkError("CANCELLED", "Session disposed during comparison", {
            causeCode: "ABORTED_USER_CANCEL"
          });
        }
        if (input.signal?.aborted) {
          throw new ParadoxSdkError("CANCELLED", "Branch comparison cancelled by caller signal", {
            causeCode: "ABORTED_USER_CANCEL"
          });
        }
        const elapsed = nowMs() - startMs;
        if (input.maxWallClockMs !== undefined && elapsed >= input.maxWallClockMs) {
          throw new ParadoxSdkError(
            "CANCELLED",
            `Branch comparison exceeded wall-clock limit (${String(input.maxWallClockMs)} ms)`,
            { causeCode: "ABORTED_SAFETY_TIMEOUT" }
          );
        }

        const sliceBudget =
          input.maxWallClockMs !== undefined
            ? Math.max(0.001, Math.min(maxSliceWallMs, input.maxWallClockMs - elapsed))
            : maxSliceWallMs;
        const stepOut = compSession.stepSlice(sliceBudget, nowMs);

        if (input.onProgress) {
          await input.onProgress(stepOut.progressFraction);
          if (this.#disposeRequested) {
            this.#finalizeDisposed();
            throw new ParadoxSdkError("CANCELLED", "Session disposed during comparison", {
              causeCode: "ABORTED_USER_CANCEL"
            });
          }
          if (input.signal?.aborted) {
            throw new ParadoxSdkError("CANCELLED", "Branch comparison cancelled by caller signal", {
              causeCode: "ABORTED_USER_CANCEL"
            });
          }
        }

        if (stepOut.done && stepOut.report) {
          return deepCloneJson(stepOut.report);
        }

        if (input.maxWallClockMs !== undefined && nowMs() - startMs >= input.maxWallClockMs) {
          throw new ParadoxSdkError(
            "CANCELLED",
            `Branch comparison exceeded wall-clock limit (${String(input.maxWallClockMs)} ms)`,
            { causeCode: "ABORTED_SAFETY_TIMEOUT" }
          );
        }

        await scheduler.yieldSlice(input.signal);
      }
    } catch (err) {
      if (this.#disposeRequested && this.#hydrated !== null) {
        this.#finalizeDisposed();
        throw new ParadoxSdkError("CANCELLED", "Session disposed during comparison", {
          causeCode: "ABORTED_USER_CANCEL"
        });
      }
      throw normalizeToSdkError(err);
    } finally {
      this.#activeAsyncOperation = null;
      if (this.#disposeRequested && this.#hydrated !== null) {
        this.#finalizeDisposed();
      }
    }
  }

  public exportWorkspaceBundle(exportedAtIso = "1970-01-01T00:00:00.000Z"): SdkWorkspaceBundleV2 {
    this.#requireNoActiveAsync();
    this.#requireAlive();
    try {
      const branch = this.#branchManager!.getBranch(this.#activeBranchId);
      if (this.#activeBranchModified || this.#branchSyncDirty || !branch?.outcomeSummary) {
        this.#ensureBranchSynced();
      }
      const bundle = this.#branchManager!.exportWorkspaceBundle(this.#baseExperiment!, exportedAtIso);
      return deepCloneJson(bundle);
    } catch (err) {
      throw normalizeToSdkError(err);
    }
  }

  public loadWorkspaceBundle(bundle: unknown, activeBranchId?: string): void {
    this.#requireNoActiveAsync();
    this.#requireAlive();
    if (!bundle || typeof bundle !== "object" || Array.isArray(bundle)) {
      throw new ParadoxSdkError("INVALID_EXPERIMENT", "Workspace bundle must be a non-null JSON object");
    }

    let rawJson: string;
    try {
      assertSafeJsonStructure(bundle);
      rawJson = JSON.stringify(bundle);
    } catch (err) {
      throw normalizeToSdkError(err, "INVALID_EXPERIMENT");
    }

    let utf8Bytes = 0;
    for (let i = 0; i < rawJson.length; i += 1) {
      const code = rawJson.charCodeAt(i);
      if (code <= 0x7f) {
        utf8Bytes += 1;
      } else if (code <= 0x7ff) {
        utf8Bytes += 2;
      } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < rawJson.length) {
        const next = rawJson.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          utf8Bytes += 4;
          i += 1;
        } else {
          utf8Bytes += 3;
        }
      } else {
        utf8Bytes += 3;
      }
    }
    if (utf8Bytes > BRANCHING_LIMITS.maxWorkspaceBundleBytes) {
      throw new ParadoxSdkError(
        "INVALID_EXPERIMENT",
        `Workspace bundle exceeds ${String(BRANCHING_LIMITS.maxWorkspaceBundleBytes)} bytes`
      );
    }

    const parsed = parseWorkspaceBundleJson(rawJson);
    if (!parsed.valid || !parsed.bundle) {
      const firstErr = parsed.issues.find((i) => i.severity === "error");
      const errCode =
        firstErr?.code === "INCOMPATIBLE_SNAPSHOT" || firstErr?.code === "INCOMPATIBLE_SNAPSHOT_VERSION"
          ? "INCOMPATIBLE_SNAPSHOT"
          : firstErr?.code === "SNAPSHOT_INTEGRITY_FAILED"
            ? "SNAPSHOT_INTEGRITY_FAILED"
            : firstErr?.code === "INCOMPATIBLE_SCHEMA"
              ? "INCOMPATIBLE_SCHEMA"
              : "INVALID_EXPERIMENT";
      throw new ParadoxSdkError(
        errCode,
        firstErr?.message ?? "Workspace bundle validation failed",
        {
          ...(firstErr?.code !== undefined ? { causeCode: firstErr.code } : {}),
          details: { issues: parsed.issues }
        }
      );
    }

    // Stage restoration in fresh managers so active workspace stays untouched if loading fails.
    const nextTraceLineage = new TraceLineageStore();
    const nextCheckpointManager = new CheckpointManager(nextTraceLineage);
    const nextBranchManager = new BranchManager(nextCheckpointManager, nextTraceLineage);

    try {
      const typedBundle = deepCloneJson(parsed.bundle) as unknown as Parameters<BranchManager["loadWorkspaceBundle"]>[0];
      nextBranchManager.loadWorkspaceBundle(typedBundle);
      if (activeBranchId !== undefined && !nextBranchManager.getBranch(activeBranchId)) {
        throw new ParadoxSdkError(
          "INVALID_ARGUMENT",
          `Branch "${activeBranchId}" not found in workspace bundle`
        );
      }
      const targetBranchId = activeBranchId ?? "trunk";
      const targetBranch = nextBranchManager.getBranch(targetBranchId);
      if (!targetBranch) {
        throw new ParadoxSdkError("INVALID_EXPERIMENT", "Workspace bundle contains no valid trunk or target branch");
      }

      let restoredSim: HydratedSimulation;
      if (targetBranch.headCheckpointId) {
        restoredSim = nextCheckpointManager.restoreCheckpoint(
          targetBranch.headCheckpointId,
          this.#hydrateOptions()
        ).sim;
      } else if (targetBranchId === "trunk") {
        restoredSim = hydrateExperiment(typedBundle.baseExperiment, this.#hydrateOptions());
      } else {
        throw new ParadoxSdkError(
          "INVALID_STATE",
          `Branch "${targetBranchId}" in workspace bundle has no restorable checkpoint`
        );
      }

      if (restoredSim.engine.getRunStatus() === "RUNNING") {
        restoredSim.engine.pause();
      }

      this.#branchLatestSnapshots.clear();
      this.#traceLineage = nextTraceLineage;
      this.#checkpointManager = nextCheckpointManager;
      this.#branchManager = nextBranchManager;
      this.#baseExperiment = deepCloneJson(typedBundle.baseExperiment);
      this.#activeEffectiveConfig = deepCloneJson(restoredSim.experiment);
      this.#activeBranchId = targetBranchId;
      this.#activeBranchModified = false;
      this.#branchSyncDirty = false;
      this.#hydrated = restoredSim;
      this.#lastAutoTimeUs = restoredSim.engine.getVirtualTimeUs();
      this.#lastAutoEvents = restoredSim.engine.getEventsProcessed();
      this.#lastTerminalDiagnostic = undefined;
    } catch (err) {
      throw normalizeToSdkError(err);
    }
  }

  public exportReproducibilityArtifact(): SdkReproducibilityArtifactV1 {
    this.#requireNoActiveAsync();
    const sim = this.#requireAlive();
    const effective = this.#buildEffectiveConfigWithLiveCommands(sim);
    const branch = this.#branchManager!.getBranch(this.#activeBranchId);
    const baseCkpt =
      branch?.forkCheckpointId !== null && branch?.forkCheckpointId !== undefined
        ? this.#checkpointManager!.getCheckpoint(branch.forkCheckpointId)
        : undefined;
    const status = sim.engine.getRunStatus();
    const complete = status === "COMPLETED_BY_CONDITION";
    const deterministicOutcome = status === "COMPLETED_BY_CONDITION" || status === "ABORTED_LIMIT_EXCEEDED";
    const traceSummary = this.#computeActiveTraceDigest(sim);

    return {
      reproducibilityFormatVersion: REPRODUCIBILITY_FORMAT_VERSION,
      sdkVersion: SDK_VERSION,
      engineVersion: PARADOX_CORE_VERSION,
      traceOverflowPolicy: sim.trace.overflowPolicy,
      configDigest: sha256Hex(canonicalStringify(effective)),
      recordedCommandsDigest: sha256Hex(canonicalStringify(effective.recordedCommands)),
      experiment: deepCloneJson(effective),
      branchAncestry:
        branch && (branch.branchId !== "trunk" || branch.forkCheckpointId !== null)
          ? {
              branchId: branch.branchId,
              parentBranchId: branch.parentBranchId,
              forkCheckpointId: branch.forkCheckpointId,
              forkVirtualTimeUs: branch.forkVirtualTimeUs,
              forkAfterSeq: branch.forkAfterSeq,
              baseCheckpointDigest: baseCkpt?.snapshotDigest ?? null,
              appliedMutationsCount: branch.appliedMutations.length
            }
          : null,
      status,
      complete,
      expectedCanonicalStateHash: deterministicOutcome ? sim.engine.getCanonicalStateHash() : null,
      expectedTraceDigest: deterministicOutcome ? traceSummary.digest : null
    };
  }

  public getMetrics(): SdkMetricsSnapshot {
    const sim = this.#requireAlive();
    return sim.metrics.getSummary(sim.engine.getVirtualTimeUs());
  }

  public getConsensusReport(clusterId?: string): readonly SdkConsensusClusterReportView[] {
    const sim = this.#requireAlive();
    if (!sim.consensusMonitor) {
      return [];
    }
    const connectedPairs = new Set<string>();
    for (const link of sim.getLinkTelemetry()) {
      if (link.forward.connectivity !== "DISCONNECTED" && link.reverse.connectivity !== "DISCONNECTED") {
        const key = link.sourceId < link.targetId ? `${link.sourceId}\u0000${link.targetId}` : `${link.targetId}\u0000${link.sourceId}`;
        connectedPairs.add(key);
      }
    }

    const byCluster = new Map<string, ReturnType<RaftNodeComponent["getConsensusInspection"]>[]>();
    for (const comp of sim.nodes.values()) {
      if (!(comp instanceof RaftNodeComponent)) {
        continue;
      }
      const insp = comp.getConsensusInspection(24);
      if (clusterId !== undefined && insp.clusterId !== clusterId) {
        continue;
      }
      const cKey = `${insp.clusterId}\u0000${insp.branchId}`;
      const list = byCluster.get(cKey) ?? [];
      list.push(insp);
      byCluster.set(cKey, list);
    }

    const reports: SdkConsensusClusterReportView[] = [];
    for (const members of byCluster.values()) {
      if (members.length === 0) continue;
      members.sort((a, b) => a.nodeId.localeCompare(b.nodeId));
      const sample = members[0]!;
      let maxTerm = 0;
      for (const m of members) {
        if (m.currentTerm > maxTerm) maxTerm = m.currentTerm;
      }
      const observedLeaders: SdkConsensusObservedLeaderEntry[] = members
        .filter((m) => m.availability === "HEALTHY" && m.role === "LEADER")
        .sort((a, b) => b.currentTerm - a.currentTerm || a.nodeId.localeCompare(b.nodeId))
        .map((leader) => {
          const reachablePeers = leader.clusterNodeIds.filter((peerId) => {
            if (peerId === leader.nodeId) return false;
            const key = leader.nodeId < peerId ? `${leader.nodeId}\u0000${peerId}` : `${peerId}\u0000${leader.nodeId}`;
            return connectedPairs.has(key);
          });
          return {
            nodeId: leader.nodeId,
            term: leader.currentTerm,
            reachablePeersCount: reachablePeers.length,
            clusterSize: leader.clusterNodeIds.length,
            quorumSize: leader.quorumSize,
            staleRelativeToMaxTerm: leader.currentTerm < maxTerm
          };
        });

      const invReport = sim.consensusMonitor.getLedgerReport(sample.clusterId, sample.branchId);
      reports.push({
        clusterId: sample.clusterId,
        branchId: sample.branchId,
        memberIds: [...sample.clusterNodeIds],
        quorumSize: sample.quorumSize,
        observedLeaders,
        invariantReport: deepCloneJson(invReport)
      });
    }

    reports.sort((a, b) => a.clusterId.localeCompare(b.clusterId));
    return reports;
  }

  public getReplicationSummary(): SdkReplicationConsistencySummary | null {
    const sim = this.#requireAlive();
    if (!sim.replicationMonitor) {
      return null;
    }
    return deepCloneJson(sim.replicationMonitor.getSummary());
  }

  public getResilienceSummary(): SdkResilienceSummaryView | null {
    const sim = this.#requireAlive();
    if (!sim.resilienceMonitor) {
      return null;
    }
    return deepCloneJson(sim.resilienceMonitor.getSummary());
  }

  public queryTrace(
    filter: SdkTraceFilter = {},
    options: { readonly offset?: number | undefined; readonly limit?: number | undefined } = {}
  ): SdkTraceQueryPage {
    const sim = this.#requireAlive();
    const store = this.#buildCombinedTraceStore(sim);
    const matched = store.query(filter as TraceFilter);
    const offset = Math.max(0, options.offset ?? 0);
    const limit =
      options.limit !== undefined && Number.isSafeInteger(options.limit) && options.limit >= 0
        ? options.limit
        : matched.length;
    const slice = matched.slice(offset, offset + limit);
    return {
      totalMatched: matched.length,
      offset,
      limit,
      events: slice.map((e) => deepCloneJson(e)),
      traceTruncated: store.isTruncated,
      evictedCount: store.evictedCount
    };
  }

  public getCausalChain(traceId: string): SdkCausalChainView {
    const sim = this.#requireAlive();
    if (typeof traceId !== "string" || traceId.length === 0) {
      throw new ParadoxSdkError("INVALID_ARGUMENT", "traceId must be a non-empty string");
    }
    const store = this.#buildCombinedTraceStore(sim);
    const target = store.getById(traceId) ?? null;
    const ancestors = target ? store.getCausalAncestors(traceId) : [];
    const descendants = target ? store.getCausalDescendants(traceId) : [];
    return {
      targetEvent: target ? deepCloneJson(target) : null,
      ancestors: ancestors.map((e) => deepCloneJson(e)),
      descendants: descendants.map((e) => deepCloneJson(e))
    };
  }

  public getResult(): SdkRunResultV1 {
    this.#requireAlive();
    return this.#buildRunResult(
      this.#lastRunTelemetry.wallDurationMs,
      this.#lastRunTelemetry.slicesExecuted
    );
  }

  public dispose(): void {
    if (this.#disposed && !this.#disposeRequested) {
      return;
    }
    this.#disposed = true;
    if (this.#activeAsyncOperation !== null) {
      this.#disposeRequested = true;
      return;
    }
    this.#finalizeDisposed();
  }

  #requireAlive(): HydratedSimulation {
    if (this.#disposed || !this.#hydrated || !this.#baseExperiment || !this.#activeEffectiveConfig) {
      throw new ParadoxSdkError("INVALID_STATE", "SimulationSession has been disposed");
    }
    return this.#hydrated;
  }

  #requireNoActiveAsync(): void {
    if (this.#disposed) {
      throw new ParadoxSdkError("INVALID_STATE", "SimulationSession has been disposed");
    }
    if (this.#activeAsyncOperation !== null) {
      throw new ParadoxSdkError(
        "OPERATION_IN_PROGRESS",
        `Async operation "${this.#activeAsyncOperation}" is already in progress on this SimulationSession`
      );
    }
  }

  #hydrateOptions(): {
    readonly engineVersion: string;
    readonly traceOverflowPolicy: TraceOverflowPolicy;
    readonly metricsWindowMs?: number;
  } {
    return {
      engineVersion: PARADOX_CORE_VERSION,
      traceOverflowPolicy: this.#traceOverflowPolicy,
      ...(this.#metricsWindowMs !== undefined ? { metricsWindowMs: this.#metricsWindowMs } : {})
    };
  }

  #finalizeDisposed(): void {
    this.#disposed = true;
    this.#disposeRequested = false;
    this.#activeAsyncOperation = null;
    this.#branchLatestSnapshots.clear();
    this.#hydrated = null;
    this.#baseExperiment = null;
    this.#activeEffectiveConfig = null;
    this.#branchManager?.clear();
    this.#branchManager = null;
    this.#checkpointManager = null;
    this.#traceLineage = null;
  }

  #buildProgressEvent(sim: HydratedSimulation): SessionProgressEvent {
    return {
      branchId: this.#activeBranchId,
      virtualTimeUs: sim.engine.getVirtualTimeUs(),
      eventsProcessed: sim.engine.getEventsProcessed(),
      pendingEventsCount: sim.engine.getPendingEventsCount()
    };
  }

  #executeBoundedSlice(maxEvents: number, maxWallMs: number, nowMs: () => number): void {
    const sim = this.#hydrated!;
    const { engine } = sim;
    if (this.#autoCheckpointPolicy.mode === "OFF") {
      engine.stepBatch({
        maxEvents,
        maxWallClockMs: maxWallMs,
        nowMs
      });
      return;
    }

    const startMs = nowMs();
    let steps = 0;
    while (steps < maxEvents && engine.getRunStatus() === "RUNNING") {
      if (steps > 0 && nowMs() - startMs >= maxWallMs) {
        return;
      }
      this.#maybeTriggerAutoCheckpoint(false);
      const res = engine.step();
      if (!res.executed) {
        return;
      }
      steps += 1;
    }
  }

  #maybeTriggerAutoCheckpoint(pendingLiveFault: boolean): void {
    if (this.#autoCheckpointPolicy.mode === "OFF" || !this.#hydrated || !this.#activeEffectiveConfig) {
      return;
    }
    const { engine } = this.#hydrated;
    const status = engine.getRunStatus();
    if (status === "IDLE" || isNondeterministicAbortOrFail(status)) {
      return;
    }

    const nextEv = engine.peekNextEventSummary();
    const evalTimeUs =
      this.#autoCheckpointPolicy.mode === "INTERVAL_TIME" && nextEv
        ? nextEv.timestampUs
        : engine.getVirtualTimeUs();

    const shouldCapture = shouldCaptureAuto({
      policy: this.#autoCheckpointPolicy,
      virtualTimeUs: evalTimeUs,
      eventsProcessed: engine.getEventsProcessed(),
      lastAutoTimeUs: this.#lastAutoTimeUs,
      lastAutoEvents: this.#lastAutoEvents,
      nextEventIsFault: nextEv?.priority === EventPriority.SYSTEM_FAULT,
      pendingLiveFault
    });

    if (!shouldCapture) {
      return;
    }

    const nowUs = engine.getVirtualTimeUs();
    const evCount = engine.getEventsProcessed();
    const label = pendingLiveFault
      ? `Pre-live-fault @ ${String(Math.round(nowUs / 1000))}ms`
      : `Auto @ ${String(Math.round(nowUs / 1000))}ms`;

    this.#branchManager!.recordCheckpointOnBranch({
      sim: this.#hydrated,
      effectiveConfig: this.#activeEffectiveConfig,
      branchId: this.#activeBranchId,
      kind: "AUTO",
      label,
      pinned: false,
      createdAtIso: "1970-01-01T00:00:00.000Z"
    });
    this.#lastAutoTimeUs = nowUs;
    this.#lastAutoEvents = evCount;
  }

  /**
   * M-03: Defer TraceLineageStore segment sealing during normal simulation stepping/runs.
   * Segment sealing executes lazily on checkpoint, fork, branch list/switch, compare, or bundle export.
   */
  #syncBranchProgressSafe(): void {
    if (this.#hydrated && this.#branchManager) {
      this.#branchSyncDirty = true;
    }
  }

  #ensureBranchSynced(): void {
    if (this.#hydrated && this.#branchManager) {
      this.#branchManager.syncBranchProgress(this.#activeBranchId, this.#hydrated);
      this.#branchSyncDirty = false;
    }
  }

  #saveOutgoingBranchState(): void {
    if (!this.#hydrated || !this.#baseExperiment || !this.#activeEffectiveConfig || !this.#branchManager) {
      return;
    }
    const branch = this.#branchManager.getBranch(this.#activeBranchId);
    if (!branch) return;

    this.#ensureBranchSynced();
    if (!isNondeterministicAbortOrFail(this.#hydrated.engine.getRunStatus())) {
      const updated = this.#branchManager.getBranch(this.#activeBranchId)!;
      const allMutations = this.#branchManager.collectAncestryMutations(this.#activeBranchId);
      const cap = captureSnapshotV2({
        sim: this.#hydrated,
        effectiveConfig: this.#activeEffectiveConfig,
        experimentId: this.#baseExperiment.metadata.id,
        branchId: this.#activeBranchId,
        parentCheckpointId: updated.headCheckpointId ?? updated.forkCheckpointId,
        branchMutationsApplied: allMutations
      });
      this.#branchLatestSnapshots.set(this.#activeBranchId, {
        snapshot: cap.snapshot,
        config: this.#activeEffectiveConfig
      });
    }
  }

  #restoreBranchIntoSession(targetBranchId: string): void {
    const mgr = this.#branchManager!;
    const target = mgr.getBranch(targetBranchId);
    if (!target) {
      throw new ParadoxSdkError("INVALID_STATE", `Branch "${targetBranchId}" not found`);
    }

    const cached = this.#branchLatestSnapshots.get(targetBranchId);
    let nextSim: HydratedSimulation;
    if (cached) {
      nextSim = verifyAndRestoreSnapshotV2(cached.snapshot, this.#hydrateOptions());
    } else if (target.headCheckpointId) {
      nextSim = this.#checkpointManager!.restoreCheckpoint(
        target.headCheckpointId,
        this.#hydrateOptions()
      ).sim;
    } else if (targetBranchId === "trunk") {
      nextSim = hydrateExperiment(this.#baseExperiment!, this.#hydrateOptions());
    } else {
      throw new ParadoxSdkError("INVALID_STATE", `Branch "${targetBranchId}" has no restorable checkpoint`);
    }

    if (nextSim.engine.getRunStatus() === "RUNNING") {
      nextSim.engine.pause();
    }
    this.#hydrated = nextSim;
    this.#activeEffectiveConfig = deepCloneJson(nextSim.experiment);
    this.#activeBranchId = targetBranchId;
    this.#activeBranchModified = cached !== undefined;
    this.#branchSyncDirty = false;
    this.#lastAutoTimeUs = nextSim.engine.getVirtualTimeUs();
    this.#lastAutoEvents = nextSim.engine.getEventsProcessed();
    this.#lastTerminalDiagnostic = undefined;
  }

  #buildHydratedCompareMap(activeSim: HydratedSimulation): Map<string, HydratedSimulation> {
    const map = new Map<string, HydratedSimulation>();
    const activeBranch = this.#branchManager?.getBranch(this.#activeBranchId);
    if (this.#activeBranchModified || !activeBranch?.outcomeSummary) {
      map.set(this.#activeBranchId, activeSim);
    }
    for (const [bId, cached] of this.#branchLatestSnapshots.entries()) {
      if (bId !== this.#activeBranchId && !map.has(bId)) {
        map.set(bId, verifyAndRestoreSnapshotV2(cached.snapshot, this.#hydrateOptions()));
      }
    }
    return map;
  }

  #collectStitchedEventsForActiveBranch(sim: HydratedSimulation): {
    readonly events: readonly TraceEvent[];
    readonly overflowPolicy: TraceOverflowPolicy;
    readonly traceTruncated: boolean;
    readonly truncatedCount: number;
  } {
    const branch = this.#branchManager?.getBranch(this.#activeBranchId);
    if (!branch || (branch.ancestorTraceSegmentIds.length === 0 && branch.branchTraceSegmentIds.length === 0)) {
      return {
        events: sim.trace.exportEvents(),
        overflowPolicy: sim.trace.overflowPolicy,
        traceTruncated: sim.trace.isTruncated,
        truncatedCount: sim.trace.evictedCount
      };
    }

    const raw = this.#traceLineage!.collectRawBranchTrace({
      branch,
      ancestryForkMarkers: this.#branchManager!.getForkBoundariesForBranch(this.#activeBranchId),
      liveTailTraceStore: sim.trace
    });
    return {
      events: raw.events,
      overflowPolicy: raw.overflowPolicy,
      traceTruncated: raw.traceTruncated,
      truncatedCount: raw.truncatedCount
    };
  }

  #buildCombinedTraceStore(sim: HydratedSimulation): TraceStore {
    const branch = this.#branchManager?.getBranch(this.#activeBranchId);
    if (!branch || (branch.ancestorTraceSegmentIds.length === 0 && branch.branchTraceSegmentIds.length === 0)) {
      return sim.trace;
    }

    const stitched = this.#collectStitchedEventsForActiveBranch(sim);
    const anchor = sim.trace.getAnchor();
    const maxCap = Math.max(sim.trace.maxTraceEvents, stitched.events.length + 1);
    const transient = new TraceStore({
      maxTraceEvents: maxCap,
      overflowPolicy: sim.trace.overflowPolicy
    });
    transient.restore({
      maxTraceEvents: maxCap,
      overflowPolicy: sim.trace.overflowPolicy,
      nextTraceSeq: anchor.nextTraceSeq,
      traceTruncated: stitched.traceTruncated,
      truncatedCount: stitched.truncatedCount,
      events: stitched.events
    });
    return transient;
  }

  #computeActiveTraceDigest(sim: HydratedSimulation): {
    readonly digest: string;
    readonly traceEventCount: number;
    readonly traceTruncated: boolean;
    readonly traceEvictedCount: number;
    readonly overflowPolicy: TraceOverflowPolicy;
  } {
    const branch = this.#branchManager?.getBranch(this.#activeBranchId);
    if (!branch || (branch.ancestorTraceSegmentIds.length === 0 && branch.branchTraceSegmentIds.length === 0)) {
      return {
        digest: computeTraceDigest(sim.trace),
        traceEventCount: sim.trace.size,
        traceTruncated: sim.trace.isTruncated,
        traceEvictedCount: sim.trace.evictedCount,
        overflowPolicy: sim.trace.overflowPolicy
      };
    }
    const stitched = this.#collectStitchedEventsForActiveBranch(sim);
    const digest = computeTraceEventsDigest(
      stitched.events,
      stitched.overflowPolicy,
      stitched.traceTruncated,
      stitched.truncatedCount
    );
    return {
      digest,
      traceEventCount: stitched.events.length,
      traceTruncated: stitched.traceTruncated,
      traceEvictedCount: stitched.truncatedCount,
      overflowPolicy: stitched.overflowPolicy
    };
  }

  #buildEffectiveConfigWithLiveCommands(sim: HydratedSimulation): ExperimentDefinitionV1 {
    const cfg = deepCloneJson(this.#activeEffectiveConfig!);
    const recorded = sim.engine.getRecordedCommands();
    return {
      ...cfg,
      recordedCommands: recorded as unknown as ExperimentDefinitionV1["recordedCommands"]
    };
  }

  #buildRunResult(wallDurationMs: number, slicesExecuted: number): SdkRunResultV1 {
    const sim = this.#hydrated!;
    const effective = this.#buildEffectiveConfigWithLiveCommands(sim);
    const { engine } = sim;
    const status = engine.getRunStatus();
    const complete = status === "COMPLETED_BY_CONDITION";
    const deterministic =
      status === "COMPLETED_BY_CONDITION" || status === "ABORTED_LIMIT_EXCEEDED";
    const virtualTimeUs = engine.getVirtualTimeUs();
    const lastErr = engine.getLastError();
    const errorDiag =
      this.#lastTerminalDiagnostic ??
      (lastErr ? errorToSdkDiagnostic(lastErr) : undefined);

    const traceDigest = this.#computeActiveTraceDigest(sim);
    const branch = this.#branchManager?.getBranch(this.#activeBranchId);
    const baseCkpt =
      branch?.forkCheckpointId !== null && branch?.forkCheckpointId !== undefined
        ? this.#checkpointManager?.getCheckpoint(branch.forkCheckpointId)
        : undefined;

    const branchAncestry: SdkBranchAncestryReference | null =
      branch && (branch.branchId !== "trunk" || branch.forkCheckpointId !== null)
        ? {
            branchId: branch.branchId,
            parentBranchId: branch.parentBranchId,
            forkCheckpointId: branch.forkCheckpointId,
            forkVirtualTimeUs: branch.forkVirtualTimeUs,
            forkAfterSeq: branch.forkAfterSeq,
            baseCheckpointDigest: baseCkpt?.snapshotDigest ?? null,
            appliedMutationsCount: branch.appliedMutations.length
          }
        : null;

    const terminationCondition: SdkTerminationCondition = deepCloneJson(effective.termination);

    return {
      resultFormatVersion: RESULT_FORMAT_VERSION,
      sdkVersion: SDK_VERSION,
      engineVersion: PARADOX_CORE_VERSION,
      snapshotFormatVersion: PARADOX_SNAPSHOT_FORMAT_VERSION,
      experimentId: effective.metadata.id,
      experimentName: effective.metadata.name,
      experimentSchemaVersion: effective.schemaVersion,
      termination: {
        status,
        deterministic,
        virtualTimeUs,
        eventsProcessed: engine.getEventsProcessed(),
        pendingEventsCount: engine.getPendingEventsCount(),
        ...(lastErr !== undefined ? { reason: lastErr.message } : {}),
        ...(errorDiag !== undefined ? { error: errorDiag } : {})
      },
      complete,
      canonicalStateHash: engine.getCanonicalStateHash(),
      traceDigest,
      metrics: this.getMetrics(),
      replicationSummary: this.getReplicationSummary(),
      replicationMaxLagEntries: extractReplicationStats(sim)?.maxReplicaLagEntries ?? null,
      consensusReports: this.getConsensusReport(),
      reproducibility: {
        effectiveSeed: effective.seed,
        configDigest: sha256Hex(canonicalStringify(effective)),
        appliedLimits: resolveAppliedLimits(effective),
        terminationCondition,
        traceRetention: {
          overflowPolicy: sim.trace.overflowPolicy,
          maxTraceEvents: sim.trace.maxTraceEvents
        },
        recordedCommandsCount: effective.recordedCommands.length,
        recordedCommandsDigest: sha256Hex(canonicalStringify(effective.recordedCommands)),
        branchAncestry,
        note: "Full reproduction requires normalized experiment definition (plus WorkspaceBundleV2 if forked); hashes validate integrity only."
      },
      executionTelemetry: {
        deterministic: false,
        runtime: detectRuntimeKind(),
        wallDurationMs,
        slicesExecuted
      }
    };
  }
}

export function createSimulationSession(
  experiment: SdkExperimentDefinitionV1,
  options?: CreateSimulationSessionOptions
): SimulationSession {
  return new EncapsulatedSimulationSession(experiment, options);
}

export function runExperiment(
  experiment: SdkExperimentDefinitionV1,
  options?: Omit<RunExecutionOptions, "scheduler" | "maxSliceWallMs" | "maxSliceEvents"> & CreateSimulationSessionOptions
): SdkRunResultV1 {
  const {
    traceOverflowPolicy,
    seedOverride,
    autoCheckpointPolicy,
    metricsWindowMs,
    ...execOpts
  } = options ?? {};

  const session = createSimulationSession(experiment, {
    traceOverflowPolicy,
    seedOverride,
    autoCheckpointPolicy,
    metricsWindowMs
  });
  try {
    return session.runToCompletion(execOpts);
  } finally {
    session.dispose();
  }
}

export async function runExperimentAsync(
  experiment: SdkExperimentDefinitionV1,
  options?: RunExecutionOptions & CreateSimulationSessionOptions
): Promise<SdkRunResultV1> {
  const {
    traceOverflowPolicy,
    seedOverride,
    autoCheckpointPolicy,
    metricsWindowMs,
    ...execOpts
  } = options ?? {};

  const session = createSimulationSession(experiment, {
    traceOverflowPolicy,
    seedOverride,
    autoCheckpointPolicy,
    metricsWindowMs
  });
  try {
    return await session.runToCompletionAsync(execOpts);
  } finally {
    session.dispose();
  }
}
