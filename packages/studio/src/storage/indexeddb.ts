import {
  BranchManager,
  CheckpointManager,
  TraceLineageStore,
  type BranchMutationRecord,
  type CheckpointRecord,
  type ExperimentBranch,
  type ExperimentWorkspaceBundleV2,
  type TraceSegmentRecord
} from "@paradox/branching";
import {
  MAX_IMPORT_BYTES,
  serializeExperiment,
  utf8ByteLength,
  validateExperiment,
  type ExperimentDefinitionV1
} from "@paradox/schema";

export const PARADOX_IDB_NAME = "paradox-studio-db" as const;
export const PARADOX_IDB_VERSION = 3 as const;
export const PARADOX_IDB_STORE = "experiments" as const;
export const PARADOX_IDB_CHECKPOINTS_STORE = "checkpoints_v3" as const;
export const PARADOX_IDB_BRANCHES_STORE = "branches_v3" as const;
export const PARADOX_IDB_SEGMENTS_STORE = "traceSegments_v3" as const;
export const PARADOX_IDB_LEGACY_CHECKPOINTS_STORE = "checkpoints" as const;
export const PARADOX_IDB_LEGACY_BRANCHES_STORE = "branches" as const;
export const PARADOX_IDB_LEGACY_SEGMENTS_STORE = "traceSegments" as const;

/**
 * Bijective length-prefixed scoped key encoding preventing cross-experiment collisions even with delimiters in IDs.
 */
export function encodeScopedStorageKey(experimentId: string, entityId: string): string {
  if (experimentId.length === 0 || entityId.length === 0) {
    throw new StudioStorageError("INVALID_EXPERIMENT", "Scoped storage key requires non-empty experimentId and entityId");
  }
  return `${String(experimentId.length)}:${experimentId}:${entityId}`;
}

export function decodeScopedStorageKey(
  storageKey: string
): { readonly experimentId: string; readonly entityId: string } | null {
  const firstColon = storageKey.indexOf(":");
  if (firstColon <= 0) return null;
  const lenText = storageKey.slice(0, firstColon);
  if (!/^\d+$/.test(lenText)) return null;
  const expLen = Number(lenText);
  const expStart = firstColon + 1;
  const expEnd = expStart + expLen;
  if (!Number.isSafeInteger(expLen) || expEnd >= storageKey.length || storageKey[expEnd] !== ":") {
    return null;
  }
  return {
    experimentId: storageKey.slice(expStart, expEnd),
    entityId: storageKey.slice(expEnd + 1)
  };
}

function stripStorageKey<T>(row: T): T {
  if (!row || typeof row !== "object" || Array.isArray(row)) {
    return row;
  }
  const rec = row as Record<string, unknown>;
  if (!("storageKey" in rec)) {
    return row;
  }
  const { storageKey: _omitted, ...rest } = rec;
  return rest as T;
}

export interface SavedExperimentRecord {
  readonly id: string;
  readonly name: string;
  readonly schemaVersion: string;
  readonly updatedAtIso: string;
  readonly byteSize: number;
  readonly definition: ExperimentDefinitionV1;
  readonly hasWorkspaceTree?: boolean;
  readonly branchCount?: number;
  readonly checkpointCount?: number;
  readonly invalid?: boolean;
  readonly invalidReason?: string;
}

export interface StorageQuotaInfo {
  readonly supported: boolean;
  readonly usageBytes: number | null;
  readonly quotaBytes: number | null;
}

export class StudioStorageError extends Error {
  public readonly code: "STORAGE_UNAVAILABLE" | "QUOTA_EXCEEDED" | "INVALID_EXPERIMENT" | "STORAGE_IO_ERROR";

  public constructor(
    code: "STORAGE_UNAVAILABLE" | "QUOTA_EXCEEDED" | "INVALID_EXPERIMENT" | "STORAGE_IO_ERROR",
    message: string
  ) {
    super(message);
    this.name = "StudioStorageError";
    this.code = code;
  }
}

function isQuotaError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const name = "name" in err ? String(err.name) : "";
  return name === "QuotaExceededError" || name === "NS_ERROR_DOM_QUOTA_REACHED";
}

function mapTxError(err: unknown, fallbackMessage: string): StudioStorageError {
  if (isQuotaError(err)) {
    return new StudioStorageError(
      "QUOTA_EXCEEDED",
      "Browser local storage quota exceeded. Delete unused experiments or reduce workspace size."
    );
  }
  const msg = err && typeof err === "object" && "message" in err ? String(err.message) : fallbackMessage;
  return new StudioStorageError("STORAGE_IO_ERROR", msg);
}

function resolveIndexedDb(customFactory?: IDBFactory): IDBFactory {
  if (customFactory) {
    return customFactory;
  }
  if (typeof globalThis !== "undefined" && "indexedDB" in globalThis && globalThis.indexedDB) {
    return globalThis.indexedDB;
  }
  throw new StudioStorageError("STORAGE_UNAVAILABLE", "IndexedDB is unavailable in this environment");
}

function ensureStoreWithExperimentIndex(
  db: IDBDatabase,
  tx: IDBTransaction | null,
  name: string,
  keyPath: string,
  extraIndexes: readonly { readonly name: string; readonly keyPath: string }[] = []
): void {
  const store = db.objectStoreNames.contains(name)
    ? tx?.objectStore(name)
    : db.createObjectStore(name, { keyPath });
  if (!store) return;

  if (!store.indexNames.contains("by_experiment")) {
    store.createIndex("by_experiment", "experimentId", { unique: false });
  }
  for (const idx of extraIndexes) {
    if (!store.indexNames.contains(idx.name)) {
      store.createIndex(idx.name, idx.keyPath, { unique: false });
    }
  }
}

function openDatabase(factory: IDBFactory): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    let upgradeError: StudioStorageError | null = null;
    const request = factory.open(PARADOX_IDB_NAME, PARADOX_IDB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      const tx = request.transaction;

      const abortUpgrade = (err: StudioStorageError): void => {
        if (!upgradeError) {
          upgradeError = err;
        }
        try {
          tx?.abort();
        } catch {
          // already aborted
        }
      };

      if (!db.objectStoreNames.contains(PARADOX_IDB_STORE)) {
        db.createObjectStore(PARADOX_IDB_STORE, { keyPath: "id" });
      }
      ensureStoreWithExperimentIndex(db, tx, PARADOX_IDB_CHECKPOINTS_STORE, "storageKey", [
        { name: "by_branch", keyPath: "branchId" }
      ]);
      ensureStoreWithExperimentIndex(db, tx, PARADOX_IDB_BRANCHES_STORE, "storageKey");
      ensureStoreWithExperimentIndex(db, tx, PARADOX_IDB_SEGMENTS_STORE, "storageKey");

      if (!tx) return;

      const legacyMappings = [
        {
          legacyStore: PARADOX_IDB_LEGACY_CHECKPOINTS_STORE,
          targetStore: PARADOX_IDB_CHECKPOINTS_STORE,
          entityField: "checkpointId"
        },
        {
          legacyStore: PARADOX_IDB_LEGACY_BRANCHES_STORE,
          targetStore: PARADOX_IDB_BRANCHES_STORE,
          entityField: "branchId"
        },
        {
          legacyStore: PARADOX_IDB_LEGACY_SEGMENTS_STORE,
          targetStore: PARADOX_IDB_SEGMENTS_STORE,
          entityField: "segmentId"
        }
      ] as const;

      const presentMappings = legacyMappings.filter((m) => db.objectStoreNames.contains(m.legacyStore));
      const scanExperiments = db.objectStoreNames.contains(PARADOX_IDB_STORE);

      let pendingExpScan = scanExperiments ? 1 : 0;
      let pendingExpPuts = 0;
      let storesRemainingToScan = presentMappings.length;
      let pendingPuts = 0;

      const maybeRemoveLegacyStores = (): void => {
        if (
          upgradeError !== null ||
          pendingExpScan > 0 ||
          pendingExpPuts > 0 ||
          storesRemainingToScan > 0 ||
          pendingPuts > 0
        ) {
          return;
        }
        if (typeof db.deleteObjectStore === "function") {
          for (const m of presentMappings) {
            if (db.objectStoreNames.contains(m.legacyStore)) {
              db.deleteObjectStore(m.legacyStore);
            }
          }
        }
      };

      // Backfill mis-labeled schemaVersion metadata in existing experiments while leaving definitions untouched.
      if (scanExperiments) {
        const expStore = tx.objectStore(PARADOX_IDB_STORE);
        const expReq = expStore.getAll() as IDBRequest<unknown[]>;
        expReq.onerror = () => {
          pendingExpScan -= 1;
          abortUpgrade(mapTxError(expReq.error, "Failed scanning experiments during IndexedDB v3 upgrade"));
        };
        expReq.onsuccess = () => {
          pendingExpScan -= 1;
          for (const raw of expReq.result) {
            if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
            const rec = raw as Record<string, unknown>;
            const def = rec.definition;
            if (!def || typeof def !== "object" || Array.isArray(def)) continue;
            const defSchema = (def as { schemaVersion?: unknown }).schemaVersion;
            if (typeof defSchema === "string" && defSchema.length > 0 && rec.schemaVersion !== defSchema) {
              pendingExpPuts += 1;
              const putReq = expStore.put({ ...rec, schemaVersion: defSchema });
              putReq.onerror = () => {
                pendingExpPuts -= 1;
                abortUpgrade(mapTxError(putReq.error, "Failed updating experiment schemaVersion during v3 upgrade"));
              };
              putReq.onsuccess = () => {
                pendingExpPuts -= 1;
                maybeRemoveLegacyStores();
              };
            }
          }
          maybeRemoveLegacyStores();
        };
      }

      if (presentMappings.length > 0) {
        for (const mapping of presentMappings) {
          const src = tx.objectStore(mapping.legacyStore);
          const dst = tx.objectStore(mapping.targetStore);
          const readReq = src.getAll() as IDBRequest<unknown[]>;
          readReq.onerror = () => {
            storesRemainingToScan -= 1;
            abortUpgrade(mapTxError(readReq.error, `Failed reading legacy store ${mapping.legacyStore}`));
          };
          readReq.onsuccess = () => {
            storesRemainingToScan -= 1;
            for (const raw of readReq.result) {
              if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
              const rec = raw as Record<string, unknown>;
              const expId = rec.experimentId;
              const entityId = rec[mapping.entityField];
              if (
                typeof expId !== "string" ||
                expId.length === 0 ||
                typeof entityId !== "string" ||
                entityId.length === 0
              ) {
                continue;
              }
              pendingPuts += 1;
              try {
                const scopedRow = {
                  ...rec,
                  storageKey: encodeScopedStorageKey(expId, entityId)
                };
                const putReq = dst.put(scopedRow);
                putReq.onerror = () => {
                  pendingPuts -= 1;
                  abortUpgrade(mapTxError(putReq.error, `Failed migrating record into ${mapping.targetStore}`));
                };
                putReq.onsuccess = () => {
                  pendingPuts -= 1;
                  maybeRemoveLegacyStores();
                };
              } catch (err) {
                pendingPuts -= 1;
                abortUpgrade(
                  err instanceof StudioStorageError
                    ? err
                    : mapTxError(err, `Failed migrating record into ${mapping.targetStore}`)
                );
                return;
              }
            }
            maybeRemoveLegacyStores();
          };
        }
      }
    };
    request.onblocked = () => {
      reject(
        new StudioStorageError(
          "STORAGE_IO_ERROR",
          "Database upgrade blocked by another open PARADOX Studio tab. Close other tabs and retry."
        )
      );
    };
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => {
        db.close();
      };
      resolve(db);
    };
    request.onerror = () => {
      if (upgradeError) {
        reject(upgradeError);
        return;
      }
      const msg = request.error?.message ?? "Failed to open IndexedDB database";
      reject(new StudioStorageError("STORAGE_IO_ERROR", msg));
    };
  });
}

function runSingleStoreTransaction<T>(
  db: IDBDatabase,
  storeName: string,
  mode: IDBTransactionMode,
  exec: (store: IDBObjectStore) => IDBRequest<T>
): Promise<T> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, mode);
    const store = tx.objectStore(storeName);
    const req = exec(store);

    let resultValue: T;
    let hasResult = false;
    let settled = false;

    const fail = (err: StudioStorageError): void => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    req.onsuccess = () => {
      resultValue = req.result;
      hasResult = true;
    };
    req.onerror = () => {
      fail(mapTxError(req.error, "IndexedDB request failed"));
    };
    tx.oncomplete = () => {
      if (settled) return;
      settled = true;
      resolve(resultValue);
    };
    tx.onerror = () => {
      if (!hasResult) fail(mapTxError(tx.error, "IndexedDB transaction failed"));
    };
    tx.onabort = () => {
      fail(mapTxError(tx.error, "IndexedDB transaction aborted"));
    };
  });
}

function existingWorkspaceStoreNames(db: IDBDatabase): string[] {
  const stores: string[] = [];
  if (db.objectStoreNames.contains(PARADOX_IDB_STORE)) stores.push(PARADOX_IDB_STORE);
  if (db.objectStoreNames.contains(PARADOX_IDB_CHECKPOINTS_STORE)) stores.push(PARADOX_IDB_CHECKPOINTS_STORE);
  if (db.objectStoreNames.contains(PARADOX_IDB_BRANCHES_STORE)) stores.push(PARADOX_IDB_BRANCHES_STORE);
  if (db.objectStoreNames.contains(PARADOX_IDB_SEGMENTS_STORE)) stores.push(PARADOX_IDB_SEGMENTS_STORE);
  return stores;
}

/**
 * Deletes matching rows inside the same active synchronous IDBTransaction callback turn,
 * then runs `onCleared()` synchronously so the browser keeps the transaction alive cleanly.
 */
function replaceExperimentRowsInStoreSync(
  store: IDBObjectStore,
  experimentId: string,
  keyExtractor: (row: unknown) => string | undefined,
  nextRows: readonly unknown[],
  onFail: (err: StudioStorageError) => void
): void {
  const readReq = store.indexNames.contains("by_experiment")
    ? store.index("by_experiment").getAllKeys(experimentId)
    : store.getAll();

  readReq.onerror = () => onFail(mapTxError(readReq.error, "Failed scanning existing workspace rows"));
  readReq.onsuccess = () => {
    const raw = readReq.result as unknown[];
    const keysToDelete: IDBValidKey[] = [];
    if (store.indexNames.contains("by_experiment")) {
      for (const k of raw) {
        if (typeof k === "string" || typeof k === "number") keysToDelete.push(k);
      }
    } else {
      for (const row of raw) {
        if (row && typeof row === "object" && (row as { experimentId?: unknown }).experimentId === experimentId) {
          const rec = row as Record<string, unknown>;
          const k = typeof rec.storageKey === "string" ? rec.storageKey : keyExtractor(row);
          if (k !== undefined) keysToDelete.push(k);
        }
      }
    }

    for (const key of keysToDelete) {
      const delReq = store.delete(key);
      delReq.onerror = () => onFail(mapTxError(delReq.error, "Failed clearing stale workspace record"));
    }
    for (const row of nextRows) {
      const putReq = store.put(row);
      putReq.onerror = () => onFail(mapTxError(putReq.error, "Failed writing workspace record"));
    }
  };
}

function queryExperimentRowsSync(
  store: IDBObjectStore,
  experimentId: string,
  onDone: (rows: unknown[]) => void,
  onFail: (err: StudioStorageError) => void
): void {
  const req = store.indexNames.contains("by_experiment")
    ? (store.index("by_experiment").getAll(experimentId) as IDBRequest<unknown[]>)
    : (store.getAll() as IDBRequest<unknown[]>);
  req.onerror = () => onFail(mapTxError(req.error, "Failed reading workspace store"));
  req.onsuccess = () => {
    const rows = req.result;
    onDone(
      store.indexNames.contains("by_experiment")
        ? rows
        : rows.filter((r) => Boolean(r && typeof r === "object" && (r as { experimentId?: unknown }).experimentId === experimentId))
    );
  };
}

function buildValidatedRecord(
  definition: ExperimentDefinitionV1,
  nowIso: string,
  meta?: { readonly hasWorkspaceTree?: boolean; readonly branchCount?: number; readonly checkpointCount?: number }
): SavedExperimentRecord {
  const validation = validateExperiment(definition);
  if (!validation.valid || !validation.experiment) {
    const firstIssue = validation.issues[0]?.message ?? "Experiment validation failed";
    throw new StudioStorageError("INVALID_EXPERIMENT", `Cannot save invalid experiment: ${firstIssue}`);
  }
  const cleanDef = validation.experiment;
  const serialized = serializeExperiment(cleanDef);
  const byteSize = utf8ByteLength(serialized);
  if (byteSize > MAX_IMPORT_BYTES) {
    throw new StudioStorageError(
      "INVALID_EXPERIMENT",
      `Experiment JSON exceeds maximum permitted storage size (${String(MAX_IMPORT_BYTES)} bytes)`
    );
  }
  return {
    id: cleanDef.metadata.id,
    name: cleanDef.metadata.name,
    schemaVersion: cleanDef.schemaVersion,
    updatedAtIso: nowIso,
    byteSize,
    definition: cleanDef,
    ...(meta?.hasWorkspaceTree !== undefined ? { hasWorkspaceTree: meta.hasWorkspaceTree } : {}),
    ...(meta?.branchCount !== undefined ? { branchCount: meta.branchCount } : {}),
    ...(meta?.checkpointCount !== undefined ? { checkpointCount: meta.checkpointCount } : {})
  };
}

/**
 * Persists declarative ExperimentDefinitionV1 configs and atomic v2 branching workspace stores in IndexedDB.
 */
export class IndexedDbExperimentRepository {
  private readonly factoryOverride: IDBFactory | undefined;

  public constructor(factoryOverride?: IDBFactory) {
    this.factoryOverride = factoryOverride;
  }

  public async saveExperiment(
    definition: ExperimentDefinitionV1,
    nowIso: string = new Date().toISOString()
  ): Promise<SavedExperimentRecord> {
    const record = buildValidatedRecord(definition, nowIso);
    const db = await openDatabase(resolveIndexedDb(this.factoryOverride));
    try {
      const existing = (await runSingleStoreTransaction(
        db,
        PARADOX_IDB_STORE,
        "readonly",
        (store) => store.get(record.id) as IDBRequest<unknown>
      )) as Partial<SavedExperimentRecord> | undefined;
      if (existing?.hasWorkspaceTree) {
        throw new StudioStorageError(
          "INVALID_EXPERIMENT",
          `Cannot overwrite saved workspace "${record.id}" with a flat experiment definition (existing checkpoint/branch rows were preserved untouched). Duplicate or rename metadata.id first, or save via workspace export.`
        );
      }
      await runSingleStoreTransaction(db, PARADOX_IDB_STORE, "readwrite", (store) => store.put(record));
      return record;
    } finally {
      db.close();
    }
  }

  /**
   * Atomically persists base experiment metadata plus checkpoints, branches, and immutable trace segments in one transaction.
   */
  public async saveWorkspace(
    workspace: ExperimentWorkspaceBundleV2,
    nowIso: string = new Date().toISOString()
  ): Promise<SavedExperimentRecord> {
    const expId = workspace.baseExperiment.metadata.id;
    for (const c of workspace.checkpoints) {
      if (c.experimentId !== expId) {
        throw new StudioStorageError("INVALID_EXPERIMENT", `Checkpoint "${c.checkpointId}" belongs to "${c.experimentId}" rather than "${expId}"`);
      }
    }
    for (const b of workspace.branches) {
      if (b.experimentId !== expId) {
        throw new StudioStorageError("INVALID_EXPERIMENT", `Branch "${b.branchId}" belongs to "${b.experimentId}" rather than "${expId}"`);
      }
    }
    for (const s of workspace.traceSegments) {
      if (s.experimentId !== expId) {
        throw new StudioStorageError("INVALID_EXPERIMENT", `Trace segment "${s.segmentId}" belongs to "${s.experimentId}" rather than "${expId}"`);
      }
    }

    const scopedCheckpoints = workspace.checkpoints.map((c) => ({
      ...c,
      storageKey: encodeScopedStorageKey(c.experimentId, c.checkpointId)
    }));
    const scopedBranches = workspace.branches.map((b) => ({
      ...b,
      storageKey: encodeScopedStorageKey(b.experimentId, b.branchId)
    }));
    const scopedSegments = workspace.traceSegments.map((s) => ({
      ...s,
      storageKey: encodeScopedStorageKey(s.experimentId, s.segmentId)
    }));

    const hasWorkspaceTree =
      workspace.checkpoints.length > 0 || workspace.branches.length > 1 || workspace.traceSegments.length > 0;
    const record = buildValidatedRecord(workspace.baseExperiment, nowIso, {
      hasWorkspaceTree,
      branchCount: workspace.branches.length,
      checkpointCount: workspace.checkpoints.length
    });

    const db = await openDatabase(resolveIndexedDb(this.factoryOverride));
    try {
      const stores = existingWorkspaceStoreNames(db);
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(stores, "readwrite");
        let settled = false;
        const fail = (err: StudioStorageError): void => {
          if (settled) return;
          settled = true;
          try {
            tx.abort();
          } catch {
            // already aborted
          }
          reject(err);
        };

        tx.oncomplete = () => {
          if (settled) return;
          settled = true;
          resolve();
        };
        tx.onerror = () => fail(mapTxError(tx.error, "Workspace save failed"));
        tx.onabort = () => fail(mapTxError(tx.error, "Workspace transaction aborted"));

        const expPut = tx.objectStore(PARADOX_IDB_STORE).put(record);
        expPut.onerror = () => fail(mapTxError(expPut.error, "Failed writing experiment record"));

        if (db.objectStoreNames.contains(PARADOX_IDB_CHECKPOINTS_STORE)) {
          replaceExperimentRowsInStoreSync(
            tx.objectStore(PARADOX_IDB_CHECKPOINTS_STORE),
            expId,
            (r) => (r as { checkpointId?: string }).checkpointId,
            scopedCheckpoints,
            fail
          );
        }
        if (db.objectStoreNames.contains(PARADOX_IDB_BRANCHES_STORE)) {
          replaceExperimentRowsInStoreSync(
            tx.objectStore(PARADOX_IDB_BRANCHES_STORE),
            expId,
            (r) => (r as { branchId?: string }).branchId,
            scopedBranches,
            fail
          );
        }
        if (db.objectStoreNames.contains(PARADOX_IDB_SEGMENTS_STORE)) {
          replaceExperimentRowsInStoreSync(
            tx.objectStore(PARADOX_IDB_SEGMENTS_STORE),
            expId,
            (r) => (r as { segmentId?: string }).segmentId,
            scopedSegments,
            fail
          );
        }
      });
      return record;
    } finally {
      db.close();
    }
  }

  public async listExperiments(): Promise<readonly SavedExperimentRecord[]> {
    const db = await openDatabase(resolveIndexedDb(this.factoryOverride));
    try {
      const rawItems = await runSingleStoreTransaction(
        db,
        PARADOX_IDB_STORE,
        "readonly",
        (store) => store.getAll() as IDBRequest<unknown[]>
      );
      const validRecords: SavedExperimentRecord[] = [];
      for (const item of rawItems) {
        if (!item || typeof item !== "object") continue;
        const candidate = item as Partial<SavedExperimentRecord>;
        if (!candidate.definition) continue;
        const checked = validateExperiment(candidate.definition);
        if (!checked.valid || !checked.experiment) {
          const rawMetaId = (candidate.definition as { metadata?: { id?: unknown } }).metadata?.id;
          const fallbackId =
            typeof candidate.id === "string" && candidate.id.length > 0
              ? candidate.id
              : typeof rawMetaId === "string" && rawMetaId.length > 0
                ? rawMetaId
                : "unknown-invalid";
          const fallbackName =
            typeof candidate.name === "string" && candidate.name.length > 0
              ? candidate.name
              : fallbackId;
          const firstErr = checked.issues.find((i) => i.severity === "error")?.message ?? "Failed schema validation";
          validRecords.push({
            id: fallbackId,
            name: fallbackName,
            schemaVersion: typeof candidate.schemaVersion === "string" ? candidate.schemaVersion : "unknown",
            updatedAtIso: typeof candidate.updatedAtIso === "string" ? candidate.updatedAtIso : "",
            byteSize: typeof candidate.byteSize === "number" ? candidate.byteSize : 0,
            definition: candidate.definition,
            ...(candidate.hasWorkspaceTree !== undefined ? { hasWorkspaceTree: candidate.hasWorkspaceTree } : {}),
            ...(candidate.branchCount !== undefined ? { branchCount: candidate.branchCount } : {}),
            ...(candidate.checkpointCount !== undefined ? { checkpointCount: candidate.checkpointCount } : {}),
            invalid: true,
            invalidReason: firstErr
          });
          continue;
        }
        validRecords.push({
          id: checked.experiment.metadata.id,
          name: checked.experiment.metadata.name,
          schemaVersion: checked.experiment.schemaVersion,
          updatedAtIso: typeof candidate.updatedAtIso === "string" ? candidate.updatedAtIso : "",
          byteSize: typeof candidate.byteSize === "number" ? candidate.byteSize : 0,
          definition: checked.experiment,
          ...(candidate.hasWorkspaceTree !== undefined ? { hasWorkspaceTree: candidate.hasWorkspaceTree } : {}),
          ...(candidate.branchCount !== undefined ? { branchCount: candidate.branchCount } : {}),
          ...(candidate.checkpointCount !== undefined ? { checkpointCount: candidate.checkpointCount } : {})
        });
      }
      validRecords.sort((a, b) => b.updatedAtIso.localeCompare(a.updatedAtIso) || a.id.localeCompare(b.id));
      return validRecords;
    } finally {
      db.close();
    }
  }

  public async loadExperiment(id: string): Promise<SavedExperimentRecord | null> {
    const db = await openDatabase(resolveIndexedDb(this.factoryOverride));
    try {
      const raw = await runSingleStoreTransaction(
        db,
        PARADOX_IDB_STORE,
        "readonly",
        (store) => store.get(id) as IDBRequest<unknown>
      );
      if (!raw || typeof raw !== "object") {
        return null;
      }
      const candidate = raw as Partial<SavedExperimentRecord>;
      if (!candidate.definition) {
        return null;
      }
      const checked = validateExperiment(candidate.definition);
      if (!checked.valid || !checked.experiment) {
        throw new StudioStorageError(
          "INVALID_EXPERIMENT",
          `Stored experiment "${id}" failed schema validation and cannot be loaded`
        );
      }
      return {
        id: checked.experiment.metadata.id,
        name: checked.experiment.metadata.name,
        schemaVersion: checked.experiment.schemaVersion,
        updatedAtIso: typeof candidate.updatedAtIso === "string" ? candidate.updatedAtIso : "",
        byteSize: typeof candidate.byteSize === "number" ? candidate.byteSize : 0,
        definition: checked.experiment,
        ...(candidate.hasWorkspaceTree !== undefined ? { hasWorkspaceTree: candidate.hasWorkspaceTree } : {}),
        ...(candidate.branchCount !== undefined ? { branchCount: candidate.branchCount } : {}),
        ...(candidate.checkpointCount !== undefined ? { checkpointCount: candidate.checkpointCount } : {})
      };
    } finally {
      db.close();
    }
  }

  /**
   * Loads a stored experiment along with integrity-verified checkpoints, branches, and trace segments if present.
   */
  public async loadWorkspace(id: string): Promise<{
    readonly record: SavedExperimentRecord;
    readonly bundle: ExperimentWorkspaceBundleV2 | null;
  } | null> {
    const db = await openDatabase(resolveIndexedDb(this.factoryOverride));
    try {
      const stores = existingWorkspaceStoreNames(db);
      const loaded = await new Promise<{
        rawExp: unknown;
        rawCkpts: unknown[];
        rawBranches: unknown[];
        rawSegments: unknown[];
      }>((resolve, reject) => {
        const tx = db.transaction(stores, "readonly");
        let rawExp: unknown = undefined;
        let rawCkpts: unknown[] = [];
        let rawBranches: unknown[] = [];
        let rawSegments: unknown[] = [];
        let settled = false;

        const fail = (err: StudioStorageError): void => {
          if (settled) return;
          settled = true;
          reject(err);
        };

        tx.oncomplete = () => {
          if (settled) return;
          settled = true;
          resolve({ rawExp, rawCkpts, rawBranches, rawSegments });
        };
        tx.onerror = () => fail(mapTxError(tx.error, "Failed reading workspace"));
        tx.onabort = () => fail(mapTxError(tx.error, "Workspace read aborted"));

        const expReq = tx.objectStore(PARADOX_IDB_STORE).get(id) as IDBRequest<unknown>;
        expReq.onerror = () => fail(mapTxError(expReq.error, "Failed reading experiment record"));
        expReq.onsuccess = () => {
          rawExp = expReq.result;
        };

        if (db.objectStoreNames.contains(PARADOX_IDB_CHECKPOINTS_STORE)) {
          queryExperimentRowsSync(
            tx.objectStore(PARADOX_IDB_CHECKPOINTS_STORE),
            id,
            (rows) => {
              rawCkpts = rows;
            },
            fail
          );
        }
        if (db.objectStoreNames.contains(PARADOX_IDB_BRANCHES_STORE)) {
          queryExperimentRowsSync(
            tx.objectStore(PARADOX_IDB_BRANCHES_STORE),
            id,
            (rows) => {
              rawBranches = rows;
            },
            fail
          );
        }
        if (db.objectStoreNames.contains(PARADOX_IDB_SEGMENTS_STORE)) {
          queryExperimentRowsSync(
            tx.objectStore(PARADOX_IDB_SEGMENTS_STORE),
            id,
            (rows) => {
              rawSegments = rows;
            },
            fail
          );
        }
      });

      if (!loaded.rawExp || typeof loaded.rawExp !== "object") {
        return null;
      }
      const candidate = loaded.rawExp as Partial<SavedExperimentRecord>;
      if (!candidate.definition) {
        return null;
      }
      const checked = validateExperiment(candidate.definition);
      if (!checked.valid || !checked.experiment) {
        throw new StudioStorageError("INVALID_EXPERIMENT", `Stored experiment "${id}" failed schema validation`);
      }

      const record: SavedExperimentRecord = {
        id: checked.experiment.metadata.id,
        name: checked.experiment.metadata.name,
        schemaVersion: checked.experiment.schemaVersion,
        updatedAtIso: typeof candidate.updatedAtIso === "string" ? candidate.updatedAtIso : "",
        byteSize: typeof candidate.byteSize === "number" ? candidate.byteSize : 0,
        definition: checked.experiment,
        ...(candidate.hasWorkspaceTree !== undefined ? { hasWorkspaceTree: candidate.hasWorkspaceTree } : {}),
        ...(candidate.branchCount !== undefined ? { branchCount: candidate.branchCount } : {}),
        ...(candidate.checkpointCount !== undefined ? { checkpointCount: candidate.checkpointCount } : {})
      };

      if (loaded.rawCkpts.length === 0 && loaded.rawBranches.length === 0 && loaded.rawSegments.length === 0) {
        if (record.hasWorkspaceTree) {
          throw new StudioStorageError(
            "INVALID_EXPERIMENT",
            `Stored workspace "${id}" is missing its branch/checkpoint tree (expected ${String(record.branchCount ?? 1)} branches, ${String(record.checkpointCount ?? 0)} checkpoints). Previously overwritten v0.2.0/v0.3.0 workspace rows cannot be recovered by this version; declarative definition and remaining IndexedDB records were preserved untouched.`
          );
        }
        return { record, bundle: null };
      }

      if (loaded.rawBranches.length === 0) {
        throw new StudioStorageError(
          "INVALID_EXPERIMENT",
          `Stored workspace "${id}" is missing branch metadata for persisted checkpoints or trace segments. Existing IndexedDB records were preserved untouched (previously overwritten v0.2.0/v0.3.0 workspace rows cannot be recovered by this version).`
        );
      }

      try {
        const bundle: ExperimentWorkspaceBundleV2 = {
          bundleVersion: "2.0.0",
          exportedAtIso: record.updatedAtIso || "1970-01-01T00:00:00.000Z",
          baseExperiment: checked.experiment,
          checkpoints: loaded.rawCkpts.map((r) => stripStorageKey(r)) as CheckpointRecord[],
          branches: loaded.rawBranches.map((r) => stripStorageKey(r)) as ExperimentBranch[],
          traceSegments: loaded.rawSegments.map((r) => stripStorageKey(r)) as TraceSegmentRecord[]
        };
        const traceLineage = new TraceLineageStore();
        const checkpointManager = new CheckpointManager(traceLineage);
        const branchManager = new BranchManager(checkpointManager, traceLineage);
        branchManager.loadWorkspaceBundle(bundle);
        return { record, bundle };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const code = err && typeof err === "object" && "code" in err ? String(err.code) : "";
        if (code === "INCOMPATIBLE_SNAPSHOT_VERSION") {
          throw new StudioStorageError(
            "INVALID_EXPERIMENT",
            `Stored workspace "${id}" has an incompatible snapshot version (${msg}). Existing IndexedDB workspace records were preserved untouched.`
          );
        }
        throw new StudioStorageError(
          "INVALID_EXPERIMENT",
          `Stored workspace "${id}" failed snapshot/trace integrity check: ${msg}. Existing IndexedDB records were preserved untouched (previously overwritten v0.2.0/v0.3.0 workspace rows cannot be recovered by this version).`
        );
      }
    } finally {
      db.close();
    }
  }

  /**
   * Exports raw persisted IndexedDB rows for non-destructive backup/recovery without validating or restoring snapshots.
   */
  public async exportRawWorkspaceJson(id: string): Promise<string | null> {
    const db = await openDatabase(resolveIndexedDb(this.factoryOverride));
    try {
      const stores = existingWorkspaceStoreNames(db);
      const raw = await new Promise<{
        readonly record: unknown;
        readonly checkpoints: readonly Record<string, unknown>[];
        readonly branches: readonly Record<string, unknown>[];
        readonly traceSegments: readonly Record<string, unknown>[];
      } | null>((resolve, reject) => {
        const tx = db.transaction(stores, "readonly");
        let record: unknown;
        let checkpoints: Record<string, unknown>[] = [];
        let branches: Record<string, unknown>[] = [];
        let traceSegments: Record<string, unknown>[] = [];

        tx.oncomplete = () => {
          if (record === undefined) {
            resolve(null);
            return;
          }
          resolve({
            record,
            checkpoints: checkpoints.map((r) => stripStorageKey(r)),
            branches: branches.map((r) => stripStorageKey(r)),
            traceSegments: traceSegments.map((r) => stripStorageKey(r))
          });
        };
        tx.onerror = () => reject(mapTxError(tx.error, "Failed reading raw workspace"));

        const expReq = tx.objectStore(PARADOX_IDB_STORE).get(id);
        expReq.onsuccess = () => {
          record = expReq.result;
        };
        if (db.objectStoreNames.contains(PARADOX_IDB_CHECKPOINTS_STORE)) {
          const req = tx.objectStore(PARADOX_IDB_CHECKPOINTS_STORE).index("by_experiment").getAll(id);
          req.onsuccess = () => {
            checkpoints = (req.result as Record<string, unknown>[]) ?? [];
          };
        }
        if (db.objectStoreNames.contains(PARADOX_IDB_BRANCHES_STORE)) {
          const req = tx.objectStore(PARADOX_IDB_BRANCHES_STORE).index("by_experiment").getAll(id);
          req.onsuccess = () => {
            branches = (req.result as Record<string, unknown>[]) ?? [];
          };
        }
        if (db.objectStoreNames.contains(PARADOX_IDB_SEGMENTS_STORE)) {
          const req = tx.objectStore(PARADOX_IDB_SEGMENTS_STORE).index("by_experiment").getAll(id);
          req.onsuccess = () => {
            traceSegments = (req.result as Record<string, unknown>[]) ?? [];
          };
        }
      });
      if (!raw) return null;
      return JSON.stringify(
        {
          rawExportVersion: 1,
          experimentId: id,
          ...raw
        },
        null,
        2
      );
    } finally {
      db.close();
    }
  }

  /**
   * Loads only the validated declarative ExperimentDefinitionV1 while preserving any incompatible stored workspace tree untouched.
   */
  public async loadExperimentDefinitionOnly(id: string): Promise<ExperimentDefinitionV1 | null> {
    const record = await this.loadExperiment(id);
    return record ? record.definition : null;
  }

  public async deleteExperiment(id: string): Promise<void> {
    const db = await openDatabase(resolveIndexedDb(this.factoryOverride));
    try {
      const stores = existingWorkspaceStoreNames(db);
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(stores, "readwrite");
        let settled = false;
        const fail = (err: StudioStorageError): void => {
          if (settled) return;
          settled = true;
          reject(err);
        };
        tx.oncomplete = () => {
          if (settled) return;
          settled = true;
          resolve();
        };
        tx.onerror = () => fail(mapTxError(tx.error, "Failed to delete workspace"));
        tx.onabort = () => fail(mapTxError(tx.error, "Delete transaction aborted"));

        const expDel = tx.objectStore(PARADOX_IDB_STORE).delete(id);
        expDel.onerror = () => fail(mapTxError(expDel.error, "Failed deleting experiment record"));

        if (db.objectStoreNames.contains(PARADOX_IDB_CHECKPOINTS_STORE)) {
          replaceExperimentRowsInStoreSync(
            tx.objectStore(PARADOX_IDB_CHECKPOINTS_STORE),
            id,
            (r) => (r as { checkpointId?: string }).checkpointId,
            [],
            fail
          );
        }
        if (db.objectStoreNames.contains(PARADOX_IDB_BRANCHES_STORE)) {
          replaceExperimentRowsInStoreSync(
            tx.objectStore(PARADOX_IDB_BRANCHES_STORE),
            id,
            (r) => (r as { branchId?: string }).branchId,
            [],
            fail
          );
        }
        if (db.objectStoreNames.contains(PARADOX_IDB_SEGMENTS_STORE)) {
          replaceExperimentRowsInStoreSync(
            tx.objectStore(PARADOX_IDB_SEGMENTS_STORE),
            id,
            (r) => (r as { segmentId?: string }).segmentId,
            [],
            fail
          );
        }
      });
    } finally {
      db.close();
    }
  }

  /**
   * Sweeps orphaned checkpoint/branch/segment rows left behind by partial prior sessions or deleted experiments.
   */
  public async purgeOrphanedWorkspaceRecords(): Promise<number> {
    const db = await openDatabase(resolveIndexedDb(this.factoryOverride));
    try {
      const stores = existingWorkspaceStoreNames(db);
      if (stores.length <= 1) return 0;

      return await new Promise<number>((resolve, reject) => {
        const tx = db.transaction(stores, "readwrite");
        let deletedCount = 0;
        let settled = false;
        const fail = (err: StudioStorageError): void => {
          if (settled) return;
          settled = true;
          reject(err);
        };
        tx.oncomplete = () => {
          if (settled) return;
          settled = true;
          resolve(deletedCount);
        };
        tx.onerror = () => fail(mapTxError(tx.error, "Orphan cleanup failed"));
        tx.onabort = () => fail(mapTxError(tx.error, "Orphan cleanup aborted"));

        const expReq = tx.objectStore(PARADOX_IDB_STORE).getAll() as IDBRequest<unknown[]>;
        expReq.onerror = () => fail(mapTxError(expReq.error, "Failed scanning experiments during orphan cleanup"));
        expReq.onsuccess = () => {
          const liveExpIds = new Set(
            expReq.result
              .map((r) => (r && typeof r === "object" ? (r as { id?: unknown }).id : undefined))
              .filter((id): id is string => typeof id === "string")
          );

          const sweepStoreSync = (storeName: string, keyField: string): void => {
            if (!db.objectStoreNames.contains(storeName)) return;
            const store = tx.objectStore(storeName);
            const getAllReq = store.getAll() as IDBRequest<unknown[]>;
            getAllReq.onerror = () => fail(mapTxError(getAllReq.error, `Failed scanning ${storeName}`));
            getAllReq.onsuccess = () => {
              for (const row of getAllReq.result) {
                if (!row || typeof row !== "object") continue;
                const rec = row as Record<string, unknown>;
                if (typeof rec.experimentId !== "string" || !liveExpIds.has(rec.experimentId)) {
                  const key = typeof rec.storageKey === "string" ? rec.storageKey : rec[keyField];
                  if (typeof key === "string") {
                    deletedCount += 1;
                    const delReq = store.delete(key);
                    delReq.onerror = () => fail(mapTxError(delReq.error, `Failed deleting orphan in ${storeName}`));
                  }
                }
              }
            };
          };

          sweepStoreSync(PARADOX_IDB_CHECKPOINTS_STORE, "checkpointId");
          sweepStoreSync(PARADOX_IDB_BRANCHES_STORE, "branchId");
          sweepStoreSync(PARADOX_IDB_SEGMENTS_STORE, "segmentId");
        };
      });
    } finally {
      db.close();
    }
  }

  public async getStorageEstimate(): Promise<StorageQuotaInfo> {
    if (
      typeof navigator !== "undefined" &&
      "storage" in navigator &&
      typeof navigator.storage?.estimate === "function"
    ) {
      try {
        const estimate = await navigator.storage.estimate();
        return {
          supported: true,
          usageBytes: typeof estimate.usage === "number" ? estimate.usage : null,
          quotaBytes: typeof estimate.quota === "number" ? estimate.quota : null
        };
      } catch {
        return { supported: false, usageBytes: null, quotaBytes: null };
      }
    }
    return { supported: false, usageBytes: null, quotaBytes: null };
  }
}

export const defaultExperimentRepository = new IndexedDbExperimentRepository();
export type { BranchMutationRecord, CheckpointRecord, ExperimentBranch, ExperimentWorkspaceBundleV2, TraceSegmentRecord };
