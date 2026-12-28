import { ParadoxError, deepCloneJson, MIN_VIRTUAL_TIME_US } from "@paradox/core";
import { RaftNodeComponent } from "@paradox/protocols";
import { RESILIENCE_MONITOR_ID, ResilienceMonitor } from "@paradox/resilience";
import {
  EXPERIMENT_SCHEMA_VERSION_1_2,
  EXPERIMENT_SCHEMA_VERSION_1_3,
  hydrateExperiment,
  validateExperiment,
  type ExperimentDefinitionV1,
  type HydrateOptions,
  type HydratedSimulation
} from "@paradox/schema";
import { CheckpointManager } from "./checkpoint-manager.js";
import { applyBranchMutationBatch } from "./mutations.js";
import {
  extractConsensusStats,
  extractReplicationStats,
  extractResilienceStats,
  verifyAndRestoreSnapshotV2
} from "./snapshot-v2.js";
import { TraceLineageStore, buildForkBoundary } from "./trace-lineage.js";
import {
  BRANCHING_LIMITS,
  type BranchMutation,
  type BranchMutationRecord,
  type BranchOutcomeSummary,
  type CheckpointKind,
  type CheckpointRecord,
  type ExperimentBranch,
  type ExperimentWorkspaceBundleV2,
  type ForkBoundaryMarker
} from "./types.js";

export type BranchMutationApplier = (input: {
  readonly sim: HydratedSimulation;
  readonly effectiveConfig: ExperimentDefinitionV1;
  readonly mutations: readonly BranchMutation[];
  readonly startingMutationSeq: number;
}) => {
  readonly effectiveConfig: ExperimentDefinitionV1;
  readonly appliedRecords: readonly BranchMutationRecord[];
};

export interface ForkBranchInput {
  readonly parentCheckpointId: string;
  readonly name: string;
  readonly branchId?: string;
  readonly mutations?: readonly BranchMutation[];
  readonly mutationApplier?: BranchMutationApplier;
  readonly nowIso?: string;
  readonly hydrateOptions?: HydrateOptions;
}

export interface ForkBranchResult {
  readonly branch: ExperimentBranch;
  readonly baseCheckpoint: CheckpointRecord;
  readonly sim: HydratedSimulation;
}

export interface BranchManagerOptions {
  readonly maxBranchesPerExperiment?: number;
}

/**
 * Coordinates isolated multi-branch experiment trees, immutable parent checkpoints, and clean resource reclamation.
 */
export class BranchManager {
  private readonly branches = new Map<string, ExperimentBranch>();
  private readonly checkpointManager: CheckpointManager;
  private readonly traceLineage: TraceLineageStore;
  private readonly maxBranchesPerExperiment: number;
  private nextBranchSeq = 1;

  public constructor(
    checkpointManager: CheckpointManager,
    traceLineage: TraceLineageStore,
    options: BranchManagerOptions = {}
  ) {
    this.checkpointManager = checkpointManager;
    this.traceLineage = traceLineage;
    const maxB = options.maxBranchesPerExperiment ?? BRANCHING_LIMITS.maxBranchesPerExperiment;
    if (!Number.isSafeInteger(maxB) || maxB < 1 || maxB > BRANCHING_LIMITS.hardMaxBranchesPerExperiment) {
      throw new ParadoxError(
        "INVALID_EXPERIMENT_SCHEMA",
        `maxBranchesPerExperiment (${String(maxB)}) must be in [1, ${String(BRANCHING_LIMITS.hardMaxBranchesPerExperiment)}]`
      );
    }
    this.maxBranchesPerExperiment = maxB;
  }

  public initTrunkWorkspace(
    experiment: ExperimentDefinitionV1,
    hydrateOptions: HydrateOptions = {}
  ): { readonly trunk: ExperimentBranch; readonly sim: HydratedSimulation } {
    const validation = validateExperiment(experiment);
    if (!validation.valid || !validation.experiment) {
      const first = validation.issues.find((i) => i.severity === "error");
      throw new ParadoxError(
        "INVALID_EXPERIMENT_SCHEMA",
        first?.message ?? "Invalid base experiment definition",
        { issues: validation.issues }
      );
    }
    const cleanExp = validation.experiment;
    const sim = hydrateExperiment(cleanExp, hydrateOptions);
    const trunk: ExperimentBranch = {
      branchId: "trunk",
      experimentId: cleanExp.metadata.id,
      name: "trunk (baseline)",
      parentBranchId: null,
      forkCheckpointId: null,
      forkVirtualTimeUs: MIN_VIRTUAL_TIME_US,
      forkAfterSeq: 0,
      forkTraceSeq: 0,
      appliedMutations: [],
      ancestorTraceSegmentIds: [],
      branchTraceSegmentIds: [],
      headCheckpointId: null,
      status: sim.engine.getRunStatus(),
      lastVirtualTimeUs: MIN_VIRTUAL_TIME_US,
      lastEventsProcessed: 0
    };
    this.branches.set(trunk.branchId, trunk);
    return { trunk, sim };
  }

  public loadBranches(records: readonly ExperimentBranch[]): void {
    for (const raw of records) {
      this.branches.set(raw.branchId, deepCloneJson(raw));
    }
  }

  public getBranch(branchId: string): ExperimentBranch | undefined {
    return this.branches.get(branchId);
  }

  public listBranches(experimentId?: string): readonly ExperimentBranch[] {
    return [...this.branches.values()]
      .filter((b) => experimentId === undefined || b.experimentId === experimentId)
      .sort((a, b) => a.forkVirtualTimeUs - b.forkVirtualTimeUs || a.forkAfterSeq - b.forkAfterSeq || a.branchId.localeCompare(b.branchId));
  }

  public getReferencedForkCheckpointIds(experimentId?: string): ReadonlySet<string> {
    const ids = new Set<string>();
    for (const branch of this.listBranches(experimentId)) {
      if (branch.forkCheckpointId !== null) {
        ids.add(branch.forkCheckpointId);
      }
    }
    return ids;
  }

  /**
   * Collects cumulative applied mutations from the root ancestor down to branchId (cycle-guarded).
   */
  public collectAncestryMutations(branchId: string): readonly BranchMutationRecord[] {
    const chain: ExperimentBranch[] = [];
    const seen = new Set<string>();
    let cursor: ExperimentBranch | undefined = this.requireBranch(branchId);
    while (cursor) {
      if (seen.has(cursor.branchId)) {
        throw new ParadoxError("INVALID_STATE", `Cyclic branch ancestry detected at "${cursor.branchId}"`);
      }
      seen.add(cursor.branchId);
      chain.push(cursor);
      cursor = cursor.parentBranchId ? this.branches.get(cursor.parentBranchId) : undefined;
    }
    chain.reverse();
    const out: BranchMutationRecord[] = [];
    for (const node of chain) {
      out.push(...node.appliedMutations);
    }
    return out;
  }

  public recordCheckpointOnBranch(input: {
    readonly sim: HydratedSimulation;
    readonly effectiveConfig: ExperimentDefinitionV1;
    readonly branchId: string;
    readonly kind: CheckpointKind;
    readonly label?: string;
    readonly pinned?: boolean;
    readonly createdAtIso?: string;
  }): CheckpointRecord {
    const branch = this.requireBranch(input.branchId);
    const parentCkptId = branch.headCheckpointId ?? branch.forkCheckpointId ?? null;
    const result = this.checkpointManager.captureCheckpoint({
      sim: input.sim,
      effectiveConfig: input.effectiveConfig,
      experimentId: branch.experimentId,
      branchId: branch.branchId,
      parentCheckpointId: parentCkptId,
      branchMutationsApplied: this.collectAncestryMutations(branch.branchId),
      kind: input.kind,
      ...(input.label !== undefined ? { label: input.label } : {}),
      ...(input.pinned !== undefined ? { pinned: input.pinned } : {}),
      ...(input.createdAtIso !== undefined ? { createdAtIso: input.createdAtIso } : {}),
      baseTraceSegmentIds: branch.branchTraceSegmentIds,
      traceStartSeq: branch.forkTraceSeq + 1,
      referencedForkCheckpointIds: this.getReferencedForkCheckpointIds(branch.experimentId)
    });

    const updatedSegIds =
      result.newlySealedSegmentId !== null
        ? [...branch.branchTraceSegmentIds, result.newlySealedSegmentId]
        : [...branch.branchTraceSegmentIds];

    this.branches.set(branch.branchId, {
      ...branch,
      branchTraceSegmentIds: updatedSegIds,
      headCheckpointId: result.checkpoint.checkpointId,
      status: input.sim.engine.getRunStatus(),
      lastVirtualTimeUs: input.sim.engine.getVirtualTimeUs(),
      lastEventsProcessed: input.sim.engine.getEventsProcessed()
    });

    this.runTraceGc();
    return result.checkpoint;
  }

  /**
   * Seals current branch progress & outcome summary cleanly (without discarding branch-local delta traces).
   */
  public syncBranchProgress(branchId: string, sim: HydratedSimulation): ExperimentBranch {
    const branch = this.requireBranch(branchId);
    const status = sim.engine.getRunStatus();
    const virtualTimeUs = sim.engine.getVirtualTimeUs();
    const eventsProcessed = sim.engine.getEventsProcessed();
    const nextTraceSeq = sim.trace.getAnchor().nextTraceSeq - 1;
    const highestCovered = this.highestCoveredSeq(branch.branchTraceSegmentIds);

    const nextSegIds = [...branch.branchTraceSegmentIds];
    if (nextTraceSeq >= Math.max(branch.forkTraceSeq + 1, highestCovered + 1)) {
      const sealed = this.traceLineage.sealSegmentFromStore({
        experimentId: branch.experimentId,
        branchId: branch.branchId,
        traceStore: sim.trace,
        fromSeqInclusive: Math.max(branch.forkTraceSeq + 1, highestCovered + 1),
        toSeqInclusive: nextTraceSeq
      });
      if (sealed) {
        nextSegIds.push(sealed.segmentId);
      }
    }

    let outcomeSummary: BranchOutcomeSummary | undefined = branch.outcomeSummary;
    if (status === "COMPLETED_BY_CONDITION" || status === "ABORTED_LIMIT_EXCEEDED") {
      const repStats = extractReplicationStats(sim);
      const resStats = extractResilienceStats(sim);
      const consStats = extractConsensusStats(sim);
      outcomeSummary = {
        status,
        endTimeUs: virtualTimeUs,
        eventsProcessed,
        canonicalStateHash: sim.engine.getCanonicalStateHash(),
        metrics: deepCloneJson(sim.metrics.getSummary(virtualTimeUs)),
        ...(repStats
          ? {
              replicationSummary: repStats.summary,
              maxReplicaLagEntries: repStats.maxReplicaLagEntries
            }
          : {}),
        ...(resStats ? { resilienceSummary: resStats } : {}),
        ...(consStats ? { consensusSummary: consStats } : {})
      };
    }

    const updated: ExperimentBranch = {
      ...branch,
      branchTraceSegmentIds: nextSegIds,
      status,
      lastVirtualTimeUs: virtualTimeUs,
      lastEventsProcessed: eventsProcessed,
      ...(outcomeSummary !== undefined ? { outcomeSummary } : {})
    };
    this.branches.set(branchId, updated);
    return updated;
  }

  /**
   * Forks an isolated child branch from an immutable parent checkpoint, applying optional mutations atomically.
   */
  public forkBranch(input: ForkBranchInput): ForkBranchResult {
    const parentCkpt = this.checkpointManager.getCheckpoint(input.parentCheckpointId);
    if (!parentCkpt) {
      throw new ParadoxError("INVALID_STATE", `Parent checkpoint "${input.parentCheckpointId}" not found`);
    }
    if (
      parentCkpt.snapshot.kernelSnapshot.runStatus === "ABORTED_SAFETY_TIMEOUT" ||
      parentCkpt.snapshot.kernelSnapshot.runStatus === "ABORTED_USER_CANCEL" ||
      parentCkpt.snapshot.kernelSnapshot.runStatus === "FAILED_INTERNAL"
    ) {
      throw new ParadoxError(
        "INVALID_STATE",
        `Cannot fork branch from aborted or failed checkpoint "${parentCkpt.checkpointId}"`
      );
    }

    const existingInExp = this.listBranches(parentCkpt.experimentId);
    if (existingInExp.length >= this.maxBranchesPerExperiment) {
      throw new ParadoxError(
        "RESOURCE_LIMIT_EXCEEDED",
        `Reached maxBranchesPerExperiment (${String(this.maxBranchesPerExperiment)}). Delete unused branches before forking.`,
        { experimentId: parentCkpt.experimentId, maxBranchesPerExperiment: this.maxBranchesPerExperiment }
      );
    }

    const trimmedName = input.name.trim();
    if (trimmedName.length === 0 || trimmedName.length > 120) {
      throw new ParadoxError("INVALID_BRANCH_MUTATION", "Branch name must be 1–120 characters");
    }

    const mutations = input.mutations ?? [];
    if (mutations.length > BRANCHING_LIMITS.maxMutationsPerBatch) {
      throw new ParadoxError(
        "INVALID_BRANCH_MUTATION",
        `Batch exceeded maxMutationsPerBatch (${String(BRANCHING_LIMITS.maxMutationsPerBatch)})`
      );
    }

    const parentBranch = this.branches.get(parentCkpt.branchId);
    const cumulativePrior = parentCkpt.snapshot.branchMutationsApplied.length;
    if (cumulativePrior + mutations.length > BRANCHING_LIMITS.maxCumulativeBranchMutations) {
      throw new ParadoxError(
        "INVALID_BRANCH_MUTATION",
        `Cumulative branch mutations exceed ceiling (${String(BRANCHING_LIMITS.maxCumulativeBranchMutations)})`
      );
    }

    const sim = verifyAndRestoreSnapshotV2(parentCkpt.snapshot, input.hydrateOptions);
    if (sim.engine.getRunStatus() === "RUNNING") {
      sim.engine.pause();
    }
    let effectiveConfig = deepCloneJson(parentCkpt.snapshot.effectiveConfig);
    let appliedRecords: readonly BranchMutationRecord[] = [];

    if (mutations.length > 0) {
      const applier = input.mutationApplier ?? applyBranchMutationBatch;
      const applied = applier({
        sim,
        effectiveConfig,
        mutations,
        startingMutationSeq: cumulativePrior + 1
      });
      effectiveConfig = applied.effectiveConfig;
      appliedRecords = applied.appliedRecords;
      if (effectiveConfig.schemaVersion !== sim.engine.experimentSchemaVersion) {
        sim.engine.upgradeExperimentSchemaVersion(effectiveConfig.schemaVersion);
      }
      if (
        (effectiveConfig.schemaVersion === EXPERIMENT_SCHEMA_VERSION_1_2 ||
          effectiveConfig.schemaVersion === EXPERIMENT_SCHEMA_VERSION_1_3) &&
        !sim.engine.getComponent(RESILIENCE_MONITOR_ID)
      ) {
        const resilienceMonitor = new ResilienceMonitor();
        sim.engine.registerUpgradeSystemComponent(resilienceMonitor);
        sim.metrics.setResilienceProvider(() => resilienceMonitor.getSummary());
      }
    }

    let branchId = input.branchId ?? `branch-${String(this.nextBranchSeq++)}`;
    while (this.branches.has(branchId)) {
      if (input.branchId !== undefined) {
        throw new ParadoxError("INVALID_STATE", `Duplicate branchId "${branchId}"`);
      }
      branchId = `branch-${String(this.nextBranchSeq++)}`;
    }

    if (sim.consensusMonitor) {
      const forkedPairs = new Set<string>();
      for (const comp of sim.nodes.values()) {
        if (comp instanceof RaftNodeComponent) {
          const clusterId = comp.getClusterId();
          const sourceBranchId = comp.getBranchId();
          const pairKey = `${clusterId}\u0000${sourceBranchId}`;
          if (!forkedPairs.has(pairKey)) {
            forkedPairs.add(pairKey);
            if (sourceBranchId !== branchId) {
              sim.consensusMonitor.forkClusterLedger(clusterId, sourceBranchId, branchId);
            }
          }
          comp.setBranchId(branchId);
        }
      }
    }

    // Collect full immutable ancestor segment set up to parentCkpt.traceCutoffSeq
    const ancestorSegSet = new Set<string>(parentBranch?.ancestorTraceSegmentIds ?? []);
    for (const segId of parentCkpt.traceSegmentIds) {
      ancestorSegSet.add(segId);
    }
    const ancestorTraceSegmentIds = [...ancestorSegSet];

    const allAppliedSoFar = [
      ...parentCkpt.snapshot.branchMutationsApplied,
      ...appliedRecords
    ];

    const baseCap = this.checkpointManager.captureCheckpoint({
      sim,
      effectiveConfig,
      experimentId: parentCkpt.experimentId,
      branchId,
      parentCheckpointId: parentCkpt.checkpointId,
      branchMutationsApplied: allAppliedSoFar,
      kind: "BRANCH_BASE",
      label: `${trimmedName} @ fork`,
      pinned: true,
      ...(input.nowIso !== undefined ? { createdAtIso: input.nowIso } : {}),
      baseTraceSegmentIds: [],
      traceStartSeq: parentCkpt.traceCutoffSeq + 1,
      referencedForkCheckpointIds: new Set([
        ...this.getReferencedForkCheckpointIds(parentCkpt.experimentId),
        parentCkpt.checkpointId
      ])
    });

    const forkStatus = sim.engine.getRunStatus();
    const forkTimeUs = sim.engine.getVirtualTimeUs();
    const forkEventsProcessed = sim.engine.getEventsProcessed();
    const newBranch: ExperimentBranch = {
      branchId,
      experimentId: parentCkpt.experimentId,
      name: trimmedName,
      parentBranchId: parentCkpt.branchId,
      forkCheckpointId: parentCkpt.checkpointId,
      forkVirtualTimeUs: parentCkpt.virtualTimeUs,
      forkAfterSeq: parentCkpt.lastProcessedSeq,
      forkTraceSeq: parentCkpt.traceCutoffSeq,
      appliedMutations: appliedRecords,
      ancestorTraceSegmentIds,
      branchTraceSegmentIds:
        baseCap.newlySealedSegmentId !== null ? [baseCap.newlySealedSegmentId] : [],
      headCheckpointId: baseCap.checkpoint.checkpointId,
      status: forkStatus,
      lastVirtualTimeUs: forkTimeUs,
      lastEventsProcessed: forkEventsProcessed,
      ...(forkStatus === "COMPLETED_BY_CONDITION" || forkStatus === "ABORTED_LIMIT_EXCEEDED"
        ? (() => {
            const forkRep = extractReplicationStats(sim);
            const forkRes = extractResilienceStats(sim);
            const forkCons = extractConsensusStats(sim);
            return {
              outcomeSummary: {
                status: forkStatus,
                endTimeUs: forkTimeUs,
                eventsProcessed: forkEventsProcessed,
                canonicalStateHash: sim.engine.getCanonicalStateHash(),
                metrics: deepCloneJson(sim.metrics.getSummary(forkTimeUs)),
                ...(forkRep
                  ? {
                      replicationSummary: forkRep.summary,
                      maxReplicaLagEntries: forkRep.maxReplicaLagEntries
                    }
                  : {}),
                ...(forkRes ? { resilienceSummary: forkRes } : {}),
                ...(forkCons ? { consensusSummary: forkCons } : {})
              }
            };
          })()
        : {})
    };

    this.branches.set(branchId, newBranch);
    return {
      branch: newBranch,
      baseCheckpoint: baseCap.checkpoint,
      sim
    };
  }

  public getForkBoundariesForBranch(branchId: string): readonly ForkBoundaryMarker[] {
    const markers: ForkBoundaryMarker[] = [];
    let current = this.branches.get(branchId);
    while (current && current.parentBranchId !== null) {
      markers.push(buildForkBoundary(current.branchId, current.forkTraceSeq, current.forkVirtualTimeUs));
      current = this.branches.get(current.parentBranchId);
    }
    markers.sort((a, b) => a.forkTraceSeq - b.forkTraceSeq);
    return markers;
  }

  /**
   * Deletes a non-trunk branch (and optional dependent descendant subtree) and reclaims unreferenced checkpoints & trace segments.
   */
  public deleteBranch(
    branchId: string,
    options: { readonly cascade?: boolean } = {}
  ): {
    readonly deletedBranchIds: readonly string[];
    readonly deletedCheckpointIds: readonly string[];
    readonly deletedSegmentIds: readonly string[];
  } {
    if (branchId === "trunk") {
      throw new ParadoxError("INVALID_STATE", "Cannot delete root trunk branch");
    }
    const target = this.requireBranch(branchId);
    const children = this.listBranches(target.experimentId).filter((b) => b.parentBranchId === branchId);
    if (children.length > 0 && options.cascade !== true) {
      throw new ParadoxError(
        "INVALID_STATE",
        `Branch "${branchId}" has ${String(children.length)} child branch(es); pass cascade: true to delete subtree`
      );
    }

    const toDeleteBranchIds: string[] = [branchId];
    if (options.cascade) {
      const queue = [...children.map((c) => c.branchId)];
      while (queue.length > 0) {
        const nextId = queue.shift()!;
        toDeleteBranchIds.push(nextId);
        const subChildren = this.listBranches(target.experimentId).filter((b) => b.parentBranchId === nextId);
        for (const sc of subChildren) {
          queue.push(sc.branchId);
        }
      }
    }

    const branchDeleteSet = new Set(toDeleteBranchIds);
    for (const id of toDeleteBranchIds) {
      this.branches.delete(id);
    }

    const remainingRefs = this.getReferencedForkCheckpointIds(target.experimentId);
    const deletedCheckpointIds: string[] = [];
    for (const ckpt of this.checkpointManager.listCheckpoints(target.experimentId)) {
      if (branchDeleteSet.has(ckpt.branchId) && !remainingRefs.has(ckpt.checkpointId)) {
        deletedCheckpointIds.push(ckpt.checkpointId);
      }
    }
    this.checkpointManager.forceDeleteByIds(deletedCheckpointIds);
    const deletedSegmentIds = this.runTraceGc();

    return {
      deletedBranchIds: toDeleteBranchIds,
      deletedCheckpointIds,
      deletedSegmentIds
    };
  }

  public deleteCheckpointWithCascade(
    checkpointId: string,
    options: { readonly cascade?: boolean } = {}
  ): {
    readonly deletedCheckpointIds: readonly string[];
    readonly deletedBranchIds: readonly string[];
    readonly deletedSegmentIds: readonly string[];
  } {
    const ckpt = this.checkpointManager.getCheckpoint(checkpointId);
    if (!ckpt) {
      throw new ParadoxError("INVALID_STATE", `Checkpoint "${checkpointId}" not found`);
    }
    const dependentBranches = this.listBranches(ckpt.experimentId).filter(
      (b) => b.forkCheckpointId === checkpointId
    );
    if (dependentBranches.length > 0 && options.cascade !== true) {
      throw new ParadoxError(
        "CHECKPOINT_HAS_CHILDREN",
        `Checkpoint "${checkpointId}" is referenced by ${String(dependentBranches.length)} child branch(es)`
      );
    }

    const deletedBranchIds: string[] = [];
    const deletedCheckpointIds: string[] = [];
    for (const dep of dependentBranches) {
      if (this.branches.has(dep.branchId)) {
        const res = this.deleteBranch(dep.branchId, { cascade: true });
        deletedBranchIds.push(...res.deletedBranchIds);
        deletedCheckpointIds.push(...res.deletedCheckpointIds);
      }
    }

    this.checkpointManager.deleteCheckpoint(checkpointId, this.getReferencedForkCheckpointIds(ckpt.experimentId));
    deletedCheckpointIds.push(checkpointId);
    const deletedSegmentIds = this.runTraceGc();

    return {
      deletedCheckpointIds,
      deletedBranchIds,
      deletedSegmentIds
    };
  }

  public exportWorkspaceBundle(
    baseExperiment: ExperimentDefinitionV1,
    exportedAtIso = "1970-01-01T00:00:00.000Z"
  ): ExperimentWorkspaceBundleV2 {
    const expId = baseExperiment.metadata.id;
    return {
      bundleVersion: "2.0.0",
      exportedAtIso,
      baseExperiment: deepCloneJson(baseExperiment),
      checkpoints: this.checkpointManager.listCheckpoints(expId).map((c) => deepCloneJson(c)),
      branches: this.listBranches(expId).map((b) => deepCloneJson(b)),
      traceSegments: this.traceLineage
        .getAllSegments()
        .filter((s) => s.experimentId === expId)
        .map((s) => deepCloneJson(s))
    };
  }

  public loadWorkspaceBundle(bundle: ExperimentWorkspaceBundleV2): void {
    // D-10: Stage and validate in temporary managers before clearing live state.
    const stagingLineage = new TraceLineageStore();
    const stagingCheckpoints = new CheckpointManager(stagingLineage);
    const stagingBranches = new BranchManager(stagingCheckpoints, stagingLineage, {
      maxBranchesPerExperiment: this.maxBranchesPerExperiment
    });
    stagingLineage.loadSegments(bundle.traceSegments);
    stagingCheckpoints.loadCheckpoints(bundle.checkpoints);
    stagingBranches.loadBranches(bundle.branches);

    // M-02: Enforce cross-entity referential integrity & acyclicity before mutating live managers.
    const expectedExpId = bundle.baseExperiment.metadata.id;
    for (const branch of stagingBranches.listBranches()) {
      if (branch.experimentId !== expectedExpId) {
        throw new ParadoxError(
          "INVALID_EXPERIMENT_SCHEMA",
          `Bundle branch "${branch.branchId}" references experiment "${branch.experimentId}" (expected "${expectedExpId}")`
        );
      }
      if (branch.parentBranchId !== null && !stagingBranches.getBranch(branch.parentBranchId)) {
        throw new ParadoxError(
          "INVALID_EXPERIMENT_SCHEMA",
          `Bundle branch "${branch.branchId}" references missing parentBranchId "${branch.parentBranchId}"`
        );
      }
      if (branch.forkCheckpointId !== null && !stagingCheckpoints.getCheckpoint(branch.forkCheckpointId)) {
        throw new ParadoxError(
          "INVALID_EXPERIMENT_SCHEMA",
          `Bundle branch "${branch.branchId}" references missing forkCheckpointId "${branch.forkCheckpointId}"`
        );
      }
      if (
        branch.headCheckpointId !== null &&
        branch.headCheckpointId !== undefined &&
        !stagingCheckpoints.getCheckpoint(branch.headCheckpointId)
      ) {
        throw new ParadoxError(
          "INVALID_EXPERIMENT_SCHEMA",
          `Bundle branch "${branch.branchId}" references missing headCheckpointId "${branch.headCheckpointId}"`
        );
      }
      for (const segId of branch.ancestorTraceSegmentIds) {
        if (!stagingLineage.getSegment(segId)) {
          throw new ParadoxError(
            "INVALID_EXPERIMENT_SCHEMA",
            `Bundle branch "${branch.branchId}" references missing ancestor trace segment "${segId}"`
          );
        }
      }
      for (const segId of branch.branchTraceSegmentIds) {
        if (!stagingLineage.getSegment(segId)) {
          throw new ParadoxError(
            "INVALID_EXPERIMENT_SCHEMA",
            `Bundle branch "${branch.branchId}" references missing trace segment "${segId}"`
          );
        }
      }
      // Cycle check along parentBranchId ancestry
      const seen = new Set<string>([branch.branchId]);
      let parentId = branch.parentBranchId;
      while (parentId !== null) {
        if (seen.has(parentId)) {
          throw new ParadoxError(
            "INVALID_EXPERIMENT_SCHEMA",
            `Bundle branch ancestry contains a cycle involving "${parentId}"`
          );
        }
        seen.add(parentId);
        parentId = stagingBranches.getBranch(parentId)?.parentBranchId ?? null;
      }
    }

    this.clear();
    this.traceLineage.loadSegments(bundle.traceSegments);
    this.checkpointManager.loadCheckpoints(bundle.checkpoints);
    this.loadBranches(bundle.branches);
  }

  public clear(): void {
    this.branches.clear();
    this.checkpointManager.clear();
    this.traceLineage.clear();
    this.nextBranchSeq = 1;
  }

  private runTraceGc(): readonly string[] {
    return this.traceLineage.garbageCollectUnreferenced(
      this.listBranches(),
      this.checkpointManager.listCheckpoints()
    );
  }

  private highestCoveredSeq(segmentIds: readonly string[]): number {
    let maxSeq = 0;
    for (const id of segmentIds) {
      const seg = this.traceLineage.getSegment(id);
      if (seg && seg.endSeq > maxSeq) {
        maxSeq = seg.endSeq;
      }
    }
    return maxSeq;
  }

  private requireBranch(branchId: string): ExperimentBranch {
    const branch = this.branches.get(branchId);
    if (!branch) {
      throw new ParadoxError("INVALID_STATE", `Branch "${branchId}" not found`);
    }
    return branch;
  }
}
