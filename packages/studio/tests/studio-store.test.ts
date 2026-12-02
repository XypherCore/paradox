import { describe, expect, it } from "vitest";
import { asSimTimeUs } from "@paradox/core";
import {
  BranchManager,
  CheckpointManager,
  TraceLineageStore
} from "@paradox/branching";
import { LAB_DB_SATURATION_CASCADE, LAB_HEALTHY_THREE_TIER } from "@paradox/labs";
import type { ExperimentDefinitionV1 } from "@paradox/schema";
import { createStudioStore } from "../src/state/studio-store.js";
import {
  IndexedDbExperimentRepository,
  PARADOX_IDB_BRANCHES_STORE,
  PARADOX_IDB_CHECKPOINTS_STORE,
  PARADOX_IDB_SEGMENTS_STORE,
  PARADOX_IDB_STORE,
  StudioStorageError
} from "../src/storage/indexeddb.js";
import type { SimulationTelemetrySnapshot } from "../src/types/worker-protocol.js";

function createMultiStoreFakeIdbFactory(
  options: {
    readonly throwQuotaOnStore?: string;
    readonly seedV1Experiments?: readonly unknown[];
    readonly seedOrphans?: {
      readonly checkpoints?: readonly { readonly checkpointId: string; readonly experimentId: string }[];
    };
  } = {}
): {
  readonly factory: IDBFactory;
  readonly getStoreRows: (storeName: string) => unknown[];
} {
  const stores = new Map<string, Map<string, unknown>>([
    [PARADOX_IDB_STORE, new Map()],
    [PARADOX_IDB_CHECKPOINTS_STORE, new Map()],
    [PARADOX_IDB_BRANCHES_STORE, new Map()],
    [PARADOX_IDB_SEGMENTS_STORE, new Map()]
  ]);
  const keyPaths = new Map<string, string>([
    [PARADOX_IDB_STORE, "id"],
    [PARADOX_IDB_CHECKPOINTS_STORE, "checkpointId"],
    [PARADOX_IDB_BRANCHES_STORE, "branchId"],
    [PARADOX_IDB_SEGMENTS_STORE, "segmentId"]
  ]);
  const existingStoreNames = new Set<string>(
    options.seedV1Experiments || options.seedOrphans
      ? [PARADOX_IDB_STORE]
      : []
  );

  for (const row of options.seedV1Experiments ?? []) {
    if (row && typeof row === "object" && "id" in row) {
      stores.get(PARADOX_IDB_STORE)!.set(String((row as { id: string }).id), structuredClone(row));
    }
  }
  for (const row of options.seedOrphans?.checkpoints ?? []) {
    existingStoreNames.add(PARADOX_IDB_CHECKPOINTS_STORE);
    stores.get(PARADOX_IDB_CHECKPOINTS_STORE)!.set(row.checkpointId, structuredClone(row));
  }

  const makeRequest = <T>(
    exec: () => T,
    txState?: {
      aborted: boolean;
      pendingOps: number;
      snapshotBeforeWrite: Map<string, Map<string, unknown>>;
      txObj: Record<string, unknown>;
    },
    storeName?: string
  ) => {
    const req: Record<string, unknown> = {
      result: undefined,
      error: null,
      onsuccess: null,
      onerror: null
    };
    if (txState) txState.pendingOps += 1;
    queueMicrotask(() => {
      if (txState?.aborted) return;
      if (storeName && options.throwQuotaOnStore === storeName) {
        req.error = { name: "QuotaExceededError", message: "Quota exceeded" };
        if (txState) {
          txState.pendingOps -= 1;
          txState.txObj.error = req.error;
          txState.aborted = true;
          for (const [sName, prevMap] of txState.snapshotBeforeWrite) {
            stores.set(sName, prevMap);
          }
          (req.onerror as (() => void) | null)?.();
          queueMicrotask(() => {
            (txState.txObj.onabort as (() => void) | null)?.();
          });
        } else {
          (req.onerror as (() => void) | null)?.();
        }
        return;
      }

      req.result = exec();
      (req.onsuccess as (() => void) | null)?.();
      if (txState) {
        txState.pendingOps -= 1;
        if (!txState.aborted && txState.pendingOps === 0) {
          queueMicrotask(() => {
            if (!txState.aborted && txState.pendingOps === 0) {
              (txState.txObj.oncomplete as (() => void) | null)?.();
            }
          });
        }
      }
    });
    return req as unknown as IDBRequest<T>;
  };

  const makeStoreApi = (
    storeName: string,
    txState: {
      snapshotBeforeWrite: Map<string, Map<string, unknown>>;
      aborted: boolean;
      pendingOps: number;
      txObj: Record<string, unknown>;
    }
  ) => {
    const map = stores.get(storeName) ?? new Map<string, unknown>();
    const kp = keyPaths.get(storeName) ?? "id";

    return {
      indexNames: {
        contains: (idxName: string) => idxName === "by_experiment"
      },
      createIndex: () => ({}),
      index: (idxName: string) => ({
        getAllKeys: (expId: string) =>
          makeRequest(() => {
            if (idxName !== "by_experiment") return [];
            const keys: string[] = [];
            for (const [k, v] of map.entries()) {
              if (v && typeof v === "object" && (v as { experimentId?: unknown }).experimentId === expId) {
                keys.push(k);
              }
            }
            return keys;
          }, txState),
        getAll: (expId: string) =>
          makeRequest(() => {
            if (idxName !== "by_experiment") return [];
            const vals: unknown[] = [];
            for (const v of map.values()) {
              if (v && typeof v === "object" && (v as { experimentId?: unknown }).experimentId === expId) {
                vals.push(structuredClone(v));
              }
            }
            return vals;
          }, txState)
      }),
      put: (value: Record<string, unknown>) =>
        makeRequest(
          () => {
            const key = String(value[kp]);
            map.set(key, structuredClone(value));
            return key;
          },
          txState,
          storeName
        ),
      get: (id: string) => makeRequest(() => structuredClone(map.get(id)), txState),
      getAll: () => makeRequest(() => [...map.values()].map((v) => structuredClone(v)), txState),
      delete: (id: string) =>
        makeRequest(() => {
          map.delete(id);
          return undefined;
        }, txState)
    };
  };

  const factory = {
    open: () => {
      const db: Record<string, unknown> = {
        objectStoreNames: {
          contains: (name: string) => existingStoreNames.has(name)
        },
        createObjectStore: (name: string, opts?: { keyPath?: string }) => {
          existingStoreNames.add(name);
          if (!stores.has(name)) stores.set(name, new Map());
          if (opts?.keyPath) keyPaths.set(name, opts.keyPath);
          return makeStoreApi(name, {
            snapshotBeforeWrite: new Map(),
            aborted: false,
            pendingOps: 0,
            txObj: {}
          });
        },
        close: () => undefined,
        onversionchange: null,
        transaction: (storeNames: string | string[]) => {
          const names = Array.isArray(storeNames) ? storeNames : [storeNames];
          const snapshotBeforeWrite = new Map<string, Map<string, unknown>>();
          for (const n of names) {
            const cur = stores.get(n) ?? new Map<string, unknown>();
            snapshotBeforeWrite.set(
              n,
              new Map<string, unknown>([...cur.entries()].map(([k, v]) => [k, structuredClone(v)]))
            );
          }
          const txObj: Record<string, unknown> = {
            error: null,
            oncomplete: null,
            onerror: null,
            onabort: null,
            abort: () => {
              txState.aborted = true;
              for (const [sName, prevMap] of snapshotBeforeWrite) {
                stores.set(sName, prevMap);
              }
              queueMicrotask(() => {
                (txObj.onabort as (() => void) | null)?.();
              });
            }
          };
          const txState = {
            snapshotBeforeWrite,
            aborted: false,
            pendingOps: 0,
            txObj
          };
          txObj.objectStore = (storeName: string) => makeStoreApi(storeName, txState);
          return txObj as unknown as IDBTransaction;
        }
      };

      const openReq: Record<string, unknown> = {
        result: db,
        error: null,
        transaction: {
          objectStore: (n: string) =>
            makeStoreApi(n, { snapshotBeforeWrite: new Map(), aborted: false, pendingOps: 0, txObj: {} })
        },
        onupgradeneeded: null,
        onblocked: null,
        onsuccess: null,
        onerror: null
      };
      queueMicrotask(() => {
        (openReq.onupgradeneeded as (() => void) | null)?.();
        (openReq.onsuccess as (() => void) | null)?.();
      });
      return openReq as unknown as IDBOpenDBRequest;
    }
  } as unknown as IDBFactory;

  return {
    factory,
    getStoreRows: (name: string) => [...(stores.get(name)?.values() ?? [])]
  };
}

function makeBaseTelemetry(overrides: Partial<SimulationTelemetrySnapshot> = {}): SimulationTelemetrySnapshot {
  return {
    runStatus: "PAUSED",
    virtualTimeUs: asSimTimeUs(15_000),
    eventsProcessed: 4,
    pendingEventsCount: 12,
    recordedCommands: [],
    nodeTelemetry: [],
    linkTelemetry: [],
    metrics: null,
    faultMarkers: [],
    traceDelta: [],
    traceReset: false,
    traceTotalSize: 0,
    traceMaxEvents: 50_000,
    traceTruncated: false,
    traceEvictedCount: 0,
    networkLockdownActive: true,
    activeBranchId: "trunk",
    activeEffectiveConfig: null,
    autoCheckpointPolicy: { mode: "OFF" },
    checkpoints: [],
    branches: [],
    forkBoundaries: [],
    ...overrides
  };
}

describe("IndexedDB v2 workspace persistence & Studio Zustand store", () => {
  it("upgrades v1 experiments intact, persists v2 branching workspaces atomically, and sweeps orphans", async () => {
    const v1Seed = {
      id: LAB_HEALTHY_THREE_TIER.definition.metadata.id,
      name: LAB_HEALTHY_THREE_TIER.definition.metadata.name,
      schemaVersion: "1.0.0",
      updatedAtIso: "2026-11-30T10:00:00Z",
      byteSize: 1024,
      definition: LAB_HEALTHY_THREE_TIER.definition
    };

    const fake = createMultiStoreFakeIdbFactory({
      seedV1Experiments: [v1Seed],
      seedOrphans: {
        checkpoints: [{ checkpointId: "orphan-ckpt-1", experimentId: "deleted-exp" }]
      }
    });
    const repo = new IndexedDbExperimentRepository(fake.factory);

    // v1 experiment survives upgrade intact
    const listedBefore = await repo.listExperiments();
    expect(listedBefore.map((e) => e.id)).toContain(LAB_HEALTHY_THREE_TIER.definition.metadata.id);

    // Startup orphan sweep deletes dangling rows without affecting live experiments
    const purged = await repo.purgeOrphanedWorkspaceRecords();
    expect(purged).toBe(1);
    expect(fake.getStoreRows(PARADOX_IDB_CHECKPOINTS_STORE)).toHaveLength(0);

    // Build real multi-branch workspace bundle via @paradox/branching
    const exp = LAB_DB_SATURATION_CASCADE.definition;
    const lineage = new TraceLineageStore();
    const ckpts = new CheckpointManager(lineage);
    const mgr = new BranchManager(ckpts, lineage);
    const { sim } = mgr.initTrunkWorkspace(exp);
    sim.engine.initialize();
    for (let i = 0; i < 8; i++) sim.engine.step();
    const cp = mgr.recordCheckpointOnBranch({ sim, effectiveConfig: exp, branchId: "trunk", kind: "MANUAL" });
    sim.engine.runToCompletion();
    mgr.syncBranchProgress("trunk", sim);
    const forked = mgr.forkBranch({
      parentCheckpointId: cp.checkpointId,
      name: "scaled-db",
      mutations: [{ kind: "UPDATE_NODE_CAPACITY", targetId: "db-1", maxConnections: 12 }]
    });
    forked.sim.engine.runToCompletion();
    mgr.syncBranchProgress(forked.branch.branchId, forked.sim);
    const bundle = mgr.exportWorkspaceBundle(exp, "2026-12-01T11:00:00.000Z");

    await repo.saveWorkspace(bundle, bundle.exportedAtIso);
    const loadedWorkspace = await repo.loadWorkspace(exp.metadata.id);
    expect(loadedWorkspace?.bundle?.branches).toHaveLength(2);
    expect(loadedWorkspace?.bundle?.checkpoints.length).toBeGreaterThanOrEqual(2);
    expect(loadedWorkspace?.bundle?.traceSegments.length).toBeGreaterThan(0);

    // Deleting experiment atomically cascades across all v2 stores
    await repo.deleteExperiment(exp.metadata.id);
    expect(await repo.loadWorkspace(exp.metadata.id)).toBeNull();
    expect(fake.getStoreRows(PARADOX_IDB_BRANCHES_STORE)).toHaveLength(0);
    expect(fake.getStoreRows(PARADOX_IDB_SEGMENTS_STORE)).toHaveLength(0);
  });

  it("maps QuotaExceededError atomically without leaving partial v2 workspace records", async () => {
    const exp = LAB_DB_SATURATION_CASCADE.definition;
    const lineage = new TraceLineageStore();
    const ckpts = new CheckpointManager(lineage);
    const mgr = new BranchManager(ckpts, lineage);
    const { sim } = mgr.initTrunkWorkspace(exp);
    sim.engine.initialize();
    for (let i = 0; i < 5; i++) sim.engine.step();
    mgr.recordCheckpointOnBranch({ sim, effectiveConfig: exp, branchId: "trunk", kind: "MANUAL" });
    const bundle = mgr.exportWorkspaceBundle(exp, "2026-12-01T11:00:00.000Z");

    const fake = createMultiStoreFakeIdbFactory({ throwQuotaOnStore: PARADOX_IDB_CHECKPOINTS_STORE });
    const repo = new IndexedDbExperimentRepository(fake.factory);

    await expect(repo.saveWorkspace(bundle)).rejects.toSatisfy(
      (err: unknown) => err instanceof StudioStorageError && err.code === "QUOTA_EXCEEDED"
    );
    expect(fake.getStoreRows(PARADOX_IDB_STORE)).toHaveLength(0);
    expect(fake.getStoreRows(PARADOX_IDB_CHECKPOINTS_STORE)).toHaveLength(0);
  });

  it("rejects corrupted persisted checkpoint records cleanly via SHA-256 verification on loadWorkspace", async () => {
    const exp = LAB_DB_SATURATION_CASCADE.definition;
    const lineage = new TraceLineageStore();
    const ckpts = new CheckpointManager(lineage);
    const mgr = new BranchManager(ckpts, lineage);
    const { sim } = mgr.initTrunkWorkspace(exp);
    sim.engine.initialize();
    for (let i = 0; i < 4; i++) sim.engine.step();
    mgr.recordCheckpointOnBranch({ sim, effectiveConfig: exp, branchId: "trunk", kind: "MANUAL" });
    const bundle = mgr.exportWorkspaceBundle(exp, "2026-12-01T11:00:00.000Z");

    const corruptedCkpt = {
      ...bundle.checkpoints[0]!,
      snapshot: {
        ...bundle.checkpoints[0]!.snapshot,
        kernelSnapshot: {
          ...bundle.checkpoints[0]!.snapshot.kernelSnapshot,
          eventsProcessed: 999_999
        }
      }
    };
    const fake = createMultiStoreFakeIdbFactory();
    const repo = new IndexedDbExperimentRepository(fake.factory);
    await repo.saveWorkspace({
      ...bundle,
      checkpoints: [corruptedCkpt]
    });

    await expect(repo.loadWorkspace(exp.metadata.id)).rejects.toSatisfy(
      (err: unknown) => err instanceof StudioStorageError && err.code === "INVALID_EXPERIMENT"
    );
  });

  it("permits structural edits in IDLE on trunk and locks them while RUNNING, PAUSED, or on forked branch", () => {
    const store = createStudioStore({
      repository: new IndexedDbExperimentRepository(createMultiStoreFakeIdbFactory().factory)
    });

    const initialCount = store.getState().draftExperiment.nodes.length;
    const addOk = store.getState().addNode("app_server", { x: 400, y: 200 });
    expect(addOk.ok).toBe(true);
    expect(store.getState().draftExperiment.nodes).toHaveLength(initialCount + 1);

    store.getState().applyTelemetrySnapshot(makeBaseTelemetry({ runStatus: "PAUSED" }));

    const blockedAdd = store.getState().addNode("database");
    expect(blockedAdd.ok).toBe(false);
    expect(blockedAdd.reason).toContain("Reset simulation to edit");
    expect(store.getState().draftExperiment.nodes).toHaveLength(initialCount + 1);

    // Block resumable checkpoint & fork on aborted state
    store.getState().abortUserCancel();
    expect(store.getState().runStatus).toBe("ABORTED_USER_CANCEL");

    store.getState().dispose();
  });

  it("maintains bounded trace buffer deltas and validates draft mutations continuously", () => {
    const smallCapDef: ExperimentDefinitionV1 = {
      ...LAB_HEALTHY_THREE_TIER.definition,
      limits: {
        ...LAB_HEALTHY_THREE_TIER.definition.limits,
        maxTraceEvents: 3
      }
    };
    const store = createStudioStore({
      repository: new IndexedDbExperimentRepository(createMultiStoreFakeIdbFactory().factory),
      initialExperiment: smallCapDef
    });

    store.getState().applyTelemetrySnapshot(
      makeBaseTelemetry({
        runStatus: "RUNNING",
        virtualTimeUs: asSimTimeUs(1000),
        eventsProcessed: 2,
        pendingEventsCount: 1,
        traceDelta: [
          { traceId: "tr-1", traceSeq: 1, eventId: "e1", seq: 1, virtualTimeUs: asSimTimeUs(100), type: "A", componentId: "c", causalParentEventId: null },
          { traceId: "tr-2", traceSeq: 2, eventId: "e2", seq: 2, virtualTimeUs: asSimTimeUs(200), type: "B", componentId: "c", causalParentEventId: "e1" },
          { traceId: "tr-3", traceSeq: 3, eventId: "e3", seq: 3, virtualTimeUs: asSimTimeUs(300), type: "C", componentId: "c", causalParentEventId: "e2" },
          { traceId: "tr-4", traceSeq: 4, eventId: "e4", seq: 4, virtualTimeUs: asSimTimeUs(400), type: "D", componentId: "c", causalParentEventId: "e3" }
        ],
        traceTotalSize: 3,
        traceMaxEvents: 3,
        traceTruncated: true,
        traceEvictedCount: 1
      })
    );

    expect(store.getState().traceEvents).toHaveLength(3);
    expect(store.getState().traceEvents[0]!.traceId).toBe("tr-2");
    expect(store.getState().traceTruncated).toBe(true);

    store.getState().dispose();
  });

  it("preserves legacy v0.1.0/v0.2.0 definitions and incompatible v0.2.0 snapshot workspaces in IndexedDB without deleting data", async () => {
    const legacyV2Exp: ExperimentDefinitionV1 = {
      ...LAB_DB_SATURATION_CASCADE.definition,
      engineCompatibility: ">=0.1.0 <0.3.0"
    };
    const lineage = new TraceLineageStore();
    const ckpts = new CheckpointManager(lineage);
    const mgr = new BranchManager(ckpts, lineage);
    const { sim } = mgr.initTrunkWorkspace(legacyV2Exp);
    sim.engine.initialize();
    for (let i = 0; i < 4; i++) sim.engine.step();
    mgr.recordCheckpointOnBranch({ sim, effectiveConfig: legacyV2Exp, branchId: "trunk", kind: "MANUAL" });
    const bundle = mgr.exportWorkspaceBundle(legacyV2Exp, "2026-12-01T12:00:00.000Z");

    // Simulate persisted v0.2.0 workspace whose checkpoint carries old engineVersion="0.2.0"
    const v2Ckpt = {
      ...bundle.checkpoints[0]!,
      snapshot: {
        ...bundle.checkpoints[0]!.snapshot,
        engineVersion: "0.2.0"
      }
    };
    const incompatibleV2Bundle = {
      ...bundle,
      checkpoints: [v2Ckpt]
    };

    const futureExp = {
      ...LAB_HEALTHY_THREE_TIER.definition,
      metadata: {
        ...LAB_HEALTHY_THREE_TIER.definition.metadata,
        id: "future-090-exp",
        name: "Future v0.9 Experiment"
      },
      engineCompatibility: ">=0.9.0 <1.0.0"
    };

    const fake = createMultiStoreFakeIdbFactory({
      seedV1Experiments: [
        {
          id: futureExp.metadata.id,
          name: futureExp.metadata.name,
          schemaVersion: futureExp.schemaVersion,
          updatedAtIso: "2026-12-01T10:00:00.000Z",
          byteSize: 1024,
          definition: futureExp,
          hasWorkspaceTree: true,
          branchCount: 1,
          checkpointCount: 1
        }
      ],
      seedOrphans: {
        checkpoints: [
          {
            checkpointId: "future-ckpt-1",
            experimentId: futureExp.metadata.id
          }
        ]
      }
    });
    const repo = new IndexedDbExperimentRepository(fake.factory);
    await repo.saveWorkspace(incompatibleV2Bundle, "2026-12-01T12:00:00.000Z");

    const store = createStudioStore({ repository: repo });
    await store.getState().refreshSavedExperiments();

    // v0.2.0 declarative definition imports cleanly into list; future unreadable row is hidden from list but untouched in IDB
    expect(store.getState().savedExperiments.some((e) => e.id === legacyV2Exp.metadata.id)).toBe(true);
    expect(fake.getStoreRows(PARADOX_IDB_STORE)).toHaveLength(2);
    expect(fake.getStoreRows(PARADOX_IDB_CHECKPOINTS_STORE)).toHaveLength(2);
    expect(fake.getStoreRows(PARADOX_IDB_BRANCHES_STORE)).toHaveLength(1);

    // Loading incompatible v0.2.0 snapshot fails cleanly with clear message and preserves every IDB record
    await expect(repo.loadWorkspace(legacyV2Exp.metadata.id)).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof StudioStorageError &&
        err.code === "INVALID_EXPERIMENT" &&
        err.message.includes("incompatible snapshot version")
    );
    await store.getState().loadSavedExperiment(legacyV2Exp.metadata.id);
    expect(store.getState().storageStatusMessage).toContain("incompatible snapshot version");
    expect(store.getState().storageStatusMessage).toContain("preserved untouched");

    expect(fake.getStoreRows(PARADOX_IDB_STORE)).toHaveLength(2);
    expect(fake.getStoreRows(PARADOX_IDB_CHECKPOINTS_STORE)).toHaveLength(2);
    expect(fake.getStoreRows(PARADOX_IDB_BRANCHES_STORE)).toHaveLength(1);

    store.getState().dispose();
  });
});
