import type {
  AutoCheckpointPolicy,
  BranchComparisonReport,
  BranchMutation,
  ComparisonObservationWindow,
  ExperimentBranch,
  ExperimentWorkspaceBundleV2,
  ForkBoundaryMarker
} from "@paradox/branching";
import type { LinkTelemetrySnapshot, NodeTelemetrySnapshot } from "@paradox/components";
import { asSimTimeUs, type RecordedCommand, type RunStatus, type SimTimeUs } from "@paradox/core";
import type { LiveFaultInput } from "@paradox/faults";
import { LAB_HEALTHY_THREE_TIER, getReferenceLabById } from "@paradox/labs";
import type { ConsensusSummaryView, MetricsSnapshot, ResilienceSummaryView } from "@paradox/metrics";
import type { ReplicationConsistencySummary } from "@paradox/protocols";
import {
  CONSENSUS_ENGINE_COMPATIBILITY,
  EXPERIMENT_SCHEMA_VERSION_1_1,
  EXPERIMENT_SCHEMA_VERSION_1_2,
  EXPERIMENT_SCHEMA_VERSION_1_3,
  REPLICATION_ENGINE_COMPATIBILITY,
  RESILIENCE_ENGINE_COMPATIBILITY,
  assessExperimentEngineCompatibility,
  hasConsensusFeatures,
  hasReplicationFeatures,
  hasResilienceFeatures,
  validateExperiment,
  type ExperimentDefinitionV1,
  type ExperimentLink,
  type ExperimentNode,
  type ExperimentScheduledFault,
  type ValidationResult
} from "@paradox/schema";
import type { TraceEvent, TraceFilter } from "@paradox/trace";
import { useStore } from "zustand";
import { createStore, type StoreApi } from "zustand/vanilla";
import {
  StudioStorageError,
  defaultExperimentRepository,
  type IndexedDbExperimentRepository,
  type SavedExperimentRecord,
  type StorageQuotaInfo
} from "../storage/indexeddb.js";
import type {
  CheckpointSummary,
  ConsensusClusterReportView,
  ConsensusNodeDetailSnapshot,
  ConsensusTelemetryPoint,
  FaultTimelineMarker,
  PlaybackSpeed,
  ReplicationNodeDetailSnapshot,
  ReplicationTelemetryPoint,
  ResilienceNodeDetailSnapshot,
  ResilienceTelemetryPoint,
  SimulationTelemetrySnapshot,
  WorkerErrorInfo
} from "../types/worker-protocol.js";
import { SimulationWorkerClient, type SimulationWorkerClientOptions } from "../worker/worker-client.js";
import { cloneExperimentDefinition, createDefaultLink, createDefaultNode } from "./topology-templates.js";

export type BottomWorkbenchTab = "events" | "causal" | "metrics" | "compare";
export type RightInspectorTab = "config" | "state" | "faults";
export type LeftSidebarTab = "catalog" | "tree";

export interface CausalChainState {
  readonly targetEvent: TraceEvent | null;
  readonly ancestors: readonly TraceEvent[];
  readonly descendants: readonly TraceEvent[];
  readonly loading: boolean;
}

export interface StructuralMutationResult {
  readonly ok: boolean;
  readonly reason?: string;
}

export interface StudioStoreState {
  readonly draftExperiment: ExperimentDefinitionV1;
  readonly validation: ValidationResult;
  readonly experimentDirty: boolean;
  readonly activeLabId: string | null;

  readonly runStatus: RunStatus;
  readonly virtualTimeUs: SimTimeUs;
  readonly eventsProcessed: number;
  readonly pendingEventsCount: number;
  readonly recordedCommands: readonly RecordedCommand[];
  readonly nodeTelemetryById: Readonly<Record<string, NodeTelemetrySnapshot>>;
  readonly linkTelemetryById: Readonly<Record<string, LinkTelemetrySnapshot>>;
  readonly metrics: MetricsSnapshot | null;
  readonly replicationSummary: ReplicationConsistencySummary | null;
  readonly replicationTimeSeries: readonly ReplicationTelemetryPoint[];
  readonly replicationNodeDetails: Readonly<Record<string, ReplicationNodeDetailSnapshot>>;
  readonly resilienceSummary: ResilienceSummaryView | null;
  readonly resilienceTimeSeries: readonly ResilienceTelemetryPoint[];
  readonly resilienceNodeDetails: Readonly<Record<string, ResilienceNodeDetailSnapshot>>;
  readonly consensusSummary: ConsensusSummaryView | null;
  readonly consensusTimeSeries: readonly ConsensusTelemetryPoint[];
  readonly consensusNodeDetails: Readonly<Record<string, ConsensusNodeDetailSnapshot>>;
  readonly consensusClusters: readonly ConsensusClusterReportView[];
  readonly faultMarkers: readonly FaultTimelineMarker[];
  readonly canonicalStateHash: string | undefined;
  readonly workerError: WorkerErrorInfo | null;
  readonly networkLockdownActive: boolean;

  readonly traceEvents: readonly TraceEvent[];
  readonly traceTotalSize: number;
  readonly traceMaxEvents: number;
  readonly traceTruncated: boolean;
  readonly traceEvictedCount: number;
  readonly traceFilter: TraceFilter;
  readonly selectedTraceId: string | null;
  readonly causalChain: CausalChainState;

  readonly playbackSpeed: PlaybackSpeed;
  readonly selectedNodeId: string | null;
  readonly selectedLinkId: string | null;
  readonly inspectorTab: RightInspectorTab;
  readonly bottomTab: BottomWorkbenchTab;
  readonly leftSidebarTab: LeftSidebarTab;

  readonly activeBranchId: string;
  readonly activeEffectiveConfig: ExperimentDefinitionV1 | null;
  readonly autoCheckpointPolicy: AutoCheckpointPolicy;
  readonly checkpoints: readonly CheckpointSummary[];
  readonly branches: readonly ExperimentBranch[];
  readonly forkBoundaries: readonly ForkBoundaryMarker[];
  readonly comparisonBranchAId: string;
  readonly comparisonBranchBId: string | null;
  readonly comparisonWindowMode: ComparisonObservationWindow;
  readonly comparisonReport: BranchComparisonReport | null;
  readonly comparisonProgress: number | null;
  readonly comparisonLoading: boolean;
  readonly forkModalCheckpointId: string | null;

  readonly savedExperiments: readonly SavedExperimentRecord[];
  readonly storageQuota: StorageQuotaInfo | null;
  readonly storageStatusMessage: string | null;
  readonly incompatibleWorkspaceId: string | null;
  readonly lockNotice: string | null;
  readonly workerBusy: boolean;

  readonly modelDocsOpen: boolean;
  readonly modelDocsInitialKind: string | null;
  readonly importExportOpen: boolean;

  // Actions
  readonly updateMetadata: (patch: Partial<ExperimentDefinitionV1["metadata"]>) => StructuralMutationResult;
  readonly updateSeed: (seed: string | number) => StructuralMutationResult;
  readonly updateTermination: (
    patch: Partial<ExperimentDefinitionV1["termination"]>
  ) => StructuralMutationResult;
  readonly addNode: (
    kind: ExperimentNode["kind"],
    position?: { readonly x: number; readonly y: number }
  ) => StructuralMutationResult;
  readonly addRaftCluster: (count: 3 | 5) => StructuralMutationResult;
  readonly updateNode: (
    nodeId: string,
    updater: (node: ExperimentNode) => ExperimentNode
  ) => StructuralMutationResult;
  readonly moveNodePosition: (
    nodeId: string,
    position: { readonly x: number; readonly y: number }
  ) => StructuralMutationResult;
  readonly deleteNode: (nodeId: string) => StructuralMutationResult;
  readonly addLink: (sourceId: string, targetId: string) => StructuralMutationResult;
  readonly updateLink: (
    linkId: string,
    updater: (link: ExperimentLink) => ExperimentLink
  ) => StructuralMutationResult;
  readonly deleteLink: (linkId: string) => StructuralMutationResult;
  readonly addScheduledFault: (fault: ExperimentScheduledFault) => StructuralMutationResult;
  readonly removeScheduledFault: (faultId: string) => StructuralMutationResult;
  readonly loadExperimentDefinition: (
    definition: ExperimentDefinitionV1,
    options?: { readonly activeLabId?: string | null }
  ) => Promise<void>;
  readonly loadReferenceLab: (labId: string) => Promise<void>;

  readonly runSimulation: () => Promise<void>;
  readonly pauseSimulation: () => Promise<void>;
  readonly stepSimulation: () => Promise<void>;
  readonly resetSimulation: () => Promise<void>;
  readonly setPlaybackSpeed: (speed: PlaybackSpeed) => Promise<void>;
  readonly injectLiveFault: (fault: LiveFaultInput) => Promise<void>;
  readonly abortUserCancel: () => void;

  readonly setAutoCheckpointPolicy: (policy: AutoCheckpointPolicy) => Promise<void>;
  readonly captureCheckpoint: (label?: string) => Promise<CheckpointSummary | null>;
  readonly setCheckpointPinned: (checkpointId: string, pinned: boolean) => Promise<void>;
  readonly deleteCheckpoint: (checkpointId: string, cascade?: boolean) => Promise<boolean>;
  readonly restoreCheckpoint: (checkpointId: string) => Promise<boolean>;
  readonly openForkModal: (checkpointId: string) => void;
  readonly closeForkModal: () => void;
  readonly forkAndMutateBranch: (input: {
    readonly parentCheckpointId: string;
    readonly name: string;
    readonly mutations: readonly BranchMutation[];
    readonly runImmediately?: boolean;
  }) => Promise<ExperimentBranch | null>;
  readonly switchBranch: (branchId: string) => Promise<boolean>;
  readonly deleteBranch: (branchId: string, cascade?: boolean) => Promise<boolean>;
  readonly setComparisonBranchIds: (branchIdA: string, branchIdB: string | null) => void;
  readonly setComparisonWindowMode: (mode: ComparisonObservationWindow) => void;
  readonly runBranchComparison: (
    branchIdA?: string,
    branchIdB?: string,
    windowMode?: ComparisonObservationWindow
  ) => Promise<BranchComparisonReport | null>;
  readonly exportWorkspaceBundle: () => Promise<ExperimentWorkspaceBundleV2 | null>;
  readonly importWorkspaceBundle: (bundle: ExperimentWorkspaceBundleV2) => Promise<boolean>;
  readonly exportBranchAsExperiment: (branchId: string) => Promise<ExperimentDefinitionV1 | null>;

  readonly selectNode: (nodeId: string | null) => void;
  readonly selectLink: (linkId: string | null) => void;
  readonly setInspectorTab: (tab: RightInspectorTab) => void;
  readonly setBottomTab: (tab: BottomWorkbenchTab) => void;
  readonly setLeftSidebarTab: (tab: LeftSidebarTab) => void;
  readonly setTraceFilter: (patch: Partial<TraceFilter>) => void;
  readonly clearTraceFilter: () => void;
  readonly selectTraceEvent: (traceId: string | null, switchToCausal?: boolean) => Promise<void>;
  readonly openModelDocs: (kind?: string | null) => void;
  readonly closeModelDocs: () => void;
  readonly openImportExport: () => void;
  readonly closeImportExport: () => void;
  readonly dismissLockNotice: () => void;
  readonly dismissWorkerError: () => void;

  readonly refreshSavedExperiments: () => Promise<void>;
  readonly saveCurrentExperiment: () => Promise<boolean>;
  readonly loadSavedExperiment: (id: string) => Promise<void>;
  readonly loadSavedDefinitionOnly: (id: string) => Promise<void>;
  readonly exportRawSavedWorkspaceJson: (id: string) => Promise<string | null>;
  readonly duplicateSavedExperiment: (id: string) => Promise<void>;
  readonly deleteSavedExperiment: (id: string) => Promise<void>;

  readonly applyTelemetrySnapshot: (snapshot: SimulationTelemetrySnapshot) => void;
  readonly dispose: () => void;
}

export interface CreateStudioStoreDependencies {
  readonly workerClient?: SimulationWorkerClient;
  readonly workerClientOptions?: Omit<
    SimulationWorkerClientOptions,
    "onTelemetry" | "onError" | "onWatchdogAbort"
  >;
  readonly repository?: IndexedDbExperimentRepository;
  readonly initialExperiment?: ExperimentDefinitionV1;
}

function lockReason(status: RunStatus): string {
  return `Topology & capacity are locked while simulation is ${status}. Reset simulation to edit.`;
}

function mapNodesTelemetry(list: readonly NodeTelemetrySnapshot[]): Record<string, NodeTelemetrySnapshot> {
  const map: Record<string, NodeTelemetrySnapshot> = {};
  for (const item of list) {
    map[item.id] = item;
  }
  return map;
}

function mapLinksTelemetry(list: readonly LinkTelemetrySnapshot[]): Record<string, LinkTelemetrySnapshot> {
  const map: Record<string, LinkTelemetrySnapshot> = {};
  for (const item of list) {
    map[item.id] = item;
  }
  return map;
}

export function createStudioStore(deps: CreateStudioStoreDependencies = {}): StoreApi<StudioStoreState> {
  const initialDef = cloneExperimentDefinition(deps.initialExperiment ?? LAB_HEALTHY_THREE_TIER.definition);
  const initialValidation = validateExperiment(initialDef);
  const repository = deps.repository ?? defaultExperimentRepository;

  let clientInitializedForCurrentDraft = false;

  const storeHolder: { api?: StoreApi<StudioStoreState> } = {};

  const workerClient =
    deps.workerClient ??
    new SimulationWorkerClient({
      ...deps.workerClientOptions,
      onTelemetry: (snapshot) => {
        storeHolder.api?.getState().applyTelemetrySnapshot(snapshot);
      },
      onError: (err) => {
        storeHolder.api?.setState({ workerError: err, workerBusy: false });
      },
      onWatchdogAbort: (message) => {
        clientInitializedForCurrentDraft = false;
        storeHolder.api?.setState({
          runStatus: "ABORTED_SAFETY_TIMEOUT",
          workerError: {
            code: "WORKER_SAFETY_ABORT",
            message
          },
          workerBusy: false
        });
      }
    });

  const applyDraft = (
    mutator: (draft: ExperimentDefinitionV1) => ExperimentDefinitionV1
  ): StructuralMutationResult => {
    const api = storeHolder.api!;
    const state = api.getState();
    if (state.runStatus !== "IDLE" || state.activeBranchId !== "trunk") {
      const reason =
        state.activeBranchId !== "trunk"
          ? `Forked branch "${state.activeBranchId}" cannot edit base topology directly. Use Fork & Mutate or switch to trunk and Reset.`
          : lockReason(state.runStatus);
      api.setState({ lockNotice: reason });
      return { ok: false, reason };
    }
    const mutatedDraft = mutator(cloneExperimentDefinition(state.draftExperiment));
    const compat = assessExperimentEngineCompatibility(mutatedDraft);
    const needsConsensusUpgrade =
      hasConsensusFeatures(mutatedDraft) &&
      (mutatedDraft.schemaVersion !== EXPERIMENT_SCHEMA_VERSION_1_3 ||
        compat.legacyGenesisRange ||
        !compat.compatible ||
        assessExperimentEngineCompatibility(mutatedDraft, "0.4.0").compatible ||
        assessExperimentEngineCompatibility(mutatedDraft, "0.3.0").compatible ||
        assessExperimentEngineCompatibility(mutatedDraft, "0.2.0").compatible ||
        assessExperimentEngineCompatibility(mutatedDraft, "0.1.0").compatible);
    const needsResilienceUpgrade =
      !needsConsensusUpgrade &&
      mutatedDraft.schemaVersion !== EXPERIMENT_SCHEMA_VERSION_1_3 &&
      hasResilienceFeatures(mutatedDraft) &&
      (mutatedDraft.schemaVersion !== EXPERIMENT_SCHEMA_VERSION_1_2 ||
        compat.legacyGenesisRange ||
        !compat.compatible ||
        assessExperimentEngineCompatibility(mutatedDraft, "0.3.0").compatible ||
        assessExperimentEngineCompatibility(mutatedDraft, "0.2.0").compatible ||
        assessExperimentEngineCompatibility(mutatedDraft, "0.1.0").compatible);
    const needsReplicationUpgrade =
      !needsConsensusUpgrade &&
      !needsResilienceUpgrade &&
      mutatedDraft.schemaVersion !== EXPERIMENT_SCHEMA_VERSION_1_3 &&
      mutatedDraft.schemaVersion !== EXPERIMENT_SCHEMA_VERSION_1_2 &&
      hasReplicationFeatures(mutatedDraft) &&
      (mutatedDraft.schemaVersion !== EXPERIMENT_SCHEMA_VERSION_1_1 ||
        compat.legacyGenesisRange ||
        !compat.compatible ||
        assessExperimentEngineCompatibility(mutatedDraft, "0.2.0").compatible ||
        assessExperimentEngineCompatibility(mutatedDraft, "0.1.0").compatible);

    const nextDraft = needsConsensusUpgrade
      ? {
          ...mutatedDraft,
          schemaVersion: EXPERIMENT_SCHEMA_VERSION_1_3,
          engineCompatibility: CONSENSUS_ENGINE_COMPATIBILITY,
          termination: {
            ...mutatedDraft.termination,
            maxVirtualTimeMs: mutatedDraft.termination.maxVirtualTimeMs ?? 5_000
          }
        }
      : needsResilienceUpgrade
        ? {
            ...mutatedDraft,
            schemaVersion: EXPERIMENT_SCHEMA_VERSION_1_2,
            engineCompatibility: RESILIENCE_ENGINE_COMPATIBILITY
          }
        : needsReplicationUpgrade
          ? {
              ...mutatedDraft,
              schemaVersion: EXPERIMENT_SCHEMA_VERSION_1_1,
              engineCompatibility: REPLICATION_ENGINE_COMPATIBILITY
            }
          : mutatedDraft;
    const nextValidation = validateExperiment(nextDraft);
    clientInitializedForCurrentDraft = false;
    api.setState({
      draftExperiment: nextDraft,
      validation: nextValidation,
      experimentDirty: true,
      lockNotice: null,
      workerError: null
    });
    return { ok: true };
  };

  const storeApi = createStore<StudioStoreState>((set, get) => ({
    draftExperiment: initialDef,
    validation: initialValidation,
    experimentDirty: false,
    activeLabId: deps.initialExperiment ? null : LAB_HEALTHY_THREE_TIER.id,

    runStatus: "IDLE",
    virtualTimeUs: asSimTimeUs(0),
    eventsProcessed: 0,
    pendingEventsCount: 0,
    recordedCommands: [],
    nodeTelemetryById: {},
    linkTelemetryById: {},
    metrics: null,
    replicationSummary: null,
    replicationTimeSeries: [],
    replicationNodeDetails: {},
    resilienceSummary: null,
    resilienceTimeSeries: [],
    resilienceNodeDetails: {},
    consensusSummary: null,
    consensusTimeSeries: [],
    consensusNodeDetails: {},
    consensusClusters: [],
    faultMarkers: [],
    canonicalStateHash: undefined,
    workerError: null,
    networkLockdownActive: false,

    traceEvents: [],
    traceTotalSize: 0,
    traceMaxEvents: initialDef.limits?.maxTraceEvents ?? 50_000,
    traceTruncated: false,
    traceEvictedCount: 0,
    traceFilter: {},
    selectedTraceId: null,
    causalChain: { targetEvent: null, ancestors: [], descendants: [], loading: false },

    playbackSpeed: "1x",
    selectedNodeId: initialDef.nodes[0]?.id ?? null,
    selectedLinkId: null,
    inspectorTab: "config",
    bottomTab: "events",
    leftSidebarTab: "catalog",

    activeBranchId: "trunk",
    activeEffectiveConfig: null,
    autoCheckpointPolicy: { mode: "OFF" },
    checkpoints: [],
    branches: [],
    forkBoundaries: [],
    comparisonBranchAId: "trunk",
    comparisonBranchBId: null,
    comparisonWindowMode: "SHARED_HORIZON",
    comparisonReport: null,
    comparisonProgress: null,
    comparisonLoading: false,
    forkModalCheckpointId: null,

    savedExperiments: [],
    storageQuota: null,
    storageStatusMessage: null,
    incompatibleWorkspaceId: null,
    lockNotice: null,
    workerBusy: false,

    modelDocsOpen: false,
    modelDocsInitialKind: null,
    importExportOpen: false,

    updateMetadata: (patch) =>
      applyDraft((draft) => ({
        ...draft,
        metadata: {
          ...draft.metadata,
          ...patch
        }
      })),

    updateSeed: (seed) =>
      applyDraft((draft) => ({
        ...draft,
        seed
      })),

    updateTermination: (patch) =>
      applyDraft((draft) => ({
        ...draft,
        termination: {
          ...draft.termination,
          ...patch
        }
      })),

    addNode: (kind, position) => {
      let createdId: string | null = null;
      const res = applyDraft((draft) => {
        const node = createDefaultNode(kind, draft.nodes, position);
        createdId = node.id;
        const nodes = [...draft.nodes, node].map((n) => {
          if (
            node.kind === "replicated_replica" &&
            n.kind === "replicated_primary" &&
            n.id === node.config.primaryId &&
            !n.config.replicaIds.includes(node.id)
          ) {
            return {
              ...n,
              config: {
                ...n.config,
                replicaIds: [...n.config.replicaIds, node.id]
              }
            };
          }
          return n;
        });
        return {
          ...draft,
          nodes
        };
      });
      if (res.ok && createdId) {
        set({ selectedNodeId: createdId, selectedLinkId: null });
      }
      return res;
    },

    addRaftCluster: (count) => {
      let firstCreatedId: string | null = null;
      const res = applyDraft((draft) => {
        const existingIds = new Set(draft.nodes.map((n) => n.id));
        const existingClusterIds = new Set(
          draft.nodes.filter((n) => n.kind === "raft_node").map((n) => n.config.clusterId)
        );
        let cNum = 1;
        while (existingClusterIds.has(`raft-cluster-${String(cNum)}`)) {
          cNum += 1;
        }
        const clusterId = `raft-cluster-${String(cNum)}`;
        const clusterNodeIds: string[] = [];
        let nodeNum = 1;
        while (clusterNodeIds.length < count) {
          const candidateId = `raft-${String(nodeNum)}`;
          nodeNum += 1;
          if (!existingIds.has(candidateId)) {
            existingIds.add(candidateId);
            clusterNodeIds.push(candidateId);
          }
        }
        firstCreatedId = clusterNodeIds[0] ?? null;

        const baseOffsetY = 70 + existingClusterIds.size * 380;
        const newNodes: ExperimentNode[] = clusterNodeIds.map((id, idx) => ({
          id,
          kind: "raft_node",
          label: `Raft ${id.replace("raft-", "#")}`,
          position: {
            x: 480 + (idx % 2) * 210,
            y: baseOffsetY + Math.floor(idx / 2) * 145
          },
          config: {
            clusterId,
            clusterNodeIds,
            storageMode: "DURABLE_ATOMIC_FSYNC",
            readConsistency: "READ_AS_LOG_ENTRY",
            heartbeatIntervalMs: 25,
            electionTimeoutMinMs: 120,
            electionTimeoutMaxMs: 220,
            diskFlushLatencyMs: 1
          }
        }));

        const nextLinks = [...draft.links];
        for (let i = 0; i < clusterNodeIds.length; i++) {
          for (let j = i + 1; j < clusterNodeIds.length; j++) {
            const created = createDefaultLink(clusterNodeIds[i]!, clusterNodeIds[j]!, nextLinks);
            if (created) {
              nextLinks.push(created);
            }
          }
        }

        return {
          ...draft,
          nodes: [...draft.nodes, ...newNodes],
          links: nextLinks
        };
      });
      if (res.ok && firstCreatedId) {
        set({ selectedNodeId: firstCreatedId, selectedLinkId: null });
      }
      return res;
    },

    updateNode: (nodeId, updater) =>
      applyDraft((draft) => ({
        ...draft,
        nodes: draft.nodes.map((n) => (n.id === nodeId ? updater(n) : n))
      })),

    moveNodePosition: (nodeId, position) =>
      applyDraft((draft) => ({
        ...draft,
        nodes: draft.nodes.map((n) => (n.id === nodeId ? { ...n, position } : n))
      })),

    deleteNode: (nodeId) => {
      const res = applyDraft((draft) => ({
        ...draft,
        nodes: draft.nodes
          .filter((n) => n.id !== nodeId)
          .map((n) => {
            if (n.kind === "replicated_primary" && n.config.replicaIds.includes(nodeId)) {
              const remaining = n.config.replicaIds.filter((id) => id !== nodeId);
              return {
                ...n,
                config: {
                  ...n.config,
                  replicaIds: remaining,
                  ...(n.config.requiredSyncReplicas !== undefined
                    ? { requiredSyncReplicas: Math.min(n.config.requiredSyncReplicas, remaining.length) }
                    : {})
                }
              };
            }
            if (n.kind === "app_server") {
              const filteredReads = n.config.downstreamReadTargets?.filter((id) => id !== nodeId);
              const filteredConsensus = n.config.downstreamConsensusTargets?.filter((id) => id !== nodeId);
              const {
                downstreamTargetId: oldTarget,
                downstreamWriteTargetId: oldWrite,
                downstreamReadTargets: _oldReads,
                downstreamConsensusTargets: _oldConsensus,
                ...restCfg
              } = n.config;
              return {
                ...n,
                config: {
                  ...restCfg,
                  ...(oldTarget && oldTarget !== nodeId ? { downstreamTargetId: oldTarget } : {}),
                  ...(oldWrite && oldWrite !== nodeId ? { downstreamWriteTargetId: oldWrite } : {}),
                  ...(filteredReads && filteredReads.length > 0 ? { downstreamReadTargets: filteredReads } : {}),
                  ...(filteredConsensus && filteredConsensus.length > 0
                    ? { downstreamConsensusTargets: filteredConsensus }
                    : {})
                }
              };
            }
            if (n.kind === "client" && n.config.consensusPeerIds?.includes(nodeId)) {
              const filteredPeers = n.config.consensusPeerIds.filter((id) => id !== nodeId);
              const { consensusPeerIds: _oldPeers, ...restCfg } = n.config;
              return {
                ...n,
                config: {
                  ...restCfg,
                  ...(filteredPeers.length > 0 ? { consensusPeerIds: filteredPeers } : {})
                }
              };
            }
            if (n.kind === "load_balancer" && n.config.targets.includes(nodeId)) {
              return {
                ...n,
                config: {
                  ...n.config,
                  targets: n.config.targets.filter((id) => id !== nodeId)
                }
              };
            }
            if (n.kind === "message_queue" && n.config.consumerIds.includes(nodeId)) {
              return {
                ...n,
                config: {
                  ...n.config,
                  consumerIds: n.config.consumerIds.filter((id) => id !== nodeId)
                }
              };
            }
            return n;
          }),
        links: draft.links.filter((l) => l.sourceId !== nodeId && l.targetId !== nodeId),
        faults: draft.faults.filter((f) => f.targetId !== nodeId)
      }));
      if (res.ok && get().selectedNodeId === nodeId) {
        set({ selectedNodeId: get().draftExperiment.nodes[0]?.id ?? null });
      }
      return res;
    },

    addLink: (sourceId, targetId) => {
      let createdLinkId: string | null = null;
      const res = applyDraft((draft) => {
        const newLink = createDefaultLink(sourceId, targetId, draft.links);
        if (!newLink) return draft;
        createdLinkId = newLink.id;
        return {
          ...draft,
          links: [...draft.links, newLink]
        };
      });
      if (res.ok && createdLinkId) {
        set({ selectedLinkId: createdLinkId, selectedNodeId: null });
      }
      return res;
    },

    updateLink: (linkId, updater) =>
      applyDraft((draft) => ({
        ...draft,
        links: draft.links.map((l) => (l.id === linkId ? updater(l) : l))
      })),

    deleteLink: (linkId) => {
      const res = applyDraft((draft) => ({
        ...draft,
        links: draft.links.filter((l) => l.id !== linkId),
        faults: draft.faults.filter((f) => f.targetId !== linkId)
      }));
      if (res.ok && get().selectedLinkId === linkId) {
        set({ selectedLinkId: null });
      }
      return res;
    },

    addScheduledFault: (fault) =>
      applyDraft((draft) => ({
        ...draft,
        faults: [...draft.faults, fault].sort((a, b) => a.atTimeMs - b.atTimeMs)
      })),

    removeScheduledFault: (faultId) =>
      applyDraft((draft) => ({
        ...draft,
        faults: draft.faults.filter((f) => f.id !== faultId)
      })),

    loadExperimentDefinition: async (definition, options) => {
      const cloned = cloneExperimentDefinition(definition);
      const checked = validateExperiment(cloned);
      clientInitializedForCurrentDraft = false;

      if (get().runStatus === "RUNNING") {
        try {
          await workerClient.pause();
        } catch {
          // Ignore if worker was uninitialized.
        }
      }

      set({
        draftExperiment: checked.experiment ?? cloned,
        validation: checked,
        experimentDirty: false,
        activeLabId: options?.activeLabId ?? null,
        runStatus: "IDLE",
        virtualTimeUs: asSimTimeUs(0),
        eventsProcessed: 0,
        pendingEventsCount: 0,
        recordedCommands: [],
        nodeTelemetryById: {},
        linkTelemetryById: {},
        metrics: null,
        replicationSummary: null,
        replicationTimeSeries: [],
        replicationNodeDetails: {},
        resilienceSummary: null,
        resilienceTimeSeries: [],
        resilienceNodeDetails: {},
        consensusSummary: null,
        consensusTimeSeries: [],
        consensusNodeDetails: {},
        consensusClusters: [],
        faultMarkers: [],
        canonicalStateHash: undefined,
        workerError: null,
        traceEvents: [],
        traceTotalSize: 0,
        traceMaxEvents: cloned.limits?.maxTraceEvents ?? 50_000,
        traceTruncated: false,
        traceEvictedCount: 0,
        selectedTraceId: null,
        causalChain: { targetEvent: null, ancestors: [], descendants: [], loading: false },
        selectedNodeId: cloned.nodes[0]?.id ?? null,
        selectedLinkId: null,
        lockNotice: null,
        activeBranchId: "trunk",
        activeEffectiveConfig: null,
        checkpoints: [],
        branches: [],
        forkBoundaries: [],
        comparisonBranchAId: "trunk",
        comparisonBranchBId: null,
        comparisonReport: null,
        comparisonProgress: null,
        comparisonLoading: false,
        forkModalCheckpointId: null
      });

      if (checked.valid && checked.experiment) {
        set({ workerBusy: true });
        try {
          await workerClient.initExperiment(checked.experiment);
          clientInitializedForCurrentDraft = true;
          if (get().autoCheckpointPolicy.mode !== "OFF") {
            await workerClient.setAutoCheckpointPolicy(get().autoCheckpointPolicy);
          }
        } catch (err) {
          set({
            workerError: {
              code: "UNKNOWN_ERROR",
              message: err instanceof Error ? err.message : String(err)
            }
          });
        } finally {
          set({ workerBusy: false });
        }
      }
    },

    loadReferenceLab: async (labId) => {
      const lab = getReferenceLabById(labId);
      if (!lab) return;
      await get().loadExperimentDefinition(lab.definition, { activeLabId: lab.id });
    },

    runSimulation: async () => {
      const state = get();
      if (!state.validation.valid || !state.validation.experiment) {
        set({
          workerError: {
            code: "VALIDATION_ERROR",
            message: "Fix validation errors before starting simulation.",
            issues: state.validation.issues
          }
        });
        return;
      }

      set({ workerBusy: true, workerError: null, lockNotice: null });
      try {
        if (!clientInitializedForCurrentDraft || state.runStatus === "IDLE") {
          await workerClient.initExperiment(state.validation.experiment);
          clientInitializedForCurrentDraft = true;
          if (get().autoCheckpointPolicy.mode !== "OFF") {
            await workerClient.setAutoCheckpointPolicy(get().autoCheckpointPolicy);
          }
        }
        await workerClient.run(get().playbackSpeed);
        set({ runStatus: "RUNNING" });
      } catch (err) {
        set({
          workerError: {
            code: "UNKNOWN_ERROR",
            message: err instanceof Error ? err.message : String(err)
          }
        });
      } finally {
        set({ workerBusy: false });
      }
    },

    pauseSimulation: async () => {
      set({ workerBusy: true });
      try {
        await workerClient.pause();
      } catch (err) {
        set({
          workerError: {
            code: "UNKNOWN_ERROR",
            message: err instanceof Error ? err.message : String(err)
          }
        });
      } finally {
        set({ workerBusy: false });
      }
    },

    stepSimulation: async () => {
      const state = get();
      if (!state.validation.valid || !state.validation.experiment) {
        set({
          workerError: {
            code: "VALIDATION_ERROR",
            message: "Fix validation errors before stepping simulation.",
            issues: state.validation.issues
          }
        });
        return;
      }

      set({ workerBusy: true, workerError: null, lockNotice: null });
      try {
        if (!clientInitializedForCurrentDraft || state.runStatus === "IDLE") {
          await workerClient.initExperiment(state.validation.experiment);
          clientInitializedForCurrentDraft = true;
        }
        await workerClient.step();
      } catch (err) {
        set({
          workerError: {
            code: "UNKNOWN_ERROR",
            message: err instanceof Error ? err.message : String(err)
          }
        });
      } finally {
        set({ workerBusy: false });
      }
    },

    resetSimulation: async () => {
      set({ workerBusy: true, workerError: null, lockNotice: null, comparisonReport: null });
      try {
        const state = get();
        if (
          clientInitializedForCurrentDraft &&
          state.runStatus !== "ABORTED_SAFETY_TIMEOUT" &&
          state.runStatus !== "ABORTED_USER_CANCEL" &&
          state.runStatus !== "FAILED_INTERNAL"
        ) {
          await workerClient.reset();
        } else if (state.validation.valid && state.validation.experiment) {
          await workerClient.initExperiment(state.validation.experiment);
          clientInitializedForCurrentDraft = true;
        } else {
          set({
            runStatus: "IDLE",
            virtualTimeUs: asSimTimeUs(0),
            eventsProcessed: 0,
            pendingEventsCount: 0,
            recordedCommands: [],
            nodeTelemetryById: {},
            linkTelemetryById: {},
            metrics: null,
            replicationSummary: null,
            replicationTimeSeries: [],
            replicationNodeDetails: {},
            resilienceSummary: null,
            resilienceTimeSeries: [],
            resilienceNodeDetails: {},
            consensusSummary: null,
            consensusTimeSeries: [],
            consensusNodeDetails: {},
            consensusClusters: [],
            faultMarkers: [],
            canonicalStateHash: undefined,
            traceEvents: [],
            traceTotalSize: 0,
            traceTruncated: false,
            traceEvictedCount: 0,
            selectedTraceId: null,
            causalChain: { targetEvent: null, ancestors: [], descendants: [], loading: false },
            activeBranchId: "trunk",
            activeEffectiveConfig: null,
            checkpoints: [],
            branches: [],
            forkBoundaries: [],
            comparisonBranchBId: null
          });
        }
      } catch (err) {
        set({
          workerError: {
            code: "UNKNOWN_ERROR",
            message: err instanceof Error ? err.message : String(err)
          }
        });
      } finally {
        set({ workerBusy: false });
      }
    },

    setPlaybackSpeed: async (speed) => {
      set({ playbackSpeed: speed });
      if (clientInitializedForCurrentDraft && (get().runStatus === "RUNNING" || get().runStatus === "PAUSED")) {
        try {
          await workerClient.setSpeed(speed);
        } catch (err) {
          set({
            workerError: {
              code: "UNKNOWN_ERROR",
              message: err instanceof Error ? err.message : String(err)
            }
          });
        }
      }
    },

    injectLiveFault: async (fault) => {
      const state = get();
      if (state.runStatus !== "RUNNING" && state.runStatus !== "PAUSED") {
        set({
          workerError: {
            code: "INVALID_STATE",
            message: `Live fault injection requires RUNNING or PAUSED status (current: ${state.runStatus})`
          }
        });
        return;
      }

      set({ workerBusy: true, workerError: null });
      try {
        await workerClient.injectFault(fault);
      } catch (err) {
        set({
          workerError: {
            code: "UNKNOWN_ERROR",
            message: err instanceof Error ? err.message : String(err)
          }
        });
      } finally {
        set({ workerBusy: false });
      }
    },

    abortUserCancel: () => {
      clientInitializedForCurrentDraft = false;
      workerClient.abortAndRestart("ABORTED_USER_CANCEL: Simulation terminated by operator.");
      set({
        runStatus: "ABORTED_USER_CANCEL",
        workerError: {
          code: "WORKER_SAFETY_ABORT",
          message: "Simulation aborted non-deterministically by operator."
        }
      });
    },

    setAutoCheckpointPolicy: async (policy) => {
      set({ autoCheckpointPolicy: policy, workerError: null });
      if (!clientInitializedForCurrentDraft) return;
      try {
        await workerClient.setAutoCheckpointPolicy(policy);
      } catch (err) {
        set({
          workerError: {
            code: "UNKNOWN_ERROR",
            message: err instanceof Error ? err.message : String(err)
          }
        });
      }
    },

    captureCheckpoint: async (label) => {
      const state = get();
      if (
        state.runStatus === "ABORTED_SAFETY_TIMEOUT" ||
        state.runStatus === "ABORTED_USER_CANCEL" ||
        state.runStatus === "FAILED_INTERNAL"
      ) {
        set({
          workerError: {
            code: "INVALID_STATE",
            message: `Cannot capture resumable checkpoint from aborted run status (${state.runStatus}).`
          }
        });
        return null;
      }
      if (!state.validation.valid || !state.validation.experiment) {
        set({
          workerError: {
            code: "VALIDATION_ERROR",
            message: "Fix validation errors before capturing a checkpoint."
          }
        });
        return null;
      }

      set({ workerBusy: true, workerError: null });
      try {
        if (!clientInitializedForCurrentDraft) {
          await workerClient.initExperiment(state.validation.experiment);
          clientInitializedForCurrentDraft = true;
        }
        return await workerClient.captureCheckpoint({ label, pinned: true });
      } catch (err) {
        set({
          workerError: {
            code: "UNKNOWN_ERROR",
            message: err instanceof Error ? err.message : String(err)
          }
        });
        return null;
      } finally {
        set({ workerBusy: false });
      }
    },

    setCheckpointPinned: async (checkpointId, pinned) => {
      if (!clientInitializedForCurrentDraft) return;
      try {
        await workerClient.setCheckpointPinned(checkpointId, pinned);
      } catch (err) {
        set({
          workerError: {
            code: "UNKNOWN_ERROR",
            message: err instanceof Error ? err.message : String(err)
          }
        });
      }
    },

    deleteCheckpoint: async (checkpointId, cascade = false) => {
      if (!clientInitializedForCurrentDraft) return false;
      set({ workerBusy: true, workerError: null });
      try {
        await workerClient.deleteCheckpoint(checkpointId, cascade);
        return true;
      } catch (err) {
        set({
          workerError: {
            code: err instanceof Error && err.message.startsWith("CHECKPOINT_HAS_CHILDREN") ? "CHECKPOINT_HAS_CHILDREN" : "UNKNOWN_ERROR",
            message: err instanceof Error ? err.message : String(err)
          }
        });
        return false;
      } finally {
        set({ workerBusy: false });
      }
    },

    restoreCheckpoint: async (checkpointId) => {
      if (!clientInitializedForCurrentDraft) return false;
      set({ workerBusy: true, workerError: null });
      try {
        await workerClient.restoreCheckpoint(checkpointId);
        return true;
      } catch (err) {
        set({
          workerError: {
            code: "UNKNOWN_ERROR",
            message: err instanceof Error ? err.message : String(err)
          }
        });
        return false;
      } finally {
        set({ workerBusy: false });
      }
    },

    openForkModal: (checkpointId) => set({ forkModalCheckpointId: checkpointId, workerError: null }),
    closeForkModal: () => set({ forkModalCheckpointId: null }),

    forkAndMutateBranch: async ({ parentCheckpointId, name, mutations, runImmediately = false }) => {
      const state = get();
      if (
        state.runStatus === "ABORTED_SAFETY_TIMEOUT" ||
        state.runStatus === "ABORTED_USER_CANCEL" ||
        state.runStatus === "FAILED_INTERNAL"
      ) {
        set({
          workerError: {
            code: "INVALID_STATE",
            message: `Cannot fork from aborted run status (${state.runStatus}).`
          }
        });
        return null;
      }
      if (!clientInitializedForCurrentDraft) {
        set({
          workerError: {
            code: "INVALID_STATE",
            message: "Initialize and capture a checkpoint before forking a branch."
          }
        });
        return null;
      }

      set({ workerBusy: true, workerError: null, lockNotice: null });
      try {
        const res = await workerClient.forkAndMutateBranch({
          parentCheckpointId,
          name,
          mutations
        });
        set({
          forkModalCheckpointId: null,
          leftSidebarTab: "tree",
          comparisonBranchAId: res.branch.parentBranchId ?? "trunk",
          comparisonBranchBId: res.branch.branchId
        });
        if (runImmediately) {
          await workerClient.run(get().playbackSpeed);
          set({ runStatus: "RUNNING" });
        }
        return res.branch;
      } catch (err) {
        set({
          workerError: {
            code: err instanceof Error && err.message.startsWith("PAST_MUTATION_REJECTED")
              ? "PAST_MUTATION_REJECTED"
              : err instanceof Error && err.message.startsWith("INVALID_BRANCH_MUTATION")
                ? "INVALID_BRANCH_MUTATION"
                : "UNKNOWN_ERROR",
            message: err instanceof Error ? err.message : String(err)
          }
        });
        return null;
      } finally {
        set({ workerBusy: false });
      }
    },

    switchBranch: async (branchId) => {
      if (!clientInitializedForCurrentDraft) return false;
      set({ workerBusy: true, workerError: null });
      try {
        await workerClient.switchBranch(branchId);
        return true;
      } catch (err) {
        set({
          workerError: {
            code: "UNKNOWN_ERROR",
            message: err instanceof Error ? err.message : String(err)
          }
        });
        return false;
      } finally {
        set({ workerBusy: false });
      }
    },

    deleteBranch: async (branchId, cascade = false) => {
      if (!clientInitializedForCurrentDraft) return false;
      set({ workerBusy: true, workerError: null });
      try {
        await workerClient.deleteBranch(branchId, cascade);
        if (get().comparisonBranchBId === branchId) {
          set({ comparisonBranchBId: null, comparisonReport: null });
        }
        return true;
      } catch (err) {
        set({
          workerError: {
            code: "UNKNOWN_ERROR",
            message: err instanceof Error ? err.message : String(err)
          }
        });
        return false;
      } finally {
        set({ workerBusy: false });
      }
    },

    setComparisonBranchIds: (branchIdA, branchIdB) =>
      set({ comparisonBranchAId: branchIdA, comparisonBranchBId: branchIdB }),

    setComparisonWindowMode: (mode) => set({ comparisonWindowMode: mode }),

    runBranchComparison: async (branchIdAArg, branchIdBArg, windowModeArg) => {
      const state = get();
      if (!clientInitializedForCurrentDraft) {
        set({
          workerError: {
            code: "INVALID_STATE",
            message: "Start or load a simulation before comparing branches."
          }
        });
        return null;
      }
      const branchIdA = branchIdAArg ?? state.comparisonBranchAId;
      const branchIdB = branchIdBArg ?? state.comparisonBranchBId ?? state.activeBranchId;
      const windowMode = windowModeArg ?? state.comparisonWindowMode;

      set({
        comparisonLoading: true,
        comparisonProgress: 0,
        comparisonBranchAId: branchIdA,
        comparisonBranchBId: branchIdB,
        comparisonWindowMode: windowMode,
        workerError: null
      });

      try {
        const report = await workerClient.compareBranches({
          branchIdA,
          branchIdB,
          windowMode,
          onProgress: (fraction) => set({ comparisonProgress: fraction })
        });
        set({
          comparisonReport: report,
          comparisonProgress: 1,
          bottomTab: "compare"
        });
        return report;
      } catch (err) {
        set({
          workerError: {
            code: "UNKNOWN_ERROR",
            message: err instanceof Error ? err.message : String(err)
          }
        });
        return null;
      } finally {
        set({ comparisonLoading: false });
      }
    },

    exportWorkspaceBundle: async () => {
      const state = get();
      if (!state.validation.valid || !state.validation.experiment) {
        set({ storageStatusMessage: "Cannot export workspace: experiment has validation errors." });
        return null;
      }
      try {
        if (!clientInitializedForCurrentDraft) {
          await workerClient.initExperiment(state.validation.experiment);
          clientInitializedForCurrentDraft = true;
        }
        return await workerClient.exportWorkspaceBundle(new Date().toISOString());
      } catch (err) {
        set({
          workerError: {
            code: "UNKNOWN_ERROR",
            message: err instanceof Error ? err.message : String(err)
          }
        });
        return null;
      }
    },

    importWorkspaceBundle: async (bundle) => {
      const checked = validateExperiment(bundle.baseExperiment);
      if (!checked.valid || !checked.experiment) {
        set({
          workerError: {
            code: "VALIDATION_ERROR",
            message: "Workspace bundle baseExperiment failed validation.",
            issues: checked.issues
          }
        });
        return false;
      }

      set({ workerBusy: true, workerError: null, lockNotice: null, comparisonReport: null });
      try {
        const activeTarget = bundle.branches.find((b) => b.branchId !== "trunk")?.branchId ?? "trunk";
        await workerClient.loadWorkspaceBundle(bundle, activeTarget);
        clientInitializedForCurrentDraft = true;
        set({
          draftExperiment: checked.experiment,
          validation: checked,
          experimentDirty: false,
          activeLabId: null,
          leftSidebarTab: bundle.checkpoints.length > 0 || bundle.branches.length > 1 ? "tree" : get().leftSidebarTab
        });
        return true;
      } catch (err) {
        set({
          workerError: {
            code: "UNKNOWN_ERROR",
            message: err instanceof Error ? err.message : String(err)
          }
        });
        return false;
      } finally {
        set({ workerBusy: false });
      }
    },

    exportBranchAsExperiment: async (branchId) => {
      if (!clientInitializedForCurrentDraft) {
        return get().draftExperiment;
      }
      try {
        return await workerClient.exportBranchExperiment(branchId);
      } catch (err) {
        set({
          workerError: {
            code: "UNKNOWN_ERROR",
            message: err instanceof Error ? err.message : String(err)
          }
        });
        return null;
      }
    },

    selectNode: (nodeId) => set({ selectedNodeId: nodeId, selectedLinkId: null }),
    selectLink: (linkId) => set({ selectedLinkId: linkId, selectedNodeId: null }),
    setInspectorTab: (tab) => set({ inspectorTab: tab }),
    setBottomTab: (tab) => set({ bottomTab: tab }),
    setLeftSidebarTab: (tab) => set({ leftSidebarTab: tab }),
    setTraceFilter: (patch) => set((s) => ({ traceFilter: { ...s.traceFilter, ...patch } })),
    clearTraceFilter: () => set({ traceFilter: {} }),

    selectTraceEvent: async (traceId, switchToCausal = false) => {
      if (!traceId) {
        set({
          selectedTraceId: null,
          causalChain: { targetEvent: null, ancestors: [], descendants: [], loading: false }
        });
        return;
      }

      const fallbackEvent = get().traceEvents.find((e) => e.traceId === traceId) ?? null;
      set({
        selectedTraceId: traceId,
        ...(switchToCausal ? { bottomTab: "causal" as const } : {}),
        causalChain: {
          targetEvent: fallbackEvent,
          ancestors: [],
          descendants: [],
          loading: clientInitializedForCurrentDraft
        }
      });

      if (!clientInitializedForCurrentDraft) {
        return;
      }

      try {
        const res = await workerClient.getCausalChain(traceId);
        if (get().selectedTraceId === traceId) {
          set({
            causalChain: {
              targetEvent: res.targetEvent ?? fallbackEvent,
              ancestors: res.ancestors,
              descendants: res.descendants,
              loading: false
            }
          });
        }
      } catch {
        if (get().selectedTraceId === traceId) {
          set({
            causalChain: {
              targetEvent: fallbackEvent,
              ancestors: [],
              descendants: [],
              loading: false
            }
          });
        }
      }
    },

    openModelDocs: (kind = null) => set({ modelDocsOpen: true, modelDocsInitialKind: kind }),
    closeModelDocs: () => set({ modelDocsOpen: false }),
    openImportExport: () => set({ importExportOpen: true }),
    closeImportExport: () => set({ importExportOpen: false }),
    dismissLockNotice: () => set({ lockNotice: null }),
    dismissWorkerError: () => set({ workerError: null }),

    refreshSavedExperiments: async () => {
      try {
        await repository.purgeOrphanedWorkspaceRecords().catch(() => 0);
        const [savedExperiments, storageQuota] = await Promise.all([
          repository.listExperiments(),
          repository.getStorageEstimate()
        ]);
        set({ savedExperiments, storageQuota });
      } catch (err) {
        set({
          storageStatusMessage: err instanceof Error ? err.message : "Failed to inspect local storage."
        });
      }
    },

    saveCurrentExperiment: async () => {
      const state = get();
      if (!state.validation.valid || !state.validation.experiment) {
        set({ storageStatusMessage: "Cannot save: experiment has validation errors." });
        return false;
      }
      try {
        let saved: SavedExperimentRecord;
        if (clientInitializedForCurrentDraft && (state.checkpoints.length > 0 || state.branches.length > 1)) {
          const bundle = await workerClient.exportWorkspaceBundle(new Date().toISOString());
          saved = await repository.saveWorkspace(bundle, bundle.exportedAtIso);
        } else {
          saved = await repository.saveExperiment(state.validation.experiment);
        }
        await get().refreshSavedExperiments();
        set({
          experimentDirty: false,
          storageStatusMessage: saved.hasWorkspaceTree
            ? `Saved "${saved.name}" workspace locally (${String(saved.branchCount ?? 1)} branches, ${String(saved.checkpointCount ?? 0)} checkpoints).`
            : `Saved "${saved.name}" locally (${String(saved.byteSize)} B).`
        });
        return true;
      } catch (err) {
        set({
          storageStatusMessage: err instanceof Error ? err.message : "Failed to save experiment locally."
        });
        return false;
      }
    },

    loadSavedExperiment: async (id) => {
      try {
        const loaded = await repository.loadWorkspace(id);
        if (!loaded) {
          set({ storageStatusMessage: `Saved experiment "${id}" not found.`, incompatibleWorkspaceId: null });
          return;
        }
        if (loaded.bundle) {
          const ok = await get().importWorkspaceBundle(loaded.bundle);
          if (ok) {
            set({
              incompatibleWorkspaceId: null,
              storageStatusMessage: `Loaded "${loaded.record.name}" workspace (${String(loaded.bundle.branches.length)} branches, ${String(loaded.bundle.checkpoints.length)} checkpoints).`
            });
          }
          return;
        }
        await get().loadExperimentDefinition(loaded.record.definition, { activeLabId: null });
        set({ storageStatusMessage: `Loaded "${loaded.record.name}".`, incompatibleWorkspaceId: null });
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Failed to load experiment.";
        const isIncompatible =
          err instanceof StudioStorageError && err.code === "INVALID_EXPERIMENT";
        set({
          storageStatusMessage: msg,
          incompatibleWorkspaceId: isIncompatible ? id : null
        });
      }
    },

    loadSavedDefinitionOnly: async (id) => {
      try {
        const def = await repository.loadExperimentDefinitionOnly(id);
        if (!def) {
          set({ storageStatusMessage: `Saved experiment "${id}" not found.` });
          return;
        }
        await get().loadExperimentDefinition(def, { activeLabId: null });
        set({
          incompatibleWorkspaceId: null,
          storageStatusMessage: `Opened declarative definition "${def.metadata.name}". Existing stored workspace rows remain preserved untouched.`
        });
      } catch (err) {
        set({
          storageStatusMessage: err instanceof Error ? err.message : "Failed to load declarative definition."
        });
      }
    },

    exportRawSavedWorkspaceJson: async (id) => {
      try {
        const rawJson = await repository.exportRawWorkspaceJson(id);
        if (!rawJson) {
          set({ storageStatusMessage: `Saved experiment "${id}" not found.` });
          return null;
        }
        set({
          storageStatusMessage: `Prepared raw backup JSON for "${id}" without altering stored IndexedDB rows.`
        });
        return rawJson;
      } catch (err) {
        set({
          storageStatusMessage: err instanceof Error ? err.message : "Failed to export raw workspace JSON."
        });
        return null;
      }
    },

    duplicateSavedExperiment: async (id) => {
      try {
        const record = await repository.loadExperiment(id);
        if (!record) return;
        const copy = cloneExperimentDefinition(record.definition);
        const timestampSuffix = String(Date.now()).slice(-6);
        const dup: ExperimentDefinitionV1 = {
          ...copy,
          metadata: {
            ...copy.metadata,
            id: `${copy.metadata.id}-copy-${timestampSuffix}`,
            name: `${copy.metadata.name} (Copy)`
          }
        };
        await repository.saveExperiment(dup);
        await get().refreshSavedExperiments();
        set({ storageStatusMessage: `Duplicated as "${dup.metadata.name}".` });
      } catch (err) {
        set({
          storageStatusMessage: err instanceof Error ? err.message : "Failed to duplicate experiment."
        });
      }
    },

    deleteSavedExperiment: async (id) => {
      try {
        await repository.deleteExperiment(id);
        await get().refreshSavedExperiments();
        set({ storageStatusMessage: "Deleted saved experiment." });
      } catch (err) {
        set({
          storageStatusMessage: err instanceof Error ? err.message : "Failed to delete experiment."
        });
      }
    },

    applyTelemetrySnapshot: (snapshot) => {
      set((state) => {
        const prevEvents = snapshot.traceReset ? [] : state.traceEvents;
        let nextTraceEvents =
          snapshot.traceDelta.length > 0 ? [...prevEvents, ...snapshot.traceDelta] : prevEvents;

        if (nextTraceEvents.length > snapshot.traceMaxEvents) {
          nextTraceEvents = nextTraceEvents.slice(nextTraceEvents.length - snapshot.traceMaxEvents);
        }

        const isIdleReset = snapshot.runStatus === "IDLE";
        const branchIds = new Set(snapshot.branches.map((b) => b.branchId));
        const nextCompB =
          state.comparisonBranchBId && branchIds.has(state.comparisonBranchBId)
            ? state.comparisonBranchBId
            : snapshot.branches.find((b) => b.branchId !== "trunk")?.branchId ?? null;

        return {
          runStatus: snapshot.runStatus,
          virtualTimeUs: snapshot.virtualTimeUs,
          eventsProcessed: snapshot.eventsProcessed,
          pendingEventsCount: snapshot.pendingEventsCount,
          recordedCommands: snapshot.recordedCommands,
          nodeTelemetryById: mapNodesTelemetry(snapshot.nodeTelemetry),
          linkTelemetryById: mapLinksTelemetry(snapshot.linkTelemetry),
          metrics: snapshot.metrics,
          replicationSummary: snapshot.replicationSummary ?? null,
          replicationTimeSeries: snapshot.replicationTimeSeries ?? [],
          replicationNodeDetails: snapshot.replicationNodeDetails ?? {},
          resilienceSummary: snapshot.resilienceSummary ?? null,
          resilienceTimeSeries: snapshot.resilienceTimeSeries ?? [],
          resilienceNodeDetails: snapshot.resilienceNodeDetails ?? {},
          consensusSummary: snapshot.consensusSummary ?? null,
          consensusTimeSeries: snapshot.consensusTimeSeries ?? [],
          consensusNodeDetails: snapshot.consensusNodeDetails ?? {},
          consensusClusters: snapshot.consensusClusters ?? [],
          faultMarkers: snapshot.faultMarkers,
          canonicalStateHash: snapshot.canonicalStateHash,
          workerError: snapshot.error ?? null,
          networkLockdownActive: snapshot.networkLockdownActive,
          activeBranchId: snapshot.activeBranchId,
          activeEffectiveConfig: snapshot.activeEffectiveConfig,
          checkpoints: snapshot.checkpoints,
          branches: snapshot.branches,
          forkBoundaries: snapshot.forkBoundaries,
          comparisonBranchBId: nextCompB,
          traceEvents: nextTraceEvents,
          traceTotalSize: snapshot.traceTotalSize,
          traceMaxEvents: snapshot.traceMaxEvents,
          traceTruncated: snapshot.traceTruncated,
          traceEvictedCount: snapshot.traceEvictedCount,
          ...(isIdleReset
            ? {
                selectedTraceId: null,
                causalChain: { targetEvent: null, ancestors: [], descendants: [], loading: false }
              }
            : {})
        };
      });
    },

    dispose: () => {
      workerClient.dispose();
    }
  }));

  storeHolder.api = storeApi;
  return storeApi;
}

export function selectEffectiveExperiment(state: StudioStoreState): ExperimentDefinitionV1 {
  return state.activeBranchId !== "trunk" && state.activeEffectiveConfig
    ? state.activeEffectiveConfig
    : state.draftExperiment;
}

export const studioStore = createStudioStore();

export function useStudioStore<T>(selector: (state: StudioStoreState) => T): T {
  return useStore(studioStore, selector);
}
