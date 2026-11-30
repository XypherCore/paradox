import {
  EXPERIMENT_SCHEMA_VERSION,
  MAX_IMPORT_BYTES,
  serializeExperiment,
  utf8ByteLength,
  validateExperiment,
  type ExperimentDefinitionV1
} from "@paradox/schema";

export const PARADOX_IDB_NAME = "paradox-studio-db" as const;
export const PARADOX_IDB_VERSION = 1 as const;
export const PARADOX_IDB_STORE = "experiments" as const;

export interface SavedExperimentRecord {
  readonly id: string;
  readonly name: string;
  readonly schemaVersion: string;
  readonly updatedAtIso: string;
  readonly byteSize: number;
  readonly definition: ExperimentDefinitionV1;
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

function resolveIndexedDb(customFactory?: IDBFactory): IDBFactory {
  if (customFactory) {
    return customFactory;
  }
  if (typeof globalThis !== "undefined" && "indexedDB" in globalThis && globalThis.indexedDB) {
    return globalThis.indexedDB;
  }
  throw new StudioStorageError("STORAGE_UNAVAILABLE", "IndexedDB is unavailable in this environment");
}

function openDatabase(factory: IDBFactory): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = factory.open(PARADOX_IDB_NAME, PARADOX_IDB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(PARADOX_IDB_STORE)) {
        db.createObjectStore(PARADOX_IDB_STORE, { keyPath: "id" });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => {
      const msg = request.error?.message ?? "Failed to open IndexedDB database";
      reject(new StudioStorageError("STORAGE_IO_ERROR", msg));
    };
  });
}

function runTransaction<T>(
  db: IDBDatabase,
  mode: IDBTransactionMode,
  exec: (store: IDBObjectStore) => IDBRequest<T>
): Promise<T> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(PARADOX_IDB_STORE, mode);
    const store = tx.objectStore(PARADOX_IDB_STORE);
    const req = exec(store);

    let resultValue: T;
    let hasResult = false;

    req.onsuccess = () => {
      resultValue = req.result;
      hasResult = true;
    };
    req.onerror = () => {
      if (isQuotaError(req.error)) {
        reject(
          new StudioStorageError(
            "QUOTA_EXCEEDED",
            "Browser local storage quota exceeded. Delete unused experiments or reduce configuration size."
          )
        );
        return;
      }
      reject(new StudioStorageError("STORAGE_IO_ERROR", req.error?.message ?? "IndexedDB request failed"));
    };
    tx.oncomplete = () => {
      resolve(resultValue);
    };
    tx.onerror = () => {
      if (isQuotaError(tx.error)) {
        reject(
          new StudioStorageError(
            "QUOTA_EXCEEDED",
            "Browser local storage quota exceeded while committing transaction."
          )
        );
        return;
      }
      if (!hasResult) {
        reject(new StudioStorageError("STORAGE_IO_ERROR", tx.error?.message ?? "IndexedDB transaction failed"));
      }
    };
    tx.onabort = () => {
      if (isQuotaError(tx.error)) {
        reject(
          new StudioStorageError(
            "QUOTA_EXCEEDED",
            "Browser local storage quota exceeded (transaction aborted)."
          )
        );
        return;
      }
      reject(new StudioStorageError("STORAGE_IO_ERROR", tx.error?.message ?? "IndexedDB transaction aborted"));
    };
  });
}

/**
 * Persists declarative ExperimentDefinitionV1 payloads only (never trace or chart data) in IndexedDB.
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

    const record: SavedExperimentRecord = {
      id: cleanDef.metadata.id,
      name: cleanDef.metadata.name,
      schemaVersion: EXPERIMENT_SCHEMA_VERSION,
      updatedAtIso: nowIso,
      byteSize,
      definition: cleanDef
    };

    const db = await openDatabase(resolveIndexedDb(this.factoryOverride));
    try {
      await runTransaction(db, "readwrite", (store) => store.put(record));
      return record;
    } finally {
      db.close();
    }
  }

  public async listExperiments(): Promise<readonly SavedExperimentRecord[]> {
    const db = await openDatabase(resolveIndexedDb(this.factoryOverride));
    try {
      const rawItems = await runTransaction(db, "readonly", (store) => store.getAll() as IDBRequest<unknown[]>);
      const validRecords: SavedExperimentRecord[] = [];
      for (const item of rawItems) {
        if (!item || typeof item !== "object") continue;
        const candidate = item as Partial<SavedExperimentRecord>;
        if (!candidate.definition) continue;
        const checked = validateExperiment(candidate.definition);
        if (!checked.valid || !checked.experiment) continue;
        validRecords.push({
          id: checked.experiment.metadata.id,
          name: checked.experiment.metadata.name,
          schemaVersion: checked.experiment.schemaVersion,
          updatedAtIso: typeof candidate.updatedAtIso === "string" ? candidate.updatedAtIso : "",
          byteSize: typeof candidate.byteSize === "number" ? candidate.byteSize : 0,
          definition: checked.experiment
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
      const raw = await runTransaction(db, "readonly", (store) => store.get(id) as IDBRequest<unknown>);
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
        definition: checked.experiment
      };
    } finally {
      db.close();
    }
  }

  public async deleteExperiment(id: string): Promise<void> {
    const db = await openDatabase(resolveIndexedDb(this.factoryOverride));
    try {
      await runTransaction(db, "readwrite", (store) => store.delete(id));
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
