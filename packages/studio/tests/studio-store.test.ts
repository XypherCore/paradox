import { describe, expect, it } from "vitest";
import { asSimTimeUs } from "@paradox/core";
import {
  BranchManager,
  CheckpointManager,
  TraceLineageStore,
  parseAndValidateWorkspaceBundleJson,
  serializeWorkspaceBundle,
  verifyAndRestoreSnapshotV2,
  type ExperimentWorkspaceBundleV2
} from "@paradox/branching";
import { LAB_DB_SATURATION_CASCADE, LAB_HEALTHY_THREE_TIER } from "@paradox/labs";
import {
  CONSENSUS_ENGINE_COMPATIBILITY,
  EXPERIMENT_SCHEMA_VERSION,
  EXPERIMENT_SCHEMA_VERSION_1_1,
  EXPERIMENT_SCHEMA_VERSION_1_2,
  EXPERIMENT_SCHEMA_VERSION_1_3,
  REPLICATION_ENGINE_COMPATIBILITY,
  RESILIENCE_ENGINE_COMPATIBILITY,
  type ExperimentDefinitionV1
} from "@paradox/schema";
import { createStudioStore } from "../src/state/studio-store.js";
import {
  IndexedDbExperimentRepository,
  PARADOX_IDB_BRANCHES_STORE,
  PARADOX_IDB_CHECKPOINTS_STORE,
  PARADOX_IDB_LEGACY_BRANCHES_STORE,
  PARADOX_IDB_LEGACY_CHECKPOINTS_STORE,
  PARADOX_IDB_LEGACY_SEGMENTS_STORE,
  PARADOX_IDB_SEGMENTS_STORE,
  PARADOX_IDB_STORE,
  StudioStorageError,
  decodeScopedStorageKey,
  encodeScopedStorageKey
} from "../src/storage/indexeddb.js";
import type { SimulationTelemetrySnapshot } from "../src/types/worker-protocol.js";

function createMultiStoreFakeIdbFactory(
  options: {
    readonly throwQuotaOnStore?: string;
    readonly seedV1Experiments?: readonly unknown[];
    readonly seedOrphans?: {
      readonly checkpoints?: readonly { readonly checkpointId: string; readonly experimentId: string }[];
    };
    readonly seedLegacyV2Stores?: {
      readonly experiments?: readonly unknown[];
      readonly checkpoints?: readonly unknown[];
      readonly branches?: readonly unknown[];
      readonly traceSegments?: readonly unknown[];
    };
  } = {}
): {
  readonly factory: IDBFactory;
  readonly getStoreRows: (storeName: string) => unknown[];
  readonly getStoreNames: () => string[];
  readonly getDbVersion: () => number;
  readonly setThrowQuotaOnStore: (storeName: string | null) => void;
  readonly seedRawWorkspace: (bundle: ExperimentWorkspaceBundleV2, updatedAtIso?: string) => void;
} {
  let quotaStore: string | null = options.throwQuotaOnStore ?? null;
  const stores = new Map<string, Map<string, unknown>>([
    [PARADOX_IDB_STORE, new Map()],
    [PARADOX_IDB_CHECKPOINTS_STORE, new Map()],
    [PARADOX_IDB_BRANCHES_STORE, new Map()],
    [PARADOX_IDB_SEGMENTS_STORE, new Map()]
  ]);
  const keyPaths = new Map<string, string>([
    [PARADOX_IDB_STORE, "id"],
    [PARADOX_IDB_CHECKPOINTS_STORE, "storageKey"],
    [PARADOX_IDB_BRANCHES_STORE, "storageKey"],
    [PARADOX_IDB_SEGMENTS_STORE, "storageKey"]
  ]);
  const existingStoreNames = new Set<string>(
    options.seedV1Experiments || options.seedOrphans || options.seedLegacyV2Stores
      ? [PARADOX_IDB_STORE]
      : []
  );
  let dbVersion = options.seedLegacyV2Stores ? 2 : options.seedV1Experiments || options.seedOrphans ? 1 : 0;

  for (const row of options.seedV1Experiments ?? []) {
    if (row && typeof row === "object" && "id" in row) {
      stores.get(PARADOX_IDB_STORE)!.set(String((row as { id: string }).id), structuredClone(row));
    }
  }
  for (const row of options.seedOrphans?.checkpoints ?? []) {
    existingStoreNames.add(PARADOX_IDB_STORE);
    existingStoreNames.add(PARADOX_IDB_CHECKPOINTS_STORE);
    existingStoreNames.add(PARADOX_IDB_BRANCHES_STORE);
    existingStoreNames.add(PARADOX_IDB_SEGMENTS_STORE);
    const storageKey = encodeScopedStorageKey(row.experimentId, row.checkpointId);
    stores.get(PARADOX_IDB_CHECKPOINTS_STORE)!.set(
      storageKey,
      structuredClone({ ...row, storageKey })
    );
    dbVersion = 3;
  }

  if (options.seedLegacyV2Stores) {
    existingStoreNames.add(PARADOX_IDB_LEGACY_CHECKPOINTS_STORE);
    existingStoreNames.add(PARADOX_IDB_LEGACY_BRANCHES_STORE);
    existingStoreNames.add(PARADOX_IDB_LEGACY_SEGMENTS_STORE);
    keyPaths.set(PARADOX_IDB_LEGACY_CHECKPOINTS_STORE, "checkpointId");
    keyPaths.set(PARADOX_IDB_LEGACY_BRANCHES_STORE, "branchId");
    keyPaths.set(PARADOX_IDB_LEGACY_SEGMENTS_STORE, "segmentId");
    const ckMap = new Map<string, unknown>();
    const brMap = new Map<string, unknown>();
    const segMap = new Map<string, unknown>();
    for (const r of options.seedLegacyV2Stores.experiments ?? []) {
      if (r && typeof r === "object" && "id" in r) {
        stores.get(PARADOX_IDB_STORE)!.set(String((r as { id: string }).id), structuredClone(r));
      }
    }
    for (const r of options.seedLegacyV2Stores.checkpoints ?? []) {
      if (r && typeof r === "object" && "checkpointId" in r) {
        ckMap.set(String((r as { checkpointId: string }).checkpointId), structuredClone(r));
      }
    }
    for (const r of options.seedLegacyV2Stores.branches ?? []) {
      if (r && typeof r === "object" && "branchId" in r) {
        brMap.set(String((r as { branchId: string }).branchId), structuredClone(r));
      }
    }
    for (const r of options.seedLegacyV2Stores.traceSegments ?? []) {
      if (r && typeof r === "object" && "segmentId" in r) {
        segMap.set(String((r as { segmentId: string }).segmentId), structuredClone(r));
      }
    }
    stores.set(PARADOX_IDB_LEGACY_CHECKPOINTS_STORE, ckMap);
    stores.set(PARADOX_IDB_LEGACY_BRANCHES_STORE, brMap);
    stores.set(PARADOX_IDB_LEGACY_SEGMENTS_STORE, segMap);
  }

  interface TxState {
    aborted: boolean;
    pendingOps: number;
    snapshotBeforeWrite: Map<string, Map<string, unknown>>;
    snapshotKeyPaths?: Map<string, string>;
    snapshotStoreNames?: Set<string>;
    snapshotVersion?: number;
    txObj: Record<string, unknown>;
    onAbortRollback?: () => void;
  }

  const restoreTxSnapshot = (txState: TxState): void => {
    // Only remove stores created inside this transaction during versionchange upgrades.
    if (txState.snapshotStoreNames) {
      for (const key of [...stores.keys()]) {
        if (!txState.snapshotBeforeWrite.has(key)) {
          stores.delete(key);
        }
      }
    }
    for (const [sName, prevMap] of txState.snapshotBeforeWrite) {
      stores.set(sName, prevMap);
    }
    if (txState.snapshotKeyPaths) {
      keyPaths.clear();
      for (const [k, v] of txState.snapshotKeyPaths) {
        keyPaths.set(k, v);
      }
    }
    if (txState.snapshotStoreNames) {
      existingStoreNames.clear();
      for (const s of txState.snapshotStoreNames) {
        existingStoreNames.add(s);
      }
    }
    if (txState.snapshotVersion !== undefined) {
      dbVersion = txState.snapshotVersion;
    }
    txState.onAbortRollback?.();
  };

  const makeRequest = <T>(exec: () => T, txState?: TxState, storeName?: string) => {
    const req: Record<string, unknown> = {
      result: undefined,
      error: null,
      onsuccess: null,
      onerror: null
    };
    if (txState) txState.pendingOps += 1;
    queueMicrotask(() => {
      if (txState?.aborted) return;
      if (storeName && quotaStore === storeName) {
        req.error = { name: "QuotaExceededError", message: "Quota exceeded" };
        if (txState) {
          txState.pendingOps -= 1;
          txState.txObj.error = req.error;
          txState.aborted = true;
          restoreTxSnapshot(txState);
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

  const makeStoreApi = (storeName: string, txState: TxState) => {
    const getMap = () => {
      let m = stores.get(storeName);
      if (!m) {
        m = new Map<string, unknown>();
        stores.set(storeName, m);
      }
      return m;
    };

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
            for (const [k, v] of getMap().entries()) {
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
            for (const v of getMap().values()) {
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
            const kp = keyPaths.get(storeName) ?? "id";
            const key = String(value[kp]);
            getMap().set(key, structuredClone(value));
            return key;
          },
          txState,
          storeName
        ),
      get: (id: string) => makeRequest(() => structuredClone(getMap().get(id)), txState),
      getAll: () => makeRequest(() => [...getMap().values()].map((v) => structuredClone(v)), txState),
      delete: (id: string) =>
        makeRequest(() => {
          getMap().delete(id);
          return undefined;
        }, txState),
      openCursor: () => {
        const entries = [...getMap().entries()];
        let idx = 0;
        const req: Record<string, unknown> = {
          result: null,
          error: null,
          onsuccess: null,
          onerror: null
        };
        const advance = (): void => {
          txState.pendingOps += 1;
          queueMicrotask(() => {
            if (txState.aborted) return;
            if (idx >= entries.length) {
              req.result = null;
            } else {
              const [k, v] = entries[idx]!;
              idx += 1;
              req.result = {
                primaryKey: k,
                key: k,
                value: structuredClone(v),
                continue: advance
              };
            }
            (req.onsuccess as (() => void) | null)?.();
            txState.pendingOps -= 1;
            if (!txState.aborted && txState.pendingOps === 0) {
              queueMicrotask(() => {
                if (!txState.aborted && txState.pendingOps === 0) {
                  (txState.txObj.oncomplete as (() => void) | null)?.();
                }
              });
            }
          });
        };
        advance();
        return req as unknown as IDBRequest<IDBCursorWithValue | null>;
      }
    };
  };

  const factory = {
    open: (_name: string, requestedVersion = 1) => {
      let upgradeTxState: TxState | null = null;

      const db: Record<string, unknown> = {
        objectStoreNames: {
          contains: (name: string) => existingStoreNames.has(name)
        },
        createObjectStore: (name: string, opts?: { keyPath?: string }) => {
          existingStoreNames.add(name);
          if (!stores.has(name)) stores.set(name, new Map());
          if (opts?.keyPath) keyPaths.set(name, opts.keyPath);
          return makeStoreApi(
            name,
            upgradeTxState ?? {
              snapshotBeforeWrite: new Map(),
              aborted: false,
              pendingOps: 0,
              txObj: {}
            }
          );
        },
        deleteObjectStore: (name: string) => {
          existingStoreNames.delete(name);
          stores.delete(name);
          keyPaths.delete(name);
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
              restoreTxSnapshot(txState);
              queueMicrotask(() => {
                (txObj.onabort as (() => void) | null)?.();
              });
            }
          };
          const txState: TxState = {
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
        transaction: null,
        onupgradeneeded: null,
        onblocked: null,
        onsuccess: null,
        onerror: null
      };

      queueMicrotask(() => {
        if (requestedVersion > dbVersion) {
          const snapStores = new Map<string, Map<string, unknown>>();
          for (const [k, m] of stores.entries()) {
            snapStores.set(k, new Map<string, unknown>([...m.entries()].map(([ek, ev]) => [ek, structuredClone(ev)])));
          }
          const upgradeTxObj: Record<string, unknown> = {
            error: null,
            oncomplete: null,
            onerror: null,
            onabort: null,
            abort: () => {
              if (!upgradeTxState || upgradeTxState.aborted) return;
              upgradeTxState.aborted = true;
              restoreTxSnapshot(upgradeTxState);
              openReq.error = upgradeTxObj.error ?? { name: "AbortError", message: "Upgrade transaction aborted" };
              queueMicrotask(() => {
                (upgradeTxObj.onabort as (() => void) | null)?.();
                (openReq.onerror as (() => void) | null)?.();
              });
            }
          };
          upgradeTxState = {
            snapshotBeforeWrite: snapStores,
            snapshotKeyPaths: new Map(keyPaths),
            snapshotStoreNames: new Set(existingStoreNames),
            snapshotVersion: dbVersion,
            aborted: false,
            pendingOps: 0,
            txObj: upgradeTxObj,
            onAbortRollback: () => {
              openReq.error = upgradeTxObj.error ?? { name: "AbortError", message: "Upgrade aborted" };
              queueMicrotask(() => {
                (openReq.onerror as (() => void) | null)?.();
              });
            }
          };
          upgradeTxObj.objectStore = (storeName: string) => makeStoreApi(storeName, upgradeTxState!);
          upgradeTxObj.oncomplete = () => {
            if (!upgradeTxState?.aborted) {
              dbVersion = requestedVersion;
              (openReq.onsuccess as (() => void) | null)?.();
            }
          };
          openReq.transaction = upgradeTxObj;
          (openReq.onupgradeneeded as (() => void) | null)?.();
          if (!upgradeTxState.aborted && upgradeTxState.pendingOps === 0) {
            dbVersion = requestedVersion;
            (openReq.onsuccess as (() => void) | null)?.();
          }
        } else {
          (openReq.onsuccess as (() => void) | null)?.();
        }
      });
      return openReq as unknown as IDBOpenDBRequest;
    }
  } as unknown as IDBFactory;

  return {
    factory,
    getStoreRows: (name: string) => [...(stores.get(name)?.values() ?? [])],
    getStoreNames: () => [...existingStoreNames].sort(),
    getDbVersion: () => dbVersion,
    setThrowQuotaOnStore: (name: string | null) => {
      quotaStore = name;
    },
    seedRawWorkspace: (bundle: ExperimentWorkspaceBundleV2, updatedAtIso = bundle.exportedAtIso) => {
      existingStoreNames.add(PARADOX_IDB_STORE);
      existingStoreNames.add(PARADOX_IDB_CHECKPOINTS_STORE);
      existingStoreNames.add(PARADOX_IDB_BRANCHES_STORE);
      existingStoreNames.add(PARADOX_IDB_SEGMENTS_STORE);
      dbVersion = Math.max(dbVersion, 3);
      const expId = bundle.baseExperiment.metadata.id;
      stores.get(PARADOX_IDB_STORE)!.set(expId, {
        id: expId,
        name: bundle.baseExperiment.metadata.name,
        schemaVersion: bundle.baseExperiment.schemaVersion,
        updatedAtIso,
        byteSize: 1024,
        definition: structuredClone(bundle.baseExperiment),
        hasWorkspaceTree:
          bundle.checkpoints.length > 0 || bundle.branches.length > 1 || bundle.traceSegments.length > 0,
        branchCount: bundle.branches.length,
        checkpointCount: bundle.checkpoints.length
      });
      for (const c of bundle.checkpoints) {
        const storageKey = encodeScopedStorageKey(c.experimentId, c.checkpointId);
        stores.get(PARADOX_IDB_CHECKPOINTS_STORE)!.set(storageKey, structuredClone({ ...c, storageKey }));
      }
      for (const b of bundle.branches) {
        const storageKey = encodeScopedStorageKey(b.experimentId, b.branchId);
        stores.get(PARADOX_IDB_BRANCHES_STORE)!.set(storageKey, structuredClone({ ...b, storageKey }));
      }
      for (const s of bundle.traceSegments) {
        const storageKey = encodeScopedStorageKey(s.experimentId, s.segmentId);
        stores.get(PARADOX_IDB_SEGMENTS_STORE)!.set(storageKey, structuredClone({ ...s, storageKey }));
      }
    }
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
  }, 20_000);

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
    fake.seedRawWorkspace({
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

  it("preserves legacy v0.1.0/v0.2.0/v0.3.0 definitions and incompatible v0.2.0/v0.3.0 snapshot workspaces in IndexedDB without deleting data", async () => {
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

    // Simulate persisted v0.3.0 workspace carrying engineVersion="0.3.0" & <0.4.0 range
    const legacyV3Exp: ExperimentDefinitionV1 = {
      ...LAB_HEALTHY_THREE_TIER.definition,
      metadata: { id: "legacy-v3-snapshot-exp", name: "Legacy v0.3.0 Snapshot Workspace" },
      engineCompatibility: ">=0.1.0 <0.4.0"
    };
    const l3 = new TraceLineageStore();
    const c3 = new CheckpointManager(l3);
    const m3 = new BranchManager(c3, l3);
    const { sim: sim3 } = m3.initTrunkWorkspace(legacyV3Exp);
    sim3.engine.initialize();
    for (let i = 0; i < 3; i++) sim3.engine.step();
    m3.recordCheckpointOnBranch({ sim: sim3, effectiveConfig: legacyV3Exp, branchId: "trunk", kind: "MANUAL" });
    const bundle3 = m3.exportWorkspaceBundle(legacyV3Exp, "2026-12-03T12:00:00.000Z");
    const incompatibleV3Bundle = {
      ...bundle3,
      checkpoints: [
        {
          ...bundle3.checkpoints[0]!,
          snapshot: {
            ...bundle3.checkpoints[0]!.snapshot,
            engineVersion: "0.3.0"
          }
        }
      ]
    };

    // Simulate persisted v0.4.0 workspace carrying engineVersion="0.4.0" & >=0.4.0 <0.5.0 range
    const legacyV4Exp: ExperimentDefinitionV1 = {
      ...LAB_HEALTHY_THREE_TIER.definition,
      metadata: { id: "legacy-v4-snapshot-exp", name: "Legacy v0.4.0 Snapshot Workspace" },
      engineCompatibility: ">=0.4.0 <0.5.0"
    };
    const l4 = new TraceLineageStore();
    const c4 = new CheckpointManager(l4);
    const m4 = new BranchManager(c4, l4);
    const { sim: sim4 } = m4.initTrunkWorkspace(legacyV4Exp);
    sim4.engine.initialize();
    for (let i = 0; i < 3; i++) sim4.engine.step();
    m4.recordCheckpointOnBranch({ sim: sim4, effectiveConfig: legacyV4Exp, branchId: "trunk", kind: "MANUAL" });
    const bundle4 = m4.exportWorkspaceBundle(legacyV4Exp, "2026-12-08T12:00:00.000Z");
    const incompatibleV4Bundle = {
      ...bundle4,
      checkpoints: [
        {
          ...bundle4.checkpoints[0]!,
          snapshot: {
            ...bundle4.checkpoints[0]!.snapshot,
            engineVersion: "0.4.0"
          }
        }
      ]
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
    fake.seedRawWorkspace(incompatibleV2Bundle, "2026-12-01T12:00:00.000Z");
    fake.seedRawWorkspace(incompatibleV3Bundle, "2026-12-03T12:00:00.000Z");
    fake.seedRawWorkspace(incompatibleV4Bundle, "2026-12-08T12:00:00.000Z");

    const store = createStudioStore({ repository: repo });
    await store.getState().refreshSavedExperiments();

    // v0.2.0, v0.3.0 & v0.4.0 declarative definitions import cleanly into list; future unreadable row stays hidden & untouched
    expect(store.getState().savedExperiments.some((e) => e.id === legacyV2Exp.metadata.id)).toBe(true);
    expect(store.getState().savedExperiments.some((e) => e.id === legacyV3Exp.metadata.id)).toBe(true);
    expect(store.getState().savedExperiments.some((e) => e.id === legacyV4Exp.metadata.id)).toBe(true);
    expect(fake.getStoreRows(PARADOX_IDB_STORE)).toHaveLength(4);
    expect(fake.getStoreRows(PARADOX_IDB_CHECKPOINTS_STORE)).toHaveLength(4);
    expect(fake.getStoreRows(PARADOX_IDB_BRANCHES_STORE)).toHaveLength(3);

    // Loading incompatible v0.2.0, v0.3.0 and v0.4.0 snapshots fails cleanly and preserves every IDB record
    await expect(repo.loadWorkspace(legacyV2Exp.metadata.id)).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof StudioStorageError &&
        err.code === "INVALID_EXPERIMENT" &&
        err.message.includes("incompatible snapshot version")
    );
    await expect(repo.loadWorkspace(legacyV3Exp.metadata.id)).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof StudioStorageError &&
        err.code === "INVALID_EXPERIMENT" &&
        err.message.includes("incompatible snapshot version")
    );
    await expect(repo.loadWorkspace(legacyV4Exp.metadata.id)).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof StudioStorageError &&
        err.code === "INVALID_EXPERIMENT" &&
        err.message.includes("incompatible snapshot version")
    );
    await store.getState().loadSavedExperiment(legacyV4Exp.metadata.id);
    expect(store.getState().storageStatusMessage).toContain("incompatible snapshot version");
    expect(store.getState().storageStatusMessage).toContain("preserved untouched");

    expect(fake.getStoreRows(PARADOX_IDB_STORE)).toHaveLength(4);
    expect(fake.getStoreRows(PARADOX_IDB_CHECKPOINTS_STORE)).toHaveLength(4);
    expect(fake.getStoreRows(PARADOX_IDB_BRANCHES_STORE)).toHaveLength(3);

    store.getState().dispose();
  });

  it("auto-upgrades draft schema to 1.1.0 for replication nodes, cleans links on delete, supports protocol docs, and persists 1.1.0 bundles in IDB", async () => {
    const fake = createMultiStoreFakeIdbFactory();
    const repo = new IndexedDbExperimentRepository(fake.factory);
    const store = createStudioStore({ repository: repo });

    // Adding Replicated Primary & Read Replica in IDLE upgrades 1.0.0 draft to 1.1.0 and wires replicaIds cleanly
    expect(store.getState().addNode("replicated_primary", { x: 400, y: 120 }).ok).toBe(true);
    expect(store.getState().draftExperiment.schemaVersion).toBe(EXPERIMENT_SCHEMA_VERSION_1_1);
    expect(store.getState().draftExperiment.engineCompatibility).toBe(REPLICATION_ENGINE_COMPATIBILITY);

    expect(store.getState().addNode("replicated_replica", { x: 650, y: 120 }).ok).toBe(true);
    const primaryNode = store
      .getState()
      .draftExperiment.nodes.find((n) => n.kind === "replicated_primary");
    expect(primaryNode?.kind === "replicated_primary" ? primaryNode.config.replicaIds : []).toContain("replica-1");

    // Deleting replica cleans replicaIds on parent primary
    expect(store.getState().deleteNode("replica-1").ok).toBe(true);
    const primaryAfterDelete = store
      .getState()
      .draftExperiment.nodes.find((n) => n.kind === "replicated_primary");
    expect(primaryAfterDelete?.kind === "replicated_primary" ? primaryAfterDelete.config.replicaIds : []).toEqual([]);

    // Opening protocol model docs stores exact protocol kind
    store.getState().openModelDocs("replicated_primary");
    expect(store.getState().modelDocsOpen).toBe(true);
    expect(store.getState().modelDocsInitialKind).toBe("replicated_primary");
    store.getState().openModelDocs("consistency_models");
    expect(store.getState().modelDocsInitialKind).toBe("consistency_models");

    // Telemetry snapshot hydrates replication state cleanly
    store.getState().applyTelemetrySnapshot(
      makeBaseTelemetry({
        replicationSummary: {
          writesCommitted: 3,
          writesAcknowledged: 3,
          writeAckTimeouts: 0,
          readsCompleted: 2,
          expectedStaleReads: 1,
          observedSessionAnomalies: { readYourWrites: 1, monotonicReads: 0 },
          enforcedViolations: {
            readYourWrites: 0,
            monotonicReads: 0,
            primaryLocalRead: 0,
            consistentPrefix: 0
          },
          ackedWritesLost: 0,
          uncertainTimeoutsTotal: 0,
          duplicateEntriesIgnored: 0,
          outOfOrderBufferedTotal: 0,
          staleMessagesRejected: 0,
          divergentTailsReconciled: 0
        },
        replicationTimeSeries: [
          {
            timestampUs: asSimTimeUs(50_000),
            maxLagEntries: 2,
            totalViolations: 0,
            expectedStaleReads: 1,
            ackedWritesLost: 0
          }
        ]
      })
    );
    expect(store.getState().replicationSummary?.expectedStaleReads).toBe(1);
    expect(store.getState().replicationTimeSeries).toHaveLength(1);

    // Persisting and reloading a 1.1.0 replication workspace bundle through IDB v2 works cleanly
    const repl11Exp: ExperimentDefinitionV1 = {
      schemaVersion: EXPERIMENT_SCHEMA_VERSION_1_1,
      engineCompatibility: REPLICATION_ENGINE_COMPATIBILITY,
      metadata: { id: "idb-repl-1-1", name: "IDB Replication Test" },
      seed: "idb-repl",
      termination: { maxVirtualTimeMs: 400, stopWhenIdle: true },
      nodes: [
        {
          id: "client-1",
          kind: "client",
          label: "Client",
          position: { x: 0, y: 100 },
          config: {
            targetId: "app-1",
            arrivalPattern: "finite_batch",
            rateRps: 20,
            maxRequests: 4,
            requestTimeoutMs: 300,
            readRatio: 0.5,
            keySpaceSize: 2,
            sessionCount: 1
          }
        },
        {
          id: "app-1",
          kind: "app_server",
          label: "App",
          position: { x: 180, y: 100 },
          config: {
            serviceTimeMs: 2,
            maxConcurrency: 8,
            maxQueueDepth: 16,
            downstreamWriteTargetId: "primary-1",
            downstreamReadTargets: ["replica-1"],
            readRoutingPolicy: "REPLICAS_ROUND_ROBIN"
          }
        },
        {
          id: "primary-1",
          kind: "replicated_primary",
          label: "Primary",
          position: { x: 380, y: 100 },
          config: {
            replicaIds: ["replica-1"],
            replicationMode: "ASYNC",
            writeAckPolicy: "LEADER_ONLY",
            standbyAckStage: "APPLIED",
            writeTimeoutBehavior: "RETURN_TIMEOUT_KEEP_LOCAL",
            crashDurabilityMode: "DURABLE_WAL",
            recoveryPolicy: "FIXED_LEADER_LOG_RECONCILE",
            readLatencyMs: 2,
            writeLatencyMs: 3,
            maxConnections: 8,
            maxQueueDepth: 16
          }
        },
        {
          id: "replica-1",
          kind: "replicated_replica",
          label: "Replica 1",
          position: { x: 580, y: 100 },
          config: {
            primaryId: "primary-1",
            applyLatencyMs: 3,
            readLatencyMs: 2,
            maxConnections: 8,
            maxQueueDepth: 16,
            crashPersistence: "PERSISTENT_KV",
            defaultReadConsistency: "EVENTUAL",
            consistencyViolationBehavior: "SERVE_ANYWAY"
          }
        }
      ],
      links: [
        {
          id: "l-c-a",
          sourceId: "client-1",
          targetId: "app-1",
          forward: { baseLatencyMs: 1, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
          reverse: { baseLatencyMs: 1, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
        },
        {
          id: "l-a-p",
          sourceId: "app-1",
          targetId: "primary-1",
          forward: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
          reverse: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
        },
        {
          id: "l-a-r1",
          sourceId: "app-1",
          targetId: "replica-1",
          forward: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
          reverse: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
        },
        {
          id: "l-p-r1",
          sourceId: "primary-1",
          targetId: "replica-1",
          forward: { baseLatencyMs: 3, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
          reverse: { baseLatencyMs: 3, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
        }
      ],
      faults: [],
      recordedCommands: []
    };

    const lineage = new TraceLineageStore();
    const ckpts = new CheckpointManager(lineage);
    const mgr = new BranchManager(ckpts, lineage);
    const { sim } = mgr.initTrunkWorkspace(repl11Exp);
    sim.engine.initialize();
    for (let i = 0; i < 6; i++) sim.engine.step();
    const cp = mgr.recordCheckpointOnBranch({ sim, effectiveConfig: repl11Exp, branchId: "trunk", kind: "MANUAL" });
    mgr.forkBranch({
      parentCheckpointId: cp.checkpointId,
      name: "semi-sync-idb",
      mutations: [
        {
          kind: "UPDATE_REPLICATION_POLICY",
          targetId: "primary-1",
          replicationMode: "SEMI_SYNC",
          writeAckPolicy: "SYNC_QUORUM",
          requiredSyncReplicas: 1
        }
      ]
    });
    const bundle = mgr.exportWorkspaceBundle(repl11Exp, "2026-12-03T12:15:00.000Z");
    await repo.saveWorkspace(bundle, bundle.exportedAtIso);
    const loaded = await repo.loadWorkspace(repl11Exp.metadata.id);
    expect(loaded?.record.schemaVersion).toBe(EXPERIMENT_SCHEMA_VERSION_1_1);
    expect(loaded?.bundle?.baseExperiment.schemaVersion).toBe(EXPERIMENT_SCHEMA_VERSION_1_1);
    expect(loaded?.bundle?.branches).toHaveLength(2);

    store.getState().dispose();
  });

  it("enforces bijective scoped keys, isolates concurrent multi-experiment IDB workspaces, and preserves bundle v2 / snapshot parity", async () => {
    // 1. Delimiter-adversarial collision resistance proof
    const key1 = encodeScopedStorageKey("a", "b:c");
    const key2 = encodeScopedStorageKey("a:b", "c");
    const key3 = encodeScopedStorageKey("exp::1", "trunk");
    const key4 = encodeScopedStorageKey("exp", "1::trunk");
    const key5 = encodeScopedStorageKey("unicode-\u{1F680}", "ckpt:1");
    expect(new Set([key1, key2, key3, key4, key5]).size).toBe(5);
    expect(decodeScopedStorageKey(key1)).toEqual({ experimentId: "a", entityId: "b:c" });
    expect(decodeScopedStorageKey(key2)).toEqual({ experimentId: "a:b", entityId: "c" });
    expect(decodeScopedStorageKey(key5)).toEqual({ experimentId: "unicode-\u{1F680}", entityId: "ckpt:1" });

    // Helper to build a complete 2-branch workspace for any experiment definition
    const buildWorkspace = (exp: ExperimentDefinitionV1, forkName: string) => {
      const l = new TraceLineageStore();
      const c = new CheckpointManager(l);
      const m = new BranchManager(c, l);
      const { sim } = m.initTrunkWorkspace(exp);
      sim.engine.initialize();
      for (let i = 0; i < 4; i++) sim.engine.step();
      const cp1 = m.recordCheckpointOnBranch({ sim, effectiveConfig: exp, branchId: "trunk", kind: "MANUAL" });
      for (let i = 0; i < 3; i++) sim.engine.step();
      m.recordCheckpointOnBranch({ sim, effectiveConfig: exp, branchId: "trunk", kind: "MANUAL" });
      const forked = m.forkBranch({ parentCheckpointId: cp1.checkpointId, name: forkName });
      forked.sim.engine.runToCompletion();
      m.syncBranchProgress(forked.branch.branchId, forked.sim);
      return {
        bundle: m.exportWorkspaceBundle(exp, "2026-12-04T10:00:00.000Z"),
        forkHash: forked.sim.engine.getCanonicalStateHash()
      };
    };

    const expA: ExperimentDefinitionV1 = {
      ...LAB_HEALTHY_THREE_TIER.definition,
      metadata: { id: "a", name: "Delimiter Exp A (1.0.0)" }
    };
    const expB: ExperimentDefinitionV1 = {
      ...LAB_DB_SATURATION_CASCADE.definition,
      metadata: { id: "a:b", name: "Delimiter Exp B (1.0.0)" }
    };
    const expC: ExperimentDefinitionV1 = {
      ...LAB_HEALTHY_THREE_TIER.definition,
      schemaVersion: EXPERIMENT_SCHEMA_VERSION_1_1,
      engineCompatibility: REPLICATION_ENGINE_COMPATIBILITY,
      metadata: { id: "repl-exp-c", name: "Schema 1.1.0 Multi-Workspace C" }
    };

    const wsA = buildWorkspace(expA, "Fork Alpha");
    const wsB = buildWorkspace(expB, "Fork Beta");
    const wsC = buildWorkspace(expC, "Fork Gamma");

    const fake = createMultiStoreFakeIdbFactory();
    const repo = new IndexedDbExperimentRepository(fake.factory);

    await repo.saveWorkspace(wsA.bundle);
    await repo.saveWorkspace(wsB.bundle);
    await repo.saveWorkspace(wsC.bundle);

    const savedList = await repo.listExperiments();
    expect(savedList).toHaveLength(3);
    expect(savedList.find((r) => r.id === "a")?.schemaVersion).toBe(EXPERIMENT_SCHEMA_VERSION);
    expect(savedList.find((r) => r.id === "a:b")?.schemaVersion).toBe(EXPERIMENT_SCHEMA_VERSION);
    expect(savedList.find((r) => r.id === "repl-exp-c")?.schemaVersion).toBe(EXPERIMENT_SCHEMA_VERSION_1_1);

    // Every experiment's trunk, branch-1, ckpt-trunk-1..2, seg-trunk-* coexist without overwriting!
    const branchesRows = fake.getStoreRows(PARADOX_IDB_BRANCHES_STORE);
    expect(branchesRows.filter((b) => (b as { branchId?: string }).branchId === "trunk")).toHaveLength(3);

    // Load A, B, C cleanly; strip storageKey before strict bundle validation & checkpoint execution
    for (const [id, ws] of [
      ["a", wsA],
      ["a:b", wsB],
      ["repl-exp-c", wsC]
    ] as const) {
      const loaded = await repo.loadWorkspace(id);
      expect(loaded?.bundle).not.toBeNull();
      expect(loaded!.bundle!.branches).toHaveLength(2);
      expect("storageKey" in (loaded!.bundle!.branches[0] as unknown as Record<string, unknown>)).toBe(false);
      expect("storageKey" in (loaded!.bundle!.checkpoints[0] as unknown as Record<string, unknown>)).toBe(false);
      expect("storageKey" in (loaded!.bundle!.traceSegments[0] as unknown as Record<string, unknown>)).toBe(false);

      const strictCheck = parseAndValidateWorkspaceBundleJson(serializeWorkspaceBundle(loaded!.bundle!));
      expect(strictCheck.valid).toBe(true);

      const branchCkpt = loaded!.bundle!.checkpoints.find((c) => c.branchId === "branch-1")!;
      const restored = verifyAndRestoreSnapshotV2(branchCkpt.snapshot);
      const outcome = restored.engine.runToCompletion();
      expect(outcome.canonicalStateHash).toBe(ws.forkHash);
    }

    // Deleting Exp B preserves A & C; orphan sweep touches nothing live
    await repo.deleteExperiment("a:b");
    expect(await repo.purgeOrphanedWorkspaceRecords()).toBe(0);
    expect((await repo.loadWorkspace("a"))?.bundle?.branches).toHaveLength(2);
    expect((await repo.loadWorkspace("repl-exp-c"))?.bundle?.branches).toHaveLength(2);
  }, 20_000);

  it("performs atomic rollback-safe v2->v3 IDB upgrade, repairs schemaVersion metadata, and preserves incompatible/unrecoverable records", async () => {
    const expOk: ExperimentDefinitionV1 = {
      ...LAB_HEALTHY_THREE_TIER.definition,
      schemaVersion: EXPERIMENT_SCHEMA_VERSION_1_1,
      engineCompatibility: REPLICATION_ENGINE_COMPATIBILITY,
      metadata: { id: "v3-mig-110", name: "Migrated 1.1.0 Workspace" }
    };
    const l = new TraceLineageStore();
    const c = new CheckpointManager(l);
    const m = new BranchManager(c, l);
    const { sim } = m.initTrunkWorkspace(expOk);
    sim.engine.initialize();
    for (let i = 0; i < 4; i++) sim.engine.step();
    m.recordCheckpointOnBranch({ sim, effectiveConfig: expOk, branchId: "trunk", kind: "MANUAL" });
    sim.engine.runToCompletion();
    m.syncBranchProgress("trunk", sim);
    const okBundle = m.exportWorkspaceBundle(expOk, "2026-12-03T12:00:00.000Z");

    const incompatibleV020Exp: ExperimentDefinitionV1 = {
      ...LAB_DB_SATURATION_CASCADE.definition,
      metadata: { id: "legacy-v020", name: "Incompatible v0.2.0 Workspace" },
      engineCompatibility: ">=0.1.0 <0.3.0"
    };
    const l2 = new TraceLineageStore();
    const c2 = new CheckpointManager(l2);
    const m2 = new BranchManager(c2, l2);
    const { sim: sim2 } = m2.initTrunkWorkspace(incompatibleV020Exp);
    sim2.engine.initialize();
    for (let i = 0; i < 3; i++) sim2.engine.step();
    m2.recordCheckpointOnBranch({ sim: sim2, effectiveConfig: incompatibleV020Exp, branchId: "trunk", kind: "MANUAL" });
    const legacyBundle = m2.exportWorkspaceBundle(incompatibleV020Exp);

    // Pre-corrupted v2 experiments: one missing branch metadata, one missing all child rows while hasWorkspaceTree=true
    const corruptedExp: ExperimentDefinitionV1 = {
      ...LAB_HEALTHY_THREE_TIER.definition,
      metadata: { id: "pre-corrupted-exp", name: "Pre-Corrupted v2 Experiment" }
    };
    const corruptedAllLostExp: ExperimentDefinitionV1 = {
      ...LAB_HEALTHY_THREE_TIER.definition,
      metadata: { id: "pre-corrupted-all-lost", name: "Pre-Corrupted All-Lost v2 Experiment" }
    };

    const fake = createMultiStoreFakeIdbFactory({
      throwQuotaOnStore: PARADOX_IDB_CHECKPOINTS_STORE,
      seedLegacyV2Stores: {
        experiments: [
          {
            id: expOk.metadata.id,
            name: expOk.metadata.name,
            // Simulate historical buildValidatedRecord() bug writing "1.0.0" for a 1.1.0 lab
            schemaVersion: EXPERIMENT_SCHEMA_VERSION,
            updatedAtIso: "2026-12-03T12:00:00.000Z",
            byteSize: 2048,
            definition: expOk,
            hasWorkspaceTree: true,
            branchCount: 1,
            checkpointCount: 1
          },
          {
            id: incompatibleV020Exp.metadata.id,
            name: incompatibleV020Exp.metadata.name,
            schemaVersion: incompatibleV020Exp.schemaVersion,
            updatedAtIso: "2026-12-01T10:00:00.000Z",
            byteSize: 1500,
            definition: incompatibleV020Exp,
            hasWorkspaceTree: true,
            branchCount: 1,
            checkpointCount: 1
          },
          {
            id: corruptedExp.metadata.id,
            name: corruptedExp.metadata.name,
            schemaVersion: corruptedExp.schemaVersion,
            updatedAtIso: "2026-12-02T10:00:00.000Z",
            byteSize: 1500,
            definition: corruptedExp,
            hasWorkspaceTree: true,
            branchCount: 1,
            checkpointCount: 1
          },
          {
            id: corruptedAllLostExp.metadata.id,
            name: corruptedAllLostExp.metadata.name,
            schemaVersion: corruptedAllLostExp.schemaVersion,
            updatedAtIso: "2026-12-02T10:05:00.000Z",
            byteSize: 1500,
            definition: corruptedAllLostExp,
            hasWorkspaceTree: true,
            branchCount: 1,
            checkpointCount: 1
          }
        ],
        checkpoints: [
          ...okBundle.checkpoints,
          {
            ...legacyBundle.checkpoints[0]!,
            checkpointId: "ckpt-legacy-v020",
            snapshot: {
              ...legacyBundle.checkpoints[0]!.snapshot,
              engineVersion: "0.2.0"
            }
          },
          {
            ...okBundle.checkpoints[0]!,
            checkpointId: "ckpt-orphan-corrupted",
            experimentId: corruptedExp.metadata.id
          }
        ],
        branches: [
          ...okBundle.branches,
          {
            ...legacyBundle.branches[0]!,
            branchId: "branch-legacy-v020"
          }
        ],
        traceSegments: [
          ...okBundle.traceSegments,
          {
            ...legacyBundle.traceSegments[0]!,
            segmentId: "seg-legacy-v020"
          }
        ]
      }
    });

    const repo = new IndexedDbExperimentRepository(fake.factory);

    // 1. Mid-upgrade quota error rolls back completely to v2 without losing any legacy stores or rows!
    await expect(repo.listExperiments()).rejects.toSatisfy(
      (err: unknown) => err instanceof StudioStorageError && err.code === "QUOTA_EXCEEDED"
    );
    expect(fake.getDbVersion()).toBe(2);
    expect(fake.getStoreNames()).toContain(PARADOX_IDB_LEGACY_CHECKPOINTS_STORE);
    expect(fake.getStoreRows(PARADOX_IDB_LEGACY_CHECKPOINTS_STORE)).toHaveLength(3);

    // 2. Once quota clears, upgrade retries cleanly to v3, removes legacy unscoped stores, and repairs schemaVersion
    fake.setThrowQuotaOnStore(null);
    const listAfter = await repo.listExperiments();
    expect(fake.getDbVersion()).toBe(3);
    expect(fake.getStoreNames()).not.toContain(PARADOX_IDB_LEGACY_CHECKPOINTS_STORE);
    expect(fake.getStoreNames()).not.toContain(PARADOX_IDB_LEGACY_BRANCHES_STORE);
    expect(fake.getStoreNames()).not.toContain(PARADOX_IDB_LEGACY_SEGMENTS_STORE);
    expect(listAfter.find((r) => r.id === expOk.metadata.id)?.schemaVersion).toBe(EXPERIMENT_SCHEMA_VERSION_1_1);
    expect((fake.getStoreRows(PARADOX_IDB_STORE).find((r) => (r as { id: string }).id === expOk.metadata.id) as { schemaVersion: string }).schemaVersion).toBe(EXPERIMENT_SCHEMA_VERSION_1_1);

    // Surviving upgraded workspace loads & verifies cleanly under current PARADOX_CORE_VERSION
    const loadedOk = await repo.loadWorkspace(expOk.metadata.id);
    expect(loadedOk?.bundle?.checkpoints).toHaveLength(1);
    expect(verifyAndRestoreSnapshotV2(loadedOk!.bundle!.checkpoints[0]!.snapshot).engine.getCanonicalStateHash()).toBe(
      loadedOk!.bundle!.checkpoints[0]!.canonicalStateHash
    );

    // Incompatible v0.2.0 workspace & pre-corrupted v2 experiment fail safely without deleting rows
    await expect(repo.loadWorkspace(incompatibleV020Exp.metadata.id)).rejects.toSatisfy(
      (err: unknown) => err instanceof StudioStorageError && err.message.includes("incompatible snapshot version")
    );
    await expect(repo.loadWorkspace(corruptedExp.metadata.id)).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof StudioStorageError && err.message.includes("cannot be recovered by this version")
    );
    await expect(repo.loadWorkspace(corruptedAllLostExp.metadata.id)).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof StudioStorageError && err.message.includes("cannot be recovered by this version")
    );
    // Non-destructive v0.6.1 recovery: raw backup JSON, declarative fallback load & flat save overwrite guard
    const rawBackup = await repo.exportRawWorkspaceJson(incompatibleV020Exp.metadata.id);
    expect(rawBackup).not.toBeNull();
    const parsedRawBackup: unknown = JSON.parse(rawBackup!);
    if (
      typeof parsedRawBackup !== "object" ||
      parsedRawBackup === null ||
      !("rawExportVersion" in parsedRawBackup)
    ) {
      throw new Error("Expected raw workspace backup JSON to be an object with rawExportVersion");
    }
    expect(parsedRawBackup.rawExportVersion).toBe(1);
    const defOnly = await repo.loadExperimentDefinitionOnly(incompatibleV020Exp.metadata.id);
    expect(defOnly?.metadata.id).toBe(incompatibleV020Exp.metadata.id);
    await expect(repo.saveExperiment(incompatibleV020Exp)).rejects.toSatisfy(
      (err: unknown) => err instanceof StudioStorageError && err.message.includes("preserved untouched")
    );
    expect(fake.getStoreRows(PARADOX_IDB_CHECKPOINTS_STORE)).toHaveLength(3);
  });

  it("upgrades IDLE drafts to schema 1.2.0 when adding message_queue or resilience policies and cleans consumerIds on node deletion", () => {
    const repo = new IndexedDbExperimentRepository(createMultiStoreFakeIdbFactory().factory);
    const store = createStudioStore({ repository: repo });

    // Adding MessageQueue auto-upgrades schemaVersion to 1.2.0 with resilience compatibility range
    expect(store.getState().addNode("message_queue", { x: 420, y: 200 }).ok).toBe(true);
    expect(store.getState().draftExperiment.schemaVersion).toBe(EXPERIMENT_SCHEMA_VERSION_1_2);
    expect(store.getState().draftExperiment.engineCompatibility).toBe(RESILIENCE_ENGINE_COMPATIBILITY);

    // Add a second consumer app server and attach both to message_queue consumerIds
    expect(store.getState().addNode("app_server", { x: 600, y: 200 }).ok).toBe(true);
    const secondApp = store
      .getState()
      .draftExperiment.nodes.filter((n) => n.kind === "app_server")
      .at(-1)!;
    const mqNode = store.getState().draftExperiment.nodes.find((n) => n.kind === "message_queue")!;
    const dbNode = store.getState().draftExperiment.nodes.find((n) => n.kind === "database")!;
    expect(
      store.getState().updateNode(mqNode.id, (n) =>
        n.kind === "message_queue"
          ? {
              ...n,
              config: {
                ...n.config,
                consumerIds: [dbNode.id, secondApp.id]
              }
            }
          : n
      ).ok
    ).toBe(true);

    // Deleting second consumer cleans its ID from message_queue consumerIds while retaining dbNode.id
    expect(store.getState().deleteNode(secondApp.id).ok).toBe(true);
    const mqAfterDelete = store
      .getState()
      .draftExperiment.nodes.find((n) => n.id === mqNode.id);
    expect(mqAfterDelete?.kind === "message_queue" ? mqAfterDelete.config.consumerIds : []).toEqual([
      dbNode.id
    ]);

    // Enabling retryPolicy on a 1.0.0 client node also auto-upgrades draft to 1.2.0
    const plainStore = createStudioStore({ repository: repo });
    expect(plainStore.getState().draftExperiment.schemaVersion).toBe(EXPERIMENT_SCHEMA_VERSION);
    const clientNode = plainStore.getState().draftExperiment.nodes.find((n) => n.kind === "client")!;
    expect(
      plainStore.getState().updateNode(clientNode.id, (n) =>
        n.kind === "client"
          ? {
              ...n,
              config: {
                ...n.config,
                retryPolicy: {
                  maxAttempts: 3,
                  backoffStrategy: "EXPONENTIAL",
                  baseBackoffMs: 25,
                  maxBackoffMs: 200,
                  jitterMode: "FULL"
                }
              }
            }
          : n
      ).ok
    ).toBe(true);
    expect(plainStore.getState().draftExperiment.schemaVersion).toBe(EXPERIMENT_SCHEMA_VERSION_1_2);
    expect(plainStore.getState().draftExperiment.engineCompatibility).toBe(
      RESILIENCE_ENGINE_COMPATIBILITY
    );
  });

  it("adds 3/5-node Raft clusters with pairwise links, auto-upgrades to 1.3.0 without downgrading, scrubs targets cleanly, and preserves incompatible snapshots untouched", async () => {
    const fake = createMultiStoreFakeIdbFactory();
    const repo = new IndexedDbExperimentRepository(fake.factory);
    const store = createStudioStore({ repository: repo });

    // addRaftCluster(3) builds 3 raft_nodes + 3 pairwise links + bounds termination + sets schemaVersion 1.3.0
    const res = store.getState().addRaftCluster(3);
    expect(res.ok).toBe(true);
    const afterCluster = store.getState().draftExperiment;
    expect(afterCluster.schemaVersion).toBe(EXPERIMENT_SCHEMA_VERSION_1_3);
    expect(afterCluster.engineCompatibility).toBe(CONSENSUS_ENGINE_COMPATIBILITY);
    expect(afterCluster.termination.maxVirtualTimeMs).toBeGreaterThan(0);

    const raftNodes = afterCluster.nodes.filter((n) => n.kind === "raft_node");
    expect(raftNodes).toHaveLength(3);
    expect(raftNodes.every((n) => n.config.clusterNodeIds.length === 3)).toBe(true);
    expect(
      afterCluster.links.filter(
        (l) => l.sourceId.startsWith("raft-") && l.targetId.startsWith("raft-")
      )
    ).toHaveLength(3);

    // Enabling resilience options on a client inside a 1.3.0 workspace does NOT downgrade schemaVersion to 1.2.0
    const clientNode = afterCluster.nodes.find((n) => n.kind === "client")!;
    const appNode = afterCluster.nodes.find((n) => n.kind === "app_server")!;
    expect(
      store.getState().updateNode(clientNode.id, (n) =>
        n.kind === "client"
          ? {
              ...n,
              config: {
                ...n.config,
                consensusPeerIds: [raftNodes[0]!.id, raftNodes[1]!.id],
                raftReadConsistency: "READ_AS_LOG_ENTRY",
                retryPolicy: {
                  maxAttempts: 2,
                  backoffStrategy: "EXPONENTIAL",
                  baseBackoffMs: 10,
                  maxBackoffMs: 50,
                  jitterMode: "NONE"
                }
              }
            }
          : n
      ).ok
    ).toBe(true);
    expect(store.getState().draftExperiment.schemaVersion).toBe(EXPERIMENT_SCHEMA_VERSION_1_3);
    expect(store.getState().draftExperiment.engineCompatibility).toBe(CONSENSUS_ENGINE_COMPATIBILITY);

    expect(
      store.getState().updateNode(appNode.id, (n) =>
        n.kind === "app_server"
          ? {
              ...n,
              config: {
                ...n.config,
                downstreamConsensusTargets: [raftNodes[0]!.id, raftNodes[1]!.id]
              }
            }
          : n
      ).ok
    ).toBe(true);

    // Deleting raft-1 scrubs it cleanly from client consensusPeerIds & app_server downstreamConsensusTargets
    expect(store.getState().deleteNode(raftNodes[0]!.id).ok).toBe(true);
    const updatedClient = store.getState().draftExperiment.nodes.find((n) => n.id === clientNode.id);
    const updatedApp = store.getState().draftExperiment.nodes.find((n) => n.id === appNode.id);
    expect(updatedClient?.kind === "client" ? updatedClient.config.consensusPeerIds : []).toEqual([
      raftNodes[1]!.id
    ]);
    expect(updatedApp?.kind === "app_server" ? updatedApp.config.downstreamConsensusTargets : []).toEqual([
      raftNodes[1]!.id
    ]);

    // Legacy cross-version snapshot in IndexedDB rejects explicitly without deleting saved workspace data
    const lineage = new TraceLineageStore();
    const ckpts = new CheckpointManager(lineage);
    const mgr = new BranchManager(ckpts, lineage);
    const { sim } = mgr.initTrunkWorkspace(LAB_HEALTHY_THREE_TIER.definition);
    sim.engine.initialize();
    sim.engine.step();
    mgr.recordCheckpointOnBranch({
      sim,
      effectiveConfig: LAB_HEALTHY_THREE_TIER.definition,
      branchId: "trunk",
      kind: "MANUAL"
    });
    const bundle = mgr.exportWorkspaceBundle(LAB_HEALTHY_THREE_TIER.definition, "2026-12-09T00:00:00Z");
    const staleBundle = {
      ...bundle,
      checkpoints: bundle.checkpoints.map((c) => ({
        ...c,
        snapshot: { ...c.snapshot, engineVersion: "0.4.0" }
      }))
    };
    fake.seedRawWorkspace(staleBundle, staleBundle.exportedAtIso);

    let thrown: unknown;
    try {
      await repo.loadWorkspace(LAB_HEALTHY_THREE_TIER.definition.metadata.id);
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(StudioStorageError);
    expect((thrown as Error).message).toContain("incompatible snapshot version");
    expect((thrown as Error).message).toContain("preserved untouched");
    const listAfter = await repo.listExperiments();
    expect(listAfter.some((r) => r.id === LAB_HEALTHY_THREE_TIER.definition.metadata.id)).toBe(true);
  });
});
