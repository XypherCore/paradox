import { describe, expect, it } from "vitest";
import {
  BranchManager,
  CheckpointManager,
  TraceLineageStore,
  type ExperimentWorkspaceBundleV2
} from "@paradox/branching";
import { LAB_DB_SATURATION_CASCADE, LAB_HEALTHY_THREE_TIER } from "@paradox/labs";
import {
  IndexedDbExperimentRepository,
  PARADOX_IDB_BRANCHES_STORE,
  PARADOX_IDB_CHECKPOINTS_STORE,
  PARADOX_IDB_LEGACY_BRANCHES_STORE,
  PARADOX_IDB_LEGACY_CHECKPOINTS_STORE,
  PARADOX_IDB_LEGACY_SEGMENTS_STORE,
  PARADOX_IDB_SEGMENTS_STORE,
  PARADOX_IDB_STORE,
  PARADOX_IDB_VERSION,
  StudioStorageError,
  decodeScopedStorageKey,
  encodeScopedStorageKey
} from "../src/storage/indexeddb.js";

type StoreMap = Map<IDBValidKey, unknown>;

interface RecoveryFakeOptions {
  readonly dbVersion?: number;
  readonly seedStores?: Readonly<Record<string, readonly { readonly key: IDBValidKey; readonly value: unknown }[]>>;
  readonly keyPaths?: Readonly<Record<string, string>>;
  readonly onTransactionCreated?: (storeNames: readonly string[], mode: IDBTransactionMode) => void;
  readonly throwQuotaOnStore?: string | null;
  readonly abortOnPutStore?: string | null;
  readonly triggerBlocked?: boolean;
}

function createRecoveryFakeIdb(options: RecoveryFakeOptions = {}) {
  let dbVersion = options.dbVersion ?? 3;
  let quotaStore: string | null = options.throwQuotaOnStore ?? null;
  let abortStore: string | null = options.abortOnPutStore ?? null;
  let beforeWriteHook: (() => void) | null = null;
  const txLog: { readonly stores: readonly string[]; readonly mode: IDBTransactionMode }[] = [];

  const stores = new Map<string, StoreMap>();
  const keyPaths = new Map<string, string>([
    [PARADOX_IDB_STORE, "id"],
    [PARADOX_IDB_CHECKPOINTS_STORE, "storageKey"],
    [PARADOX_IDB_BRANCHES_STORE, "storageKey"],
    [PARADOX_IDB_SEGMENTS_STORE, "storageKey"],
    [PARADOX_IDB_LEGACY_CHECKPOINTS_STORE, "checkpointId"],
    [PARADOX_IDB_LEGACY_BRANCHES_STORE, "branchId"],
    [PARADOX_IDB_LEGACY_SEGMENTS_STORE, "segmentId"],
    ...Object.entries(options.keyPaths ?? {})
  ]);

  const existingStoreNames = new Set<string>(
    dbVersion >= 3
      ? [
          PARADOX_IDB_STORE,
          PARADOX_IDB_CHECKPOINTS_STORE,
          PARADOX_IDB_BRANCHES_STORE,
          PARADOX_IDB_SEGMENTS_STORE
        ]
      : []
  );

  for (const [storeName, entries] of Object.entries(options.seedStores ?? {})) {
    existingStoreNames.add(storeName);
    const m: StoreMap = new Map();
    for (const entry of entries) {
      m.set(entry.key, structuredClone(entry.value));
    }
    stores.set(storeName, m);
  }
  for (const name of existingStoreNames) {
    if (!stores.has(name)) stores.set(name, new Map());
  }

  interface TxState {
    aborted: boolean;
    pendingOps: number;
    snapshotStores: Map<string, StoreMap>;
    snapshotNames?: Set<string>;
    snapshotVersion?: number;
    txObj: Record<string, unknown>;
    onAbortRollback?: () => void;
  }

  const cloneStoreMap = (src: StoreMap): StoreMap =>
    new Map<IDBValidKey, unknown>([...src.entries()].map(([k, v]) => [k, structuredClone(v)]));

  const restore = (txState: TxState): void => {
    if (txState.snapshotNames) {
      for (const name of [...stores.keys()]) {
        if (!txState.snapshotStores.has(name)) stores.delete(name);
      }
    }
    for (const [name, prev] of txState.snapshotStores.entries()) {
      stores.set(name, prev);
    }
    if (txState.snapshotNames) {
      existingStoreNames.clear();
      for (const name of txState.snapshotNames) existingStoreNames.add(name);
    }
    if (txState.snapshotVersion !== undefined) {
      dbVersion = txState.snapshotVersion;
    }
    txState.onAbortRollback?.();
  };

  const makeRequest = <T>(
    exec: () => T,
    txState: TxState,
    storeName?: string,
    isPut = false
  ): IDBRequest<T> => {
    const req: Record<string, unknown> = {
      result: undefined,
      error: null,
      onsuccess: null,
      onerror: null
    };
    txState.pendingOps += 1;
    queueMicrotask(() => {
      if (txState.aborted) return;
      if (isPut && storeName && (quotaStore === storeName || abortStore === storeName)) {
        req.error =
          quotaStore === storeName
            ? { name: "QuotaExceededError", message: "Simulated quota exhaustion" }
            : { name: "AbortError", message: "Simulated interrupted write" };
        txState.pendingOps -= 1;
        txState.txObj.error = req.error;
        txState.aborted = true;
        restore(txState);
        (req.onerror as (() => void) | null)?.();
        queueMicrotask(() => {
          (txState.txObj.onabort as (() => void) | null)?.();
        });
        return;
      }
      if (isPut && beforeWriteHook) {
        const hook = beforeWriteHook;
        beforeWriteHook = null;
        hook();
      }
      req.result = exec();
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
    return req as unknown as IDBRequest<T>;
  };

  const makeStoreApi = (storeName: string, txState: TxState) => {
    const getMap = (): StoreMap => {
      let m = stores.get(storeName);
      if (!m) {
        m = new Map();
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
            const keys: IDBValidKey[] = [];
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
            const out: unknown[] = [];
            for (const v of getMap().values()) {
              if (v && typeof v === "object" && (v as { experimentId?: unknown }).experimentId === expId) {
                out.push(structuredClone(v));
              }
            }
            return out;
          }, txState)
      }),
      put: (value: unknown, explicitKey?: IDBValidKey) =>
        makeRequest(
          () => {
            const kp = keyPaths.get(storeName) ?? "id";
            const key =
              explicitKey ??
              (value && typeof value === "object" && kp in value
                ? ((value as Record<string, unknown>)[kp] as IDBValidKey)
                : String(value));
            getMap().set(key, structuredClone(value));
            return key;
          },
          txState,
          storeName,
          true
        ),
      get: (key: IDBValidKey) => makeRequest(() => structuredClone(getMap().get(key)), txState),
      getAll: () => makeRequest(() => [...getMap().values()].map((v) => structuredClone(v)), txState),
      delete: (key: IDBValidKey) =>
        makeRequest(() => {
          getMap().delete(key);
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
      const openReq: Record<string, unknown> = {
        result: null,
        error: null,
        transaction: null,
        onupgradeneeded: null,
        onblocked: null,
        onsuccess: null,
        onerror: null
      };

      const db: Record<string, unknown> = {
        objectStoreNames: {
          contains: (name: string) => existingStoreNames.has(name)
        },
        createObjectStore: (name: string, opts?: { keyPath?: string }) => {
          existingStoreNames.add(name);
          if (!stores.has(name)) stores.set(name, new Map());
          if (opts?.keyPath) keyPaths.set(name, opts.keyPath);
          return makeStoreApi(name, upgradeTxState!);
        },
        deleteObjectStore: (name: string) => {
          existingStoreNames.delete(name);
          stores.delete(name);
        },
        close: () => undefined,
        onversionchange: null,
        transaction: (storeNames: string | string[], mode: IDBTransactionMode = "readonly") => {
          const names = Array.isArray(storeNames) ? storeNames : [storeNames];
          txLog.push({ stores: names, mode });
          options.onTransactionCreated?.(names, mode);
          const snap = new Map<string, StoreMap>();
          for (const n of names) {
            snap.set(n, cloneStoreMap(stores.get(n) ?? new Map<IDBValidKey, unknown>()));
          }
          const txObj: Record<string, unknown> = {
            error: null,
            oncomplete: null,
            onerror: null,
            onabort: null,
            abort: () => {
              if (txState.aborted) return;
              txState.aborted = true;
              restore(txState);
              queueMicrotask(() => {
                (txObj.onabort as (() => void) | null)?.();
              });
            }
          };
          const txState: TxState = {
            aborted: false,
            pendingOps: 0,
            snapshotStores: snap,
            txObj
          };
          txObj.objectStore = (storeName: string) => makeStoreApi(storeName, txState);
          return txObj as unknown as IDBTransaction;
        }
      };

      openReq.result = db;
      queueMicrotask(() => {
        if (options.triggerBlocked) {
          (openReq.onblocked as (() => void) | null)?.();
          return;
        }
        if (requestedVersion > dbVersion) {
          const snapStores = new Map<string, StoreMap>();
          for (const [n, m] of stores.entries()) snapStores.set(n, cloneStoreMap(m));
          const upgradeTxObj: Record<string, unknown> = {
            error: null,
            oncomplete: null,
            onerror: null,
            onabort: null,
            abort: () => {
              if (!upgradeTxState || upgradeTxState.aborted) return;
              upgradeTxState.aborted = true;
              restore(upgradeTxState);
              openReq.error = upgradeTxObj.error ?? { name: "AbortError", message: "Upgrade aborted" };
              queueMicrotask(() => {
                (upgradeTxObj.onabort as (() => void) | null)?.();
                (openReq.onerror as (() => void) | null)?.();
              });
            }
          };
          upgradeTxState = {
            aborted: false,
            pendingOps: 0,
            snapshotStores: snapStores,
            snapshotNames: new Set(existingStoreNames),
            snapshotVersion: dbVersion,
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
    txLog,
    getDbVersion: () => dbVersion,
    getStoreNames: () => [...existingStoreNames].sort(),
    getRawEntries: (storeName: string) => [...(stores.get(storeName)?.entries() ?? [])],
    setRawEntry: (storeName: string, key: IDBValidKey, value: unknown) => {
      existingStoreNames.add(storeName);
      if (!stores.has(storeName)) stores.set(storeName, new Map());
      stores.get(storeName)!.set(key, structuredClone(value));
    },
    setBeforeWriteHook: (fn: (() => void) | null) => {
      beforeWriteHook = fn;
    },
    setThrowQuotaOnStore: (s: string | null) => {
      quotaStore = s;
    },
    setAbortOnPutStore: (s: string | null) => {
      abortStore = s;
    }
  };
}

function makeValidBundle(expIdOverride?: string): ExperimentWorkspaceBundleV2 {
  const base = structuredClone(LAB_DB_SATURATION_CASCADE.definition);
  const exp = expIdOverride
    ? { ...base, metadata: { ...base.metadata, id: expIdOverride } }
    : base;
  const lineage = new TraceLineageStore();
  const ckpts = new CheckpointManager(lineage);
  const mgr = new BranchManager(ckpts, lineage);
  const { sim } = mgr.initTrunkWorkspace(exp);
  sim.engine.initialize();
  for (let i = 0; i < 6; i += 1) sim.engine.step();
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
  return mgr.exportWorkspaceBundle(exp, "2026-12-29T00:00:00.000Z");
}

function seedRawBundle(fake: ReturnType<typeof createRecoveryFakeIdb>, bundle: ExperimentWorkspaceBundleV2): void {
  const expId = bundle.baseExperiment.metadata.id;
  fake.setRawEntry(PARADOX_IDB_STORE, expId, {
    id: expId,
    name: bundle.baseExperiment.metadata.name,
    schemaVersion: bundle.baseExperiment.schemaVersion,
    updatedAtIso: bundle.exportedAtIso,
    byteSize: 2048,
    definition: bundle.baseExperiment,
    hasWorkspaceTree: true,
    branchCount: bundle.branches.length,
    checkpointCount: bundle.checkpoints.length
  });
  for (const c of bundle.checkpoints) {
    const storageKey = encodeScopedStorageKey(c.experimentId, c.checkpointId);
    fake.setRawEntry(PARADOX_IDB_CHECKPOINTS_STORE, storageKey, { ...c, storageKey });
  }
  for (const b of bundle.branches) {
    const storageKey = encodeScopedStorageKey(b.experimentId, b.branchId);
    fake.setRawEntry(PARADOX_IDB_BRANCHES_STORE, storageKey, { ...b, storageKey });
  }
  for (const s of bundle.traceSegments) {
    const storageKey = encodeScopedStorageKey(s.experimentId, s.segmentId);
    fake.setRawEntry(PARADOX_IDB_SEGMENTS_STORE, storageKey, { ...s, storageKey });
  }
}

describe("P8.3 IndexedDB v3 Persistence, Atomicity & Recovery", () => {
  it("keeps IndexedDB schema strictly at v3 (no v4 migration)", () => {
    expect(PARADOX_IDB_VERSION).toBe(3);
  });

  it("H-05: rejects empty experimentId, empty entityId, leading zeros, and malformed scoped keys", () => {
    expect(decodeScopedStorageKey("0::x")).toBeNull();
    expect(decodeScopedStorageKey("00::x")).toBeNull();
    expect(decodeScopedStorageKey("01:a:b")).toBeNull();
    expect(decodeScopedStorageKey("1:a:")).toBeNull();
    expect(decodeScopedStorageKey("-1:a:b")).toBeNull();
    expect(decodeScopedStorageKey("+1:a:b")).toBeNull();
    expect(decodeScopedStorageKey("3:ab:c")).toBeNull();
    expect(decodeScopedStorageKey("9999999999999999999999:a:b")).toBeNull();
    expect(decodeScopedStorageKey("missing-colon")).toBeNull();

    expect(decodeScopedStorageKey(encodeScopedStorageKey("a", "b:c"))).toEqual({
      experimentId: "a",
      entityId: "b:c"
    });
    expect(decodeScopedStorageKey(encodeScopedStorageKey("a:b", "c"))).toEqual({
      experimentId: "a:b",
      entityId: "c"
    });
  });

  it("H-06: saveExperiment checks existing workspace/corrupt state inside ONE readwrite transaction (no TOCTOU)", async () => {
    const exp = LAB_HEALTHY_THREE_TIER.definition;
    const fake = createRecoveryFakeIdb();
    const repo = new IndexedDbExperimentRepository(fake.factory);

    await repo.saveExperiment(exp);
    expect(fake.txLog).toHaveLength(1);
    expect(fake.txLog[0]?.mode).toBe("readwrite");

    // Simulate concurrent tab upgrading the row into a workspace tree before write completes
    fake.setBeforeWriteHook(() => {
      fake.setRawEntry(PARADOX_IDB_STORE, exp.metadata.id, {
        id: exp.metadata.id,
        name: exp.metadata.name,
        schemaVersion: exp.schemaVersion,
        updatedAtIso: "2026-12-29T00:00:00.000Z",
        byteSize: 100,
        definition: exp,
        hasWorkspaceTree: true,
        branchCount: 2,
        checkpointCount: 1
      });
    });

    // Fresh transaction after seeding a workspace row must refuse flat overwrite in a single readwrite tx
    fake.txLog.length = 0;
    const wsFake = createRecoveryFakeIdb({
      seedStores: {
        [PARADOX_IDB_STORE]: [
          {
            key: exp.metadata.id,
            value: {
              id: exp.metadata.id,
              name: exp.metadata.name,
              schemaVersion: exp.schemaVersion,
              updatedAtIso: "2026-12-29T00:00:00.000Z",
              byteSize: 100,
              definition: exp,
              hasWorkspaceTree: true,
              branchCount: 2,
              checkpointCount: 1
            }
          }
        ]
      }
    });
    const wsRepo = new IndexedDbExperimentRepository(wsFake.factory);
    await expect(wsRepo.saveExperiment(exp)).rejects.toSatisfy(
      (err: unknown) => err instanceof StudioStorageError && err.code === "INVALID_EXPERIMENT"
    );
    expect(wsFake.txLog).toHaveLength(1);
    expect(wsFake.txLog[0]?.mode).toBe("readwrite");

    // Corrupt row must also not be silently overwritten by flat saveExperiment()
    const corruptFake = createRecoveryFakeIdb({
      seedStores: {
        [PARADOX_IDB_STORE]: [{ key: exp.metadata.id, value: "corrupt-payload" }]
      }
    });
    const corruptRepo = new IndexedDbExperimentRepository(corruptFake.factory);
    await expect(corruptRepo.saveExperiment(exp)).rejects.toSatisfy(
      (err: unknown) => err instanceof StudioStorageError && err.code === "INVALID_EXPERIMENT"
    );
    expect(corruptFake.getRawEntries(PARADOX_IDB_STORE)[0]?.[1]).toBe("corrupt-payload");
  });

  it("H-07: listExperiments surfaces non-object, null, missing-definition, mismatched-key, and numeric-key rows using actual IDB primary keys", async () => {
    const validExp = LAB_HEALTHY_THREE_TIER.definition;
    const fake = createRecoveryFakeIdb({
      seedStores: {
        [PARADOX_IDB_STORE]: [
          { key: "corrupt-str", value: "raw-corrupt-string" },
          { key: "corrupt-null", value: null },
          { key: "missing-def", value: { id: "missing-def", name: "No Def Row" } },
          {
            key: "outer-key",
            value: {
              id: "inner-id",
              name: "Mismatched Key",
              schemaVersion: validExp.schemaVersion,
              updatedAtIso: "2026-12-29T00:00:00.000Z",
              byteSize: 10,
              definition: validExp
            }
          },
          { key: 42, value: { name: "Numeric Key" } },
          { key: "corrupt-parent", value: { id: "corrupt-parent", name: "Corrupt Parent" } }
        ],
        [PARADOX_IDB_CHECKPOINTS_STORE]: [
          {
            key: encodeScopedStorageKey("corrupt-parent", "cp-1"),
            value: {
              storageKey: encodeScopedStorageKey("corrupt-parent", "cp-1"),
              experimentId: "corrupt-parent",
              checkpointId: "cp-1"
            }
          },
          {
            key: encodeScopedStorageKey("truly-deleted", "cp-orphan"),
            value: {
              storageKey: encodeScopedStorageKey("truly-deleted", "cp-orphan"),
              experimentId: "truly-deleted",
              checkpointId: "cp-orphan"
            }
          }
        ]
      }
    });
    const repo = new IndexedDbExperimentRepository(fake.factory);
    const list = await repo.listExperiments();

    for (const expectedId of ["corrupt-str", "corrupt-null", "missing-def", "outer-key", "42", "corrupt-parent"]) {
      const row = list.find((r) => r.id === expectedId);
      expect(row, `expected corrupt row ${expectedId} to be visible`).toBeDefined();
      expect(row?.invalid).toBe(true);
      expect(row?.invalidReason?.length).toBeGreaterThan(0);
    }
    expect(list.find((r) => r.id === "corrupt-str")?.definition).toBeNull();
    expect(list.find((r) => r.id === "missing-def")?.definition).toBeNull();

    // Raw export preserves non-object corrupt record verbatim
    const rawStr = await repo.exportRawWorkspaceJson("corrupt-str");
    expect(rawStr).not.toBeNull();
    expect((JSON.parse(rawStr!) as { record: unknown }).record).toBe("raw-corrupt-string");

    // Orphan cleanup must preserve children of corrupt-parent and only delete truly-deleted
    const purged = await repo.purgeOrphanedWorkspaceRecords();
    expect(purged).toBe(1);
    const remainingCkpts = fake.getRawEntries(PARADOX_IDB_CHECKPOINTS_STORE);
    expect(remainingCkpts).toHaveLength(1);
    expect((remainingCkpts[0]?.[1] as { experimentId: string }).experimentId).toBe("corrupt-parent");
  });

  it("H-08: saveWorkspace rejects cycles, missing refs, duplicates, corrupt digests, and incompatible snapshots atomically", async () => {
    const valid = makeValidBundle();
    const fake = createRecoveryFakeIdb();
    const repo = new IndexedDbExperimentRepository(fake.factory);
    await repo.saveWorkspace(valid, valid.exportedAtIso);
    const beforeCount = fake.getRawEntries(PARADOX_IDB_CHECKPOINTS_STORE).length;

    // 1. Cycle in parentBranchId
    const b0 = valid.branches[0]!;
    const b1 = valid.branches[1]!;
    const cyclicBundle: ExperimentWorkspaceBundleV2 = {
      ...valid,
      branches: [
        { ...b0, parentBranchId: b1.branchId },
        { ...b1, parentBranchId: b0.branchId }
      ]
    };
    await expect(repo.saveWorkspace(cyclicBundle)).rejects.toSatisfy(
      (err: unknown) => err instanceof StudioStorageError && err.code === "INVALID_EXPERIMENT"
    );

    // 2. Missing forkCheckpointId
    const missingCkptBundle: ExperimentWorkspaceBundleV2 = {
      ...valid,
      branches: [b0, { ...b1, forkCheckpointId: "nonexistent-ckpt" }]
    };
    await expect(repo.saveWorkspace(missingCkptBundle)).rejects.toSatisfy(
      (err: unknown) => err instanceof StudioStorageError && err.code === "INVALID_EXPERIMENT"
    );

    // 3. Missing trace segment
    const missingSegBundle: ExperimentWorkspaceBundleV2 = {
      ...valid,
      branches: [{ ...b0, branchTraceSegmentIds: ["nonexistent-seg"] }, b1]
    };
    await expect(repo.saveWorkspace(missingSegBundle)).rejects.toSatisfy(
      (err: unknown) => err instanceof StudioStorageError && err.code === "INVALID_EXPERIMENT"
    );

    // 4. Duplicate checkpointId
    const dupCkptBundle: ExperimentWorkspaceBundleV2 = {
      ...valid,
      checkpoints: [valid.checkpoints[0]!, valid.checkpoints[0]!]
    };
    await expect(repo.saveWorkspace(dupCkptBundle)).rejects.toSatisfy(
      (err: unknown) => err instanceof StudioStorageError && err.code === "INVALID_EXPERIMENT"
    );

    // 5. Corrupted checkpoint SHA-256 digest
    const tamperedBundle: ExperimentWorkspaceBundleV2 = {
      ...valid,
      checkpoints: [
        {
          ...valid.checkpoints[0]!,
          snapshot: {
            ...valid.checkpoints[0]!.snapshot,
            kernelSnapshot: {
              ...valid.checkpoints[0]!.snapshot.kernelSnapshot,
              eventsProcessed: 999_999
            }
          }
        },
        ...valid.checkpoints.slice(1)
      ]
    };
    await expect(repo.saveWorkspace(tamperedBundle)).rejects.toSatisfy(
      (err: unknown) => err instanceof StudioStorageError && err.code === "INVALID_EXPERIMENT"
    );

    // 6. Incompatible snapshot version
    const staleVersionBundle: ExperimentWorkspaceBundleV2 = {
      ...valid,
      checkpoints: valid.checkpoints.map((c) => ({
        ...c,
        snapshot: { ...c.snapshot, engineVersion: "0.7.0" }
      }))
    };
    await expect(repo.saveWorkspace(staleVersionBundle)).rejects.toSatisfy(
      (err: unknown) => err instanceof StudioStorageError && err.code === "INVALID_EXPERIMENT"
    );

    // Existing valid persisted workspace remains completely untouched
    expect(fake.getRawEntries(PARADOX_IDB_CHECKPOINTS_STORE)).toHaveLength(beforeCount);
    const reloaded = await repo.loadWorkspace(valid.baseExperiment.metadata.id);
    expect(reloaded?.bundle?.branches).toHaveLength(2);
  }, 20_000);

  it("R-02: malformed legacy v2 rows abort and roll back upgrade instead of being silently dropped before deleteObjectStore", async () => {
    const valid = makeValidBundle();
    const fake = createRecoveryFakeIdb({
      dbVersion: 2,
      seedStores: {
        [PARADOX_IDB_STORE]: [
          {
            key: valid.baseExperiment.metadata.id,
            value: {
              id: valid.baseExperiment.metadata.id,
              name: valid.baseExperiment.metadata.name,
              schemaVersion: valid.baseExperiment.schemaVersion,
              updatedAtIso: valid.exportedAtIso,
              byteSize: 1024,
              definition: valid.baseExperiment
            }
          }
        ],
        [PARADOX_IDB_LEGACY_CHECKPOINTS_STORE]: [
          { key: valid.checkpoints[0]!.checkpointId, value: valid.checkpoints[0]! },
          { key: "bad-legacy-row", value: { checkpointId: "bad-legacy-row", experimentId: "" } }
        ],
        [PARADOX_IDB_LEGACY_BRANCHES_STORE]: valid.branches.map((b) => ({ key: b.branchId, value: b })),
        [PARADOX_IDB_LEGACY_SEGMENTS_STORE]: valid.traceSegments.map((s) => ({ key: s.segmentId, value: s }))
      }
    });

    const repo = new IndexedDbExperimentRepository(fake.factory);
    await expect(repo.listExperiments()).rejects.toSatisfy(
      (err: unknown) => err instanceof StudioStorageError && err.code === "INVALID_EXPERIMENT"
    );

    // Upgrade rolled back to v2 and ALL legacy stores and rows survived untouched
    expect(fake.getDbVersion()).toBe(2);
    expect(fake.getStoreNames()).toContain(PARADOX_IDB_LEGACY_CHECKPOINTS_STORE);
    expect(fake.getStoreNames()).toContain(PARADOX_IDB_LEGACY_BRANCHES_STORE);
    expect(fake.getStoreNames()).toContain(PARADOX_IDB_LEGACY_SEGMENTS_STORE);
    expect(fake.getRawEntries(PARADOX_IDB_LEGACY_CHECKPOINTS_STORE)).toHaveLength(2);
  });

  it("verifies recovery runbook matrix: 0.7.0 snapshot preservation, def-only recovery, delimiter isolation, quota/abort rollback, and blocked tab error", async () => {
    const bundleA = makeValidBundle("exp:alpha");
    const bundleB = makeValidBundle("exp");
    const stale070: ExperimentWorkspaceBundleV2 = {
      ...bundleA,
      checkpoints: bundleA.checkpoints.map((c) => ({
        ...c,
        snapshot: { ...c.snapshot, engineVersion: "0.7.0" }
      }))
    };

    const fake = createRecoveryFakeIdb();
    seedRawBundle(fake, stale070);
    seedRawBundle(fake, bundleB);
    const repo = new IndexedDbExperimentRepository(fake.factory);

    // Incompatible 0.7.0 snapshot fails cleanly without modifying either workspace
    await expect(repo.loadWorkspace("exp:alpha")).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof StudioStorageError &&
        err.message.includes("incompatible snapshot version") &&
        err.message.includes("preserved untouched")
    );
    // Raw backup preserves historical 0.7.0 snapshot
    const raw = await repo.exportRawWorkspaceJson("exp:alpha");
    expect(raw).toContain('"engineVersion": "0.7.0"');
    // Definition-only recovery loads cleanly without altering historical workspace
    const defOnly = await repo.loadExperimentDefinitionOnly("exp:alpha");
    expect(defOnly?.metadata.id).toBe("exp:alpha");
    // Duplicating under a new ID saves cleanly alongside preserved historical workspace
    const copyDef = { ...defOnly!, metadata: { ...defOnly!.metadata, id: "exp-alpha-recovered" } };
    await repo.saveExperiment(copyDef);
    expect((await repo.loadWorkspace("exp-alpha-recovered"))?.record.id).toBe("exp-alpha-recovered");
    // Delimiter sibling "exp" remains isolated and restorable
    expect((await repo.loadWorkspace("exp"))?.bundle?.baseExperiment.metadata.id).toBe("exp");

    // Quota exhaustion and interrupted write both roll back atomically
    fake.setThrowQuotaOnStore(PARADOX_IDB_CHECKPOINTS_STORE);
    await expect(repo.saveWorkspace(bundleB)).rejects.toSatisfy(
      (err: unknown) => err instanceof StudioStorageError && err.code === "QUOTA_EXCEEDED"
    );
    fake.setThrowQuotaOnStore(null);
    fake.setAbortOnPutStore(PARADOX_IDB_BRANCHES_STORE);
    await expect(repo.saveWorkspace(bundleB)).rejects.toSatisfy(
      (err: unknown) => err instanceof StudioStorageError && err.code === "STORAGE_IO_ERROR"
    );
    fake.setAbortOnPutStore(null);
    expect((await repo.loadWorkspace("exp"))?.bundle?.branches).toHaveLength(2);

    // Blocked concurrent tab upgrade reports actionable error
    const blockedFake = createRecoveryFakeIdb({ triggerBlocked: true });
    const blockedRepo = new IndexedDbExperimentRepository(blockedFake.factory);
    await expect(blockedRepo.listExperiments()).rejects.toSatisfy(
      (err: unknown) => err instanceof StudioStorageError && err.message.includes("Close other tabs")
    );
  }, 20_000);
});
