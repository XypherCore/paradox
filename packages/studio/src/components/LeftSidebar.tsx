import { useEffect, useState } from "react";
import { REFERENCE_LABS } from "@paradox/labs";
import type { ExperimentNode } from "@paradox/schema";
import { useStudioStore } from "../state/studio-store.js";
import { formatBytes } from "../state/topology-templates.js";

interface PaletteItem {
  readonly kind: ExperimentNode["kind"];
  readonly title: string;
  readonly description: string;
}

const PALETTE_ITEMS: readonly PaletteItem[] = [
  {
    kind: "client",
    title: "Client Workload",
    description: "Emits single-attempt READ/WRITE requests with deterministic timeout tracking."
  },
  {
    kind: "load_balancer",
    title: "Load Balancer",
    description: "Round-robin HTTP router with active bidirectional link health probing."
  },
  {
    kind: "app_server",
    title: "Application Server",
    description: "Bounded worker pool + FIFO queue + optional downstream Database dependency."
  },
  {
    kind: "database",
    title: "Database Store",
    description: "Abstract read/write request store with bounded connections and wait queue."
  }
] as const;

export function LeftSidebar() {
  const [searchQuery, setSearchQuery] = useState("");
  const runStatus = useStudioStore((s) => s.runStatus);
  const activeLabId = useStudioStore((s) => s.activeLabId);
  const savedExperiments = useStudioStore((s) => s.savedExperiments);
  const storageQuota = useStudioStore((s) => s.storageQuota);
  const storageStatusMessage = useStudioStore((s) => s.storageStatusMessage);

  const addNode = useStudioStore((s) => s.addNode);
  const loadReferenceLab = useStudioStore((s) => s.loadReferenceLab);
  const refreshSavedExperiments = useStudioStore((s) => s.refreshSavedExperiments);
  const loadSavedExperiment = useStudioStore((s) => s.loadSavedExperiment);
  const duplicateSavedExperiment = useStudioStore((s) => s.duplicateSavedExperiment);
  const deleteSavedExperiment = useStudioStore((s) => s.deleteSavedExperiment);

  useEffect(() => {
    void refreshSavedExperiments();
  }, [refreshSavedExperiments]);

  const isIdle = runStatus === "IDLE";
  const normalizedQuery = searchQuery.trim().toLowerCase();
  const filteredPalette = PALETTE_ITEMS.filter(
    (item) =>
      normalizedQuery.length === 0 ||
      item.title.toLowerCase().includes(normalizedQuery) ||
      item.description.toLowerCase().includes(normalizedQuery)
  );

  return (
    <aside className="zone-sidebar" aria-label="Component Library and Experiments">
      <section className="panel-section">
        <h2 className="panel-heading">
          <span>Component Palette</span>
          <span className="mono">{isIdle ? "Editable" : "Locked"}</span>
        </h2>

        <search>
          <label htmlFor="palette-search-input" className="visually-hidden">
            Filter components
          </label>
          <input
            id="palette-search-input"
            type="search"
            className="input-field"
            style={{ width: "100%", marginBottom: "8px" }}
            placeholder="Filter components..."
            value={searchQuery}
            onChange={(e) => {
              setSearchQuery(e.target.value);
            }}
          />
        </search>

        <div className="palette-grid">
          {filteredPalette.map((item) => (
            <button
              key={item.kind}
              type="button"
              className="palette-card"
              disabled={!isIdle}
              onClick={() => {
                addNode(item.kind);
              }}
            >
              <span className="palette-card-title">+ {item.title}</span>
              <span className="palette-card-desc">{item.description}</span>
            </button>
          ))}
        </div>

        {!isIdle && (
          <p className="item-card-meta" style={{ marginTop: "8px" }}>
            Reset simulation to add components or links.
          </p>
        )}
      </section>

      <section className="panel-section">
        <h2 className="panel-heading">
          <span>Reference Labs</span>
          <span className="mono">{REFERENCE_LABS.length}</span>
        </h2>

        <ul className="list-stack">
          {REFERENCE_LABS.map((lab) => {
            const isActive = activeLabId === lab.id;
            return (
              <li key={lab.id} className={isActive ? "item-card item-card-active" : "item-card"}>
                <div className="item-card-header">
                  <p className="item-card-title">{lab.title}</p>
                  <span className="badge">{lab.difficulty}</span>
                </div>
                <p className="item-card-meta">{lab.summary}</p>
                <div className="item-actions">
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => {
                      void loadReferenceLab(lab.id);
                    }}
                  >
                    {isActive ? "Reload Lab" : "Load Lab"}
                  </button>
                </div>
              </li>
            );
          })}
        </ul>
      </section>

      <section className="panel-section">
        <h2 className="panel-heading">
          <span>Local Saved (IndexedDB)</span>
          <span className="mono">{savedExperiments.length}</span>
        </h2>

        {storageQuota?.supported && (
          <p className="item-card-meta mono" style={{ marginBottom: "6px" }}>
            Storage: {formatBytes(storageQuota.usageBytes)} / {formatBytes(storageQuota.quotaBytes)}
          </p>
        )}

        {storageStatusMessage && (
          <p className="notice-box" style={{ marginBottom: "8px", padding: "5px 8px" }}>
            {storageStatusMessage}
          </p>
        )}

        {savedExperiments.length === 0 ? (
          <p className="item-card-meta">No locally saved experiments yet. Click Save in the top bar.</p>
        ) : (
          <ul className="list-stack">
            {savedExperiments.map((rec) => (
              <li key={rec.id} className="item-card">
                <p className="item-card-title">{rec.name}</p>
                <p className="item-card-meta mono">
                  {rec.id} · {formatBytes(rec.byteSize)}
                </p>
                <div className="item-actions">
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => {
                      void loadSavedExperiment(rec.id);
                    }}
                  >
                    Load
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => {
                      void duplicateSavedExperiment(rec.id);
                    }}
                  >
                    Duplicate
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm btn-danger"
                    onClick={() => {
                      void deleteSavedExperiment(rec.id);
                    }}
                  >
                    Delete
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>
    </aside>
  );
}
