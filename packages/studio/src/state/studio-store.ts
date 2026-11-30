import type { ComponentModelDoc, LinkTelemetrySnapshot, NodeTelemetrySnapshot } from "@paradox/components";
import { asSimTimeUs, type RecordedCommand, type RunStatus, type SimTimeUs } from "@paradox/core";
import type { LiveFaultInput } from "@paradox/faults";
import { LAB_HEALTHY_THREE_TIER, getReferenceLabById } from "@paradox/labs";
import type { MetricsSnapshot } from "@paradox/metrics";
import {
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
  defaultExperimentRepository,
  type IndexedDbExperimentRepository,
  type SavedExperimentRecord,
  type StorageQuotaInfo
} from "../storage/indexeddb.js";
import type {
  FaultTimelineMarker,
  PlaybackSpeed,
  SimulationTelemetrySnapshot,
  WorkerErrorInfo
} from "../types/worker-protocol.js";
import { SimulationWorkerClient, type SimulationWorkerClientOptions } from "../worker/worker-client.js";
import { cloneExperimentDefinition, createDefaultLink, createDefaultNode } from "./topology-templates.js";

export type BottomWorkbenchTab = "events" | "causal" | "metrics";
export type RightInspectorTab = "config" | "state" | "faults";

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

  readonly savedExperiments: readonly SavedExperimentRecord[];
  readonly storageQuota: StorageQuotaInfo | null;
  readonly storageStatusMessage: string | null;
  readonly lockNotice: string | null;
  readonly workerBusy: boolean;

  readonly modelDocsOpen: boolean;
  readonly modelDocsInitialKind: ComponentModelDoc["kind"] | null;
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

  readonly selectNode: (nodeId: string | null) => void;
  readonly selectLink: (linkId: string | null) => void;
  readonly setInspectorTab: (tab: RightInspectorTab) => void;
  readonly setBottomTab: (tab: BottomWorkbenchTab) => void;
  readonly setTraceFilter: (patch: Partial<TraceFilter>) => void;
  readonly clearTraceFilter: () => void;
  readonly selectTraceEvent: (traceId: string | null, switchToCausal?: boolean) => Promise<void>;
  readonly openModelDocs: (kind?: ComponentModelDoc["kind"] | null) => void;
  readonly closeModelDocs: () => void;
  readonly openImportExport: () => void;
  readonly closeImportExport: () => void;
  readonly dismissLockNotice: () => void;
  readonly dismissWorkerError: () => void;

  readonly refreshSavedExperiments: () => Promise<void>;
  readonly saveCurrentExperiment: () => Promise<boolean>;
  readonly loadSavedExperiment: (id: string) => Promise<void>;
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
    if (state.runStatus !== "IDLE") {
      const reason = lockReason(state.runStatus);
      api.setState({ lockNotice: reason });
      return { ok: false, reason };
    }
    const nextDraft = mutator(cloneExperimentDefinition(state.draftExperiment));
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

    savedExperiments: [],
    storageQuota: null,
    storageStatusMessage: null,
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
        return {
          ...draft,
          nodes: [...draft.nodes, node]
        };
      });
      if (res.ok && createdId) {
        set({ selectedNodeId: createdId, selectedLinkId: null });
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
        nodes: draft.nodes.filter((n) => n.id !== nodeId),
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
        lockNotice: null
      });

      if (checked.valid && checked.experiment) {
        set({ workerBusy: true });
        try {
          await workerClient.initExperiment(checked.experiment);
          clientInitializedForCurrentDraft = true;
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
      set({ workerBusy: true, workerError: null, lockNotice: null });
      try {
        const state = get();
        if (clientInitializedForCurrentDraft && state.runStatus !== "ABORTED_SAFETY_TIMEOUT" && state.runStatus !== "ABORTED_USER_CANCEL") {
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
            faultMarkers: [],
            canonicalStateHash: undefined,
            traceEvents: [],
            traceTotalSize: 0,
            traceTruncated: false,
            traceEvictedCount: 0,
            selectedTraceId: null,
            causalChain: { targetEvent: null, ancestors: [], descendants: [], loading: false }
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

    selectNode: (nodeId) => set({ selectedNodeId: nodeId, selectedLinkId: null }),
    selectLink: (linkId) => set({ selectedLinkId: linkId, selectedNodeId: null }),
    setInspectorTab: (tab) => set({ inspectorTab: tab }),
    setBottomTab: (tab) => set({ bottomTab: tab }),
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
        const saved = await repository.saveExperiment(state.validation.experiment);
        await get().refreshSavedExperiments();
        set({
          experimentDirty: false,
          storageStatusMessage: `Saved "${saved.name}" locally (${String(saved.byteSize)} B).`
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
        const record = await repository.loadExperiment(id);
        if (!record) {
          set({ storageStatusMessage: `Saved experiment "${id}" not found.` });
          return;
        }
        await get().loadExperimentDefinition(record.definition, { activeLabId: null });
        set({ storageStatusMessage: `Loaded "${record.name}".` });
      } catch (err) {
        set({
          storageStatusMessage: err instanceof Error ? err.message : "Failed to load experiment."
        });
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

        return {
          runStatus: snapshot.runStatus,
          virtualTimeUs: snapshot.virtualTimeUs,
          eventsProcessed: snapshot.eventsProcessed,
          pendingEventsCount: snapshot.pendingEventsCount,
          recordedCommands: snapshot.recordedCommands,
          nodeTelemetryById: mapNodesTelemetry(snapshot.nodeTelemetry),
          linkTelemetryById: mapLinksTelemetry(snapshot.linkTelemetry),
          metrics: snapshot.metrics,
          faultMarkers: snapshot.faultMarkers,
          canonicalStateHash: snapshot.canonicalStateHash,
          workerError: snapshot.error ?? null,
          networkLockdownActive: snapshot.networkLockdownActive,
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

export const studioStore = createStudioStore();

export function useStudioStore<T>(selector: (state: StudioStoreState) => T): T {
  return useStore(studioStore, selector);
}
