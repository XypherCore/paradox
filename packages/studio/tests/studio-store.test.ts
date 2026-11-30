import { describe, expect, it } from "vitest";
import { asSimTimeUs } from "@paradox/core";
import { LAB_DB_SATURATION_CASCADE, LAB_HEALTHY_THREE_TIER } from "@paradox/labs";
import type { ExperimentDefinitionV1 } from "@paradox/schema";
import { createStudioStore } from "../src/state/studio-store.js";
import { IndexedDbExperimentRepository, StudioStorageError } from "../src/storage/indexeddb.js";
import type { SimulationTelemetrySnapshot } from "../src/types/worker-protocol.js";

function createFakeIdbFactory(options: { readonly throwQuota?: boolean } = {}): IDBFactory {
  const storeData = new Map<string, unknown>();

  const makeRequest = <T>(exec: () => T, onErrorSetup?: (req: Record<string, unknown>) => boolean) => {
    const req: Record<string, unknown> = {
      result: undefined,
      error: null,
      onsuccess: null,
      onerror: null
    };
    queueMicrotask(() => {
      if (onErrorSetup?.(req)) {
        const onErr = req.onerror as (() => void) | null;
        onErr?.();
        return;
      }
      req.result = exec();
      const onOk = req.onsuccess as (() => void) | null;
      onOk?.();
    });
    return req as unknown as IDBRequest<T>;
  };

  return {
    open: () => {
      const db: Record<string, unknown> = {
        objectStoreNames: {
          contains: () => true
        },
        createObjectStore: () => ({}),
        close: () => undefined,
        transaction: () => {
          const tx: Record<string, unknown> = {
            error: null,
            oncomplete: null,
            onerror: null,
            onabort: null,
            objectStore: () => ({
              put: (value: { id: string }) => {
                const req = makeRequest(
                  () => {
                    storeData.set(value.id, structuredClone(value));
                    return value.id;
                  },
                  (r) => {
                    if (options.throwQuota) {
                      r.error = { name: "QuotaExceededError", message: "Quota exceeded" };
                      return true;
                    }
                    return false;
                  }
                );
                queueMicrotask(() => {
                  if (!options.throwQuota) {
                    const done = tx.oncomplete as (() => void) | null;
                    done?.();
                  }
                });
                return req;
              },
              get: (id: string) => {
                const req = makeRequest(() => storeData.get(id));
                queueMicrotask(() => {
                  const done = tx.oncomplete as (() => void) | null;
                  done?.();
                });
                return req;
              },
              getAll: () => {
                const req = makeRequest(() => [...storeData.values()]);
                queueMicrotask(() => {
                  const done = tx.oncomplete as (() => void) | null;
                  done?.();
                });
                return req;
              },
              delete: (id: string) => {
                const req = makeRequest(() => {
                  storeData.delete(id);
                  return undefined;
                });
                queueMicrotask(() => {
                  const done = tx.oncomplete as (() => void) | null;
                  done?.();
                });
                return req;
              }
            })
          };
          return tx as unknown as IDBTransaction;
        }
      };

      const openReq: Record<string, unknown> = {
        result: db,
        error: null,
        onupgradeneeded: null,
        onsuccess: null,
        onerror: null
      };
      queueMicrotask(() => {
        const upg = openReq.onupgradeneeded as (() => void) | null;
        upg?.();
        const ok = openReq.onsuccess as (() => void) | null;
        ok?.();
      });
      return openReq as unknown as IDBOpenDBRequest;
    }
  } as unknown as IDBFactory;
}

describe("IndexedDB experiment repository & Studio Zustand store", () => {
  it("persists only validated ExperimentDefinitionV1 payloads in IndexedDB and lists/deletes cleanly", async () => {
    const repo = new IndexedDbExperimentRepository(createFakeIdbFactory());

    const savedA = await repo.saveExperiment(LAB_HEALTHY_THREE_TIER.definition, "2026-11-30T10:00:00Z");
    await repo.saveExperiment(LAB_DB_SATURATION_CASCADE.definition, "2026-11-30T11:00:00Z");

    expect(savedA.id).toBe(LAB_HEALTHY_THREE_TIER.definition.metadata.id);
    expect("traceEvents" in savedA).toBe(false);

    const listed = await repo.listExperiments();
    expect(listed).toHaveLength(2);
    expect(listed[0]!.id).toBe(LAB_DB_SATURATION_CASCADE.definition.metadata.id);

    const loaded = await repo.loadExperiment(savedA.id);
    expect(loaded?.definition.nodes).toHaveLength(LAB_HEALTHY_THREE_TIER.definition.nodes.length);

    await repo.deleteExperiment(savedA.id);
    const afterDelete = await repo.listExperiments();
    expect(afterDelete).toHaveLength(1);
  });

  it("maps QuotaExceededError into clean StudioStorageError('QUOTA_EXCEEDED')", async () => {
    const repo = new IndexedDbExperimentRepository(createFakeIdbFactory({ throwQuota: true }));

    await expect(repo.saveExperiment(LAB_HEALTHY_THREE_TIER.definition)).rejects.toSatisfy(
      (err: unknown) => err instanceof StudioStorageError && err.code === "QUOTA_EXCEEDED"
    );
  });

  it("permits structural edits in IDLE and locks them completely while RUNNING or PAUSED", () => {
    const store = createStudioStore({
      repository: new IndexedDbExperimentRepository(createFakeIdbFactory())
    });

    const initialCount = store.getState().draftExperiment.nodes.length;
    const addOk = store.getState().addNode("app_server", { x: 400, y: 200 });
    expect(addOk.ok).toBe(true);
    expect(store.getState().draftExperiment.nodes).toHaveLength(initialCount + 1);

    // Transition into PAUSED telemetry snapshot.
    const pausedSnapshot: SimulationTelemetrySnapshot = {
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
      networkLockdownActive: true
    };
    store.getState().applyTelemetrySnapshot(pausedSnapshot);

    const blockedAdd = store.getState().addNode("database");
    expect(blockedAdd.ok).toBe(false);
    expect(blockedAdd.reason).toContain("Reset simulation to edit");
    expect(store.getState().draftExperiment.nodes).toHaveLength(initialCount + 1);

    const blockedUpdate = store.getState().updateMetadata({ name: "Should Not Mutate" });
    expect(blockedUpdate.ok).toBe(false);
    expect(store.getState().draftExperiment.metadata.name).toBe(
      LAB_HEALTHY_THREE_TIER.definition.metadata.name
    );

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
      repository: new IndexedDbExperimentRepository(createFakeIdbFactory()),
      initialExperiment: smallCapDef
    });

    store.getState().applyTelemetrySnapshot({
      runStatus: "RUNNING",
      virtualTimeUs: asSimTimeUs(1000),
      eventsProcessed: 2,
      pendingEventsCount: 1,
      recordedCommands: [],
      nodeTelemetry: [],
      linkTelemetry: [],
      metrics: null,
      faultMarkers: [],
      traceDelta: [
        { traceId: "tr-1", traceSeq: 1, eventId: "e1", seq: 1, virtualTimeUs: asSimTimeUs(100), type: "A", componentId: "c", causalParentEventId: null },
        { traceId: "tr-2", traceSeq: 2, eventId: "e2", seq: 2, virtualTimeUs: asSimTimeUs(200), type: "B", componentId: "c", causalParentEventId: "e1" },
        { traceId: "tr-3", traceSeq: 3, eventId: "e3", seq: 3, virtualTimeUs: asSimTimeUs(300), type: "C", componentId: "c", causalParentEventId: "e2" },
        { traceId: "tr-4", traceSeq: 4, eventId: "e4", seq: 4, virtualTimeUs: asSimTimeUs(400), type: "D", componentId: "c", causalParentEventId: "e3" }
      ],
      traceReset: false,
      traceTotalSize: 3,
      traceMaxEvents: 3,
      traceTruncated: true,
      traceEvictedCount: 1,
      networkLockdownActive: true
    });

    expect(store.getState().traceEvents).toHaveLength(3);
    expect(store.getState().traceEvents[0]!.traceId).toBe("tr-2");
    expect(store.getState().traceTruncated).toBe(true);

    store.getState().dispose();
  });
});
