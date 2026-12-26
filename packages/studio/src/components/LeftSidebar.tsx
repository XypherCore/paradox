import { useEffect, useMemo, useState } from "react";
import { REFERENCE_LABS } from "@paradox/labs";
import type { ExperimentNode } from "@paradox/schema";
import { useStudioStore } from "../state/studio-store.js";
import { formatBytes, formatSimTimeMs } from "../state/topology-templates.js";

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
  },
  {
    kind: "replicated_primary",
    title: "Primary DB (Replicated)",
    description: "Single-leader replicated primary assigning monotonic (epoch, lsn) log entries and sync/async ack policies."
  },
  {
    kind: "replicated_replica",
    title: "Read Replica",
    description: "Standby replica enforcing contiguous prefix apply, OOO gap buffering, and configurable read consistency."
  },
  {
    kind: "message_queue",
    title: "Message Queue",
    description: "Bounded FIFO broker supporting AT_MOST_ONCE / AT_LEAST_ONCE delivery, ack leases, DLQ & backpressure."
  },
  {
    kind: "raft_node",
    title: "Raft Node",
    description: "Fixed-membership Figure 2 consensus member with DURABLE_ATOMIC_FSYNC log and randomized elections."
  }
] as const;

export function LeftSidebar() {
  const [searchQuery, setSearchQuery] = useState("");
  const [confirmCascadeCkptId, setConfirmCascadeCkptId] = useState<string | null>(null);

  const leftSidebarTab = useStudioStore((s) => s.leftSidebarTab);
  const runStatus = useStudioStore((s) => s.runStatus);
  const activeLabId = useStudioStore((s) => s.activeLabId);
  const activeBranchId = useStudioStore((s) => s.activeBranchId);
  const branches = useStudioStore((s) => s.branches);
  const checkpoints = useStudioStore((s) => s.checkpoints);
  const savedExperiments = useStudioStore((s) => s.savedExperiments);
  const storageQuota = useStudioStore((s) => s.storageQuota);
  const storageStatusMessage = useStudioStore((s) => s.storageStatusMessage);
  const incompatibleWorkspaceId = useStudioStore((s) => s.incompatibleWorkspaceId);
  const workerBusy = useStudioStore((s) => s.workerBusy);

  const setLeftSidebarTab = useStudioStore((s) => s.setLeftSidebarTab);
  const addNode = useStudioStore((s) => s.addNode);
  const addRaftCluster = useStudioStore((s) => s.addRaftCluster);
  const loadReferenceLab = useStudioStore((s) => s.loadReferenceLab);
  const refreshSavedExperiments = useStudioStore((s) => s.refreshSavedExperiments);
  const loadSavedExperiment = useStudioStore((s) => s.loadSavedExperiment);
  const loadSavedDefinitionOnly = useStudioStore((s) => s.loadSavedDefinitionOnly);
  const exportRawSavedWorkspaceJson = useStudioStore((s) => s.exportRawSavedWorkspaceJson);
  const duplicateSavedExperiment = useStudioStore((s) => s.duplicateSavedExperiment);
  const deleteSavedExperiment = useStudioStore((s) => s.deleteSavedExperiment);

  const captureCheckpoint = useStudioStore((s) => s.captureCheckpoint);
  const restoreCheckpoint = useStudioStore((s) => s.restoreCheckpoint);
  const setCheckpointPinned = useStudioStore((s) => s.setCheckpointPinned);
  const deleteCheckpoint = useStudioStore((s) => s.deleteCheckpoint);
  const openForkModal = useStudioStore((s) => s.openForkModal);
  const switchBranch = useStudioStore((s) => s.switchBranch);
  const deleteBranch = useStudioStore((s) => s.deleteBranch);
  const runBranchComparison = useStudioStore((s) => s.runBranchComparison);
  const exportBranchAsExperiment = useStudioStore((s) => s.exportBranchAsExperiment);

  useEffect(() => {
    void refreshSavedExperiments();
  }, [refreshSavedExperiments]);

  const isTrunkEditable = runStatus === "IDLE" && activeBranchId === "trunk";
  const isNondeterministicAbort =
    runStatus === "ABORTED_SAFETY_TIMEOUT" ||
    runStatus === "ABORTED_USER_CANCEL" ||
    runStatus === "FAILED_INTERNAL";

  const normalizedQuery = searchQuery.trim().toLowerCase();
  const filteredPalette = PALETTE_ITEMS.filter(
    (item) =>
      normalizedQuery.length === 0 ||
      item.title.toLowerCase().includes(normalizedQuery) ||
      item.description.toLowerCase().includes(normalizedQuery)
  );

  const childParentCkptIds = useMemo(() => {
    const ids = new Set<string>();
    for (const b of branches) {
      if (b.forkCheckpointId) ids.add(b.forkCheckpointId);
    }
    return ids;
  }, [branches]);

  const maxTimelineUs = useMemo(() => {
    let maxT = 1;
    for (const b of branches) {
      maxT = Math.max(maxT, b.lastVirtualTimeUs, b.outcomeSummary?.endTimeUs ?? 0);
    }
    for (const c of checkpoints) {
      maxT = Math.max(maxT, c.virtualTimeUs);
    }
    return maxT;
  }, [branches, checkpoints]);

  const treeRows = branches.length > 0 ? branches : [];
  const treeHeight = Math.max(88, treeRows.length * 26 + 18);

  const handleExportBranchDownload = async (branchId: string) => {
    const exp = await exportBranchAsExperiment(branchId);
    if (!exp) return;
    const json = JSON.stringify(exp, null, 2);
    const blob = new Blob([json], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `${exp.metadata.id}.paradox.json`;
    link.click();
    URL.revokeObjectURL(url);
  };

  return (
    <aside className="zone-sidebar" aria-label="Component Library, Checkpoints and Branches">
      <div className="tabs-row" role="tablist" aria-label="Sidebar mode">
        <button
          type="button"
          role="tab"
          aria-selected={leftSidebarTab === "catalog"}
          className={leftSidebarTab === "catalog" ? "tab-btn tab-btn-active" : "tab-btn"}
          onClick={() => {
            setLeftSidebarTab("catalog");
          }}
        >
          Catalog & Labs
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={leftSidebarTab === "tree"}
          className={leftSidebarTab === "tree" ? "tab-btn tab-btn-active" : "tab-btn"}
          onClick={() => {
            setLeftSidebarTab("tree");
          }}
        >
          Branches ({branches.length || 1}/{checkpoints.length})
        </button>
      </div>

      {leftSidebarTab === "catalog" ? (
        <>
          <section className="panel-section">
            <h2 className="panel-heading">
              <span>Component Palette</span>
              <span className="mono">{isTrunkEditable ? "Editable" : "Locked"}</span>
            </h2>

            <search>
              <label htmlFor="palette-search-input" className="visually-hidden">
                Filter components
              </label>
              <input
                id="palette-search-input"
                type="search"
                className="input-field w-full mb-8"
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
                  disabled={!isTrunkEditable}
                  onClick={() => {
                    addNode(item.kind);
                  }}
                >
                  <span className="palette-card-title">+ {item.title}</span>
                  <span className="palette-card-desc">{item.description}</span>
                </button>
              ))}
            </div>

            {isTrunkEditable && (
              <div className="item-actions mt-8" role="group" aria-label="Quick fixed Raft cluster templates">
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => {
                    addRaftCluster(3);
                  }}
                >
                  + 3-Node Raft Cluster
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => {
                    addRaftCluster(5);
                  }}
                >
                  + 5-Node Raft Cluster
                </button>
              </div>
            )}

            {!isTrunkEditable && (
              <p className="item-card-meta mt-8">
                Reset simulation on trunk to add components/links, or use Fork & Mutate.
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
              <p className="item-card-meta mono mb-6">
                Storage: {formatBytes(storageQuota.usageBytes)} / {formatBytes(storageQuota.quotaBytes)}
              </p>
            )}

            {storageStatusMessage && <p className="notice-box mb-8">{storageStatusMessage}</p>}

            {savedExperiments.length === 0 ? (
              <p className="item-card-meta">No locally saved experiments yet. Click Save in the top bar.</p>
            ) : (
              <ul className="list-stack">
                {savedExperiments.map((rec) => (
                  <li key={rec.id} className="item-card">
                    <div className="item-card-header">
                      <p className="item-card-title">{rec.name}</p>
                      {rec.hasWorkspaceTree && (
                        <span className="badge badge-branch">
                          {rec.branchCount ?? 1}br/{rec.checkpointCount ?? 0}ck
                        </span>
                      )}
                    </div>
                    <p className="item-card-meta mono">
                      {rec.id} · {formatBytes(rec.byteSize)}
                    </p>
                    {rec.invalid && rec.invalidReason && (
                      <p className="item-card-meta">Invalid schema: {rec.invalidReason}</p>
                    )}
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
                      {(incompatibleWorkspaceId === rec.id || rec.invalid) && (
                        <>
                          {!rec.invalid && (
                            <button
                              type="button"
                              className="btn btn-sm"
                              onClick={() => {
                                void loadSavedDefinitionOnly(rec.id);
                              }}
                            >
                              Open Def Only
                            </button>
                          )}
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={() => {
                              void exportRawSavedWorkspaceJson(rec.id).then((raw) => {
                                if (!raw) return;
                                const blob = new Blob([raw], { type: "application/json" });
                                const url = URL.createObjectURL(blob);
                                const a = document.createElement("a");
                                a.href = url;
                                a.download = `${rec.id}.raw-backup.json`;
                                a.click();
                                URL.revokeObjectURL(url);
                              });
                            }}
                          >
                            Export Raw
                          </button>
                        </>
                      )}
                      {!rec.invalid && (
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() => {
                            void duplicateSavedExperiment(rec.id);
                          }}
                        >
                          Duplicate
                        </button>
                      )}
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
        </>
      ) : (
        <>
          <section className="panel-section">
            <div className="panel-heading">
              <span>Timeline & Fork Tree</span>
              <button
                type="button"
                className="btn btn-sm btn-primary"
                disabled={workerBusy || isNondeterministicAbort}
                onClick={() => {
                  void captureCheckpoint();
                }}
              >
                + Checkpoint
              </button>
            </div>

            {treeRows.length === 0 ? (
              <p className="item-card-meta">
                Run or capture a checkpoint to populate the branch timeline tree.
              </p>
            ) : (
              <svg
                role="img"
                aria-label="Simulation timeline branch and checkpoint tree"
                viewBox={`0 0 248 ${String(treeHeight)}`}
                className="branch-tree-svg"
              >
                {treeRows.map((branch, idx) => {
                  const y = 16 + idx * 26;
                  const xStart = 12 + (branch.forkVirtualTimeUs / maxTimelineUs) * 212;
                  const xEnd = Math.max(xStart + 6, 12 + (branch.lastVirtualTimeUs / maxTimelineUs) * 212);
                  const parentIdx = branch.parentBranchId
                    ? treeRows.findIndex((b) => b.branchId === branch.parentBranchId)
                    : -1;
                  const parentY = parentIdx >= 0 ? 16 + parentIdx * 26 : y;
                  const isActive = branch.branchId === activeBranchId;

                  return (
                    <g key={branch.branchId}>
                      {parentIdx >= 0 && (
                        <path
                          d={`M ${String(xStart.toFixed(1))} ${String(parentY)} L ${String(xStart.toFixed(1))} ${String(y)}`}
                          stroke="#f59e0b"
                          strokeWidth={1.5}
                          strokeDasharray="3 2"
                          fill="none"
                        />
                      )}
                      <line
                        x1={xStart}
                        y1={y}
                        x2={xEnd}
                        y2={y}
                        stroke={isActive ? "#38bdf8" : "#4b5563"}
                        strokeWidth={isActive ? 2.5 : 1.75}
                      />
                      <text x={12} y={y - 5} fill={isActive ? "#7dd3fc" : "#9aa4b2"} fontSize={8.5}>
                        {branch.branchId}
                      </text>
                    </g>
                  );
                })}

                {checkpoints.map((ckpt) => {
                  const bIdx = treeRows.findIndex((b) => b.branchId === ckpt.branchId);
                  if (bIdx < 0) return null;
                  const x = 12 + (ckpt.virtualTimeUs / maxTimelineUs) * 212;
                  const y = 16 + bIdx * 26;
                  const fill =
                    ckpt.kind === "BRANCH_BASE"
                      ? "#f59e0b"
                      : ckpt.kind === "AUTO"
                        ? "#64748b"
                        : "#38bdf8";
                  return (
                    <circle
                      key={ckpt.checkpointId}
                      cx={x}
                      cy={y}
                      r={ckpt.pinned ? 4.2 : 3.2}
                      fill={fill}
                      stroke="#0b0d10"
                      strokeWidth={1}
                    >
                      <title>
                        {ckpt.label} ({ckpt.kind})
                      </title>
                    </circle>
                  );
                })}
              </svg>
            )}
          </section>

          <section className="panel-section">
            <h2 className="panel-heading">
              <span>Branches</span>
              <span className="mono">{branches.length}</span>
            </h2>

            {branches.length === 0 ? (
              <p className="item-card-meta">Only base trunk loaded (IDLE).</p>
            ) : (
              <ul className="list-stack" data-testid="branches-list">
                {branches.map((branch) => {
                  const isActive = branch.branchId === activeBranchId;
                  return (
                    <li key={branch.branchId} className={isActive ? "item-card item-card-active" : "item-card"}>
                      <div className="item-card-header">
                        <p className="item-card-title">{branch.name}</p>
                        <span className={isActive ? "badge badge-branch" : "badge"}>
                          {isActive ? "ACTIVE" : branch.status}
                        </span>
                      </div>
                      <p className="item-card-meta mono">
                        id:{branch.branchId} · t={formatSimTimeMs(branch.lastVirtualTimeUs)} · mut:{branch.appliedMutations.length}
                      </p>
                      {branch.appliedMutations.length > 0 && (
                        <p className="item-card-meta">
                          {branch.appliedMutations.map((m) => m.summary).join(" | ")}
                        </p>
                      )}
                      <div className="item-actions">
                        {!isActive && (
                          <button
                            type="button"
                            className="btn btn-sm"
                            disabled={workerBusy}
                            onClick={() => {
                              void switchBranch(branch.branchId);
                            }}
                          >
                            Switch
                          </button>
                        )}
                        {branch.branchId !== "trunk" && (
                          <button
                            type="button"
                            className="btn btn-sm btn-primary"
                            disabled={workerBusy}
                            onClick={() => {
                              void runBranchComparison("trunk", branch.branchId);
                            }}
                          >
                            Compare vs Trunk
                          </button>
                        )}
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() => {
                            void handleExportBranchDownload(branch.branchId);
                          }}
                        >
                          Export
                        </button>
                        {branch.branchId !== "trunk" && (
                          <button
                            type="button"
                            className="btn btn-sm btn-danger"
                            disabled={workerBusy}
                            onClick={() => {
                              void deleteBranch(branch.branchId, true);
                            }}
                          >
                            Delete
                          </button>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>

          <section className="panel-section">
            <h2 className="panel-heading">
              <span>Checkpoints</span>
              <span className="mono">{checkpoints.length}</span>
            </h2>

            {checkpoints.length === 0 ? (
              <p className="item-card-meta">No checkpoints captured yet. Click Checkpoint or press C.</p>
            ) : (
              <ul className="list-stack" data-testid="checkpoints-list">
                {checkpoints.map((ckpt) => {
                  const hasChildFork = childParentCkptIds.has(ckpt.checkpointId);
                  return (
                    <li key={ckpt.checkpointId} className="item-card">
                      <div className="item-card-header">
                        <p className="item-card-title">{ckpt.label}</p>
                        <span className={ckpt.kind === "AUTO" ? "badge badge-idle" : "badge badge-branch"}>
                          {ckpt.kind}
                        </span>
                      </div>
                      <p className="item-card-meta mono">
                        {ckpt.branchId} · {formatSimTimeMs(ckpt.virtualTimeUs)} · ev:{ckpt.eventsProcessed} ·{" "}
                        {formatBytes(ckpt.snapshotByteSize)}
                      </p>
                      <p className="item-card-meta mono">
                        sha:{ckpt.snapshotDigest.slice(0, 12)} {ckpt.pinned ? "· PINNED" : ""}
                      </p>

                      {confirmCascadeCkptId === ckpt.checkpointId && (
                        <div className="notice-box notice-box-warn mt-6">
                          <p className="item-card-meta">
                            This checkpoint has dependent child branches. Delete subtree?
                          </p>
                          <div className="item-actions">
                            <button
                              type="button"
                              className="btn btn-sm btn-danger"
                              onClick={() => {
                                setConfirmCascadeCkptId(null);
                                void deleteCheckpoint(ckpt.checkpointId, true);
                              }}
                            >
                              Confirm Cascade Delete
                            </button>
                            <button
                              type="button"
                              className="btn btn-sm"
                              onClick={() => {
                                setConfirmCascadeCkptId(null);
                              }}
                            >
                              Cancel
                            </button>
                          </div>
                        </div>
                      )}

                      <div className="item-actions">
                        <button
                          type="button"
                          className="btn btn-sm"
                          disabled={workerBusy}
                          onClick={() => {
                            void restoreCheckpoint(ckpt.checkpointId);
                          }}
                        >
                          Restore
                        </button>
                        <button
                          type="button"
                          className="btn btn-sm btn-primary"
                          disabled={workerBusy || isNondeterministicAbort}
                          onClick={() => {
                            openForkModal(ckpt.checkpointId);
                          }}
                        >
                          Fork & Mutate
                        </button>
                        <button
                          type="button"
                          className="btn btn-sm"
                          disabled={workerBusy}
                          onClick={() => {
                            void setCheckpointPinned(ckpt.checkpointId, !ckpt.pinned);
                          }}
                        >
                          {ckpt.pinned ? "Unpin" : "Pin"}
                        </button>
                        <button
                          type="button"
                          className="btn btn-sm btn-danger"
                          disabled={workerBusy}
                          onClick={() => {
                            if (hasChildFork) {
                              setConfirmCascadeCkptId(ckpt.checkpointId);
                            } else {
                              void deleteCheckpoint(ckpt.checkpointId, false);
                            }
                          }}
                        >
                          Delete
                        </button>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>
        </>
      )}
    </aside>
  );
}
