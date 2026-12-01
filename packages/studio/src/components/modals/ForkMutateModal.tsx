import { useEffect, useMemo, useRef, useState } from "react";
import type { BranchMutation } from "@paradox/branching";
import type { FaultDirection } from "@paradox/faults";
import { selectEffectiveExperiment, useStudioStore } from "../../state/studio-store.js";
import { createDefaultNode, formatSimTimeMs } from "../../state/topology-templates.js";
import type { CheckpointSummary } from "../../types/worker-protocol.js";

type MutationComposerCategory =
  | "node_capacity"
  | "node_processing"
  | "workload"
  | "link_params"
  | "lb_targets"
  | "future_fault_add"
  | "future_fault_remove"
  | "topology_add_remove";

export function ForkMutateModal() {
  const forkModalCheckpointId = useStudioStore((s) => s.forkModalCheckpointId);
  const checkpoints = useStudioStore((s) => s.checkpoints);
  const closeForkModal = useStudioStore((s) => s.closeForkModal);
  const dialogRef = useRef<HTMLDialogElement>(null);

  const ckpt = useMemo(
    () => checkpoints.find((c) => c.checkpointId === forkModalCheckpointId) ?? null,
    [checkpoints, forkModalCheckpointId]
  );

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    dialog.setAttribute("closedby", "any");

    if (forkModalCheckpointId !== null && !dialog.open) {
      dialog.showModal();
    } else if (forkModalCheckpointId === null && dialog.open) {
      dialog.close();
    }
  }, [forkModalCheckpointId]);

  const handleClose = () => {
    if (dialogRef.current) dialogRef.current.returnValue = "";
    closeForkModal();
  };

  return (
    <dialog
      ref={dialogRef}
      className="paradox-dialog fork-dialog"
      aria-labelledby="fork-modal-title"
      onClose={handleClose}
    >
      {ckpt && <ForkMutateDialogForm key={ckpt.checkpointId} ckpt={ckpt} onClose={handleClose} />}
    </dialog>
  );
}

function ForkMutateDialogForm({
  ckpt,
  onClose
}: {
  readonly ckpt: CheckpointSummary;
  readonly onClose: () => void;
}) {
  const effectiveExperiment = useStudioStore(selectEffectiveExperiment);
  const workerBusy = useStudioStore((s) => s.workerBusy);
  const workerError = useStudioStore((s) => s.workerError);
  const forkAndMutateBranch = useStudioStore((s) => s.forkAndMutateBranch);

  const capacityNodes = effectiveExperiment.nodes.filter(
    (n) => n.kind === "app_server" || n.kind === "database"
  );
  const clientNodes = effectiveExperiment.nodes.filter((n) => n.kind === "client");
  const lbNodes = effectiveExperiment.nodes.filter((n) => n.kind === "load_balancer");

  const firstCap = capacityNodes[0];
  const firstLink = effectiveExperiment.links[0];
  const firstLb = lbNodes[0];
  const forkTimeMs = Math.ceil(ckpt.virtualTimeUs / 1000);
  const futureFaultCandidates = effectiveExperiment.faults.filter((f) => f.atTimeMs >= forkTimeMs);

  const [branchName, setBranchName] = useState(`branch-${String(ckpt.eventsProcessed)}`);
  const [category, setCategory] = useState<MutationComposerCategory>("node_capacity");
  const [runImmediately, setRunImmediately] = useState(true);
  const [queuedMutations, setQueuedMutations] = useState<BranchMutation[]>([]);
  const [localError, setLocalError] = useState<string | null>(null);

  const [selectedNodeId, setSelectedNodeId] = useState<string>(
    firstCap?.id ?? effectiveExperiment.nodes[0]?.id ?? ""
  );
  const [capConcurrency, setCapConcurrency] = useState<string>(
    firstCap?.kind === "app_server"
      ? String(firstCap.config.maxConcurrency)
      : firstCap?.kind === "database"
        ? String(firstCap.config.maxConnections)
        : "8"
  );
  const [capQueueDepth, setCapQueueDepth] = useState<string>(
    firstCap && (firstCap.kind === "app_server" || firstCap.kind === "database")
      ? String(firstCap.config.maxQueueDepth)
      : "16"
  );

  const [procPrimaryMs, setProcPrimaryMs] = useState<string>(
    firstCap?.kind === "app_server"
      ? String(firstCap.config.serviceTimeMs)
      : firstCap?.kind === "database"
        ? String(firstCap.config.readLatencyMs)
        : "8"
  );
  const [procSecondaryMs, setProcSecondaryMs] = useState<string>(
    firstCap?.kind === "database" ? String(firstCap.config.writeLatencyMs) : "16"
  );

  const [workRateRps, setWorkRateRps] = useState<string>("60");
  const [workTimeoutMs, setWorkTimeoutMs] = useState<string>("400");
  const [workReadRatio, setWorkReadRatio] = useState<string>("0.8");

  const [selectedLinkId, setSelectedLinkId] = useState<string>(firstLink?.id ?? "");
  const [linkDirection, setLinkDirection] = useState<FaultDirection>("BOTH");
  const [linkLatencyMs, setLinkLatencyMs] = useState<string>(
    String(firstLink?.forward.baseLatencyMs ?? 2)
  );
  const [linkLossRate, setLinkLossRate] = useState<string>(
    String(firstLink?.forward.packetLossRate ?? 0)
  );
  const [linkConn, setLinkConn] = useState<"CONNECTED" | "DISCONNECTED">(
    firstLink?.forward.connectivity ?? "CONNECTED"
  );

  const [lbTargetNodeId, setLbTargetNodeId] = useState<string>(firstLb?.id ?? "");
  const [lbSelectedTargets, setLbSelectedTargets] = useState<string[]>(
    firstLb?.kind === "load_balancer" ? [...firstLb.config.targets] : []
  );

  const [faultTargetId, setFaultTargetId] = useState<string>(firstLink?.id ?? firstCap?.id ?? "");
  const [faultType, setFaultType] = useState<"NODE_CRASH" | "LINK_DISCONNECT" | "LINK_LATENCY_SPIKE">(
    "LINK_LATENCY_SPIKE"
  );
  const [faultAtMs, setFaultAtMs] = useState<string>(String(forkTimeMs + 250));
  const [faultAddedMs, setFaultAddedMs] = useState<string>("30");
  const [faultToRemoveId, setFaultToRemoveId] = useState<string>(futureFaultCandidates[0]?.id ?? "");

  const [topoAction, setTopoAction] = useState<"ADD_APP_SERVER" | "REMOVE_NODE" | "REMOVE_LINK">(
    "ADD_APP_SERVER"
  );
  const [topoTargetId, setTopoTargetId] = useState<string>(effectiveExperiment.nodes.at(-1)?.id ?? "");

  const handleClose = onClose;

  const handleAddMutationToBatch = () => {
    setLocalError(null);
    let mut: BranchMutation | null = null;

    switch (category) {
      case "node_capacity": {
        const target = effectiveExperiment.nodes.find((n) => n.id === selectedNodeId);
        if (!target || (target.kind !== "app_server" && target.kind !== "database")) {
          setLocalError("Select an Application Server or Database node.");
          return;
        }
        const capNum = Math.trunc(Number(capConcurrency));
        const qNum = Math.trunc(Number(capQueueDepth));
        if (!Number.isFinite(capNum) || capNum < 1 || !Number.isFinite(qNum) || qNum < 0) {
          setLocalError("Capacity must be >= 1 and queue depth >= 0.");
          return;
        }
        mut =
          target.kind === "app_server"
            ? { kind: "UPDATE_NODE_CAPACITY", targetId: target.id, maxConcurrency: capNum, maxQueueDepth: qNum }
            : { kind: "UPDATE_NODE_CAPACITY", targetId: target.id, maxConnections: capNum, maxQueueDepth: qNum };
        break;
      }

      case "node_processing": {
        const target = effectiveExperiment.nodes.find((n) => n.id === selectedNodeId);
        if (!target || (target.kind !== "app_server" && target.kind !== "database")) {
          setLocalError("Select an Application Server or Database node.");
          return;
        }
        const p1 = Number(procPrimaryMs);
        const p2 = Number(procSecondaryMs);
        if (!Number.isFinite(p1) || p1 < 0 || !Number.isFinite(p2) || p2 < 0) {
          setLocalError("Latency values must be finite non-negative numbers.");
          return;
        }
        mut =
          target.kind === "app_server"
            ? { kind: "UPDATE_NODE_PROCESSING", targetId: target.id, serviceTimeMs: p1 }
            : { kind: "UPDATE_NODE_PROCESSING", targetId: target.id, readLatencyMs: p1, writeLatencyMs: p2 };
        break;
      }

      case "workload": {
        const target = clientNodes.find((n) => n.id === selectedNodeId) ?? clientNodes[0];
        if (!target) {
          setLocalError("No client node found in topology.");
          return;
        }
        const rate = Number(workRateRps);
        const tmo = Number(workTimeoutMs);
        const ratio = Number(workReadRatio);
        if (!(rate > 0) || !(tmo > 0) || ratio < 0 || ratio > 1) {
          setLocalError("Enter valid rateRps > 0, timeoutMs > 0, and readRatio in [0, 1].");
          return;
        }
        mut = {
          kind: "UPDATE_WORKLOAD_CONFIG",
          targetId: target.id,
          rateRps: rate,
          requestTimeoutMs: tmo,
          readRatio: ratio
        };
        break;
      }

      case "link_params": {
        if (!selectedLinkId) {
          setLocalError("Select a network link.");
          return;
        }
        const lat = Number(linkLatencyMs);
        const loss = Number(linkLossRate);
        if (lat < 0 || loss < 0 || loss > 1) {
          setLocalError("Base latency must be >= 0 and loss rate in [0, 1].");
          return;
        }
        mut = {
          kind: "UPDATE_LINK_PARAMS",
          targetId: selectedLinkId,
          direction: linkDirection,
          baseLatencyMs: lat,
          packetLossRate: loss,
          connectivity: linkConn
        };
        break;
      }

      case "lb_targets": {
        if (!lbTargetNodeId || lbSelectedTargets.length === 0) {
          setLocalError("Select a load balancer and at least one backend target.");
          return;
        }
        mut = {
          kind: "UPDATE_LB_CONFIG",
          targetId: lbTargetNodeId,
          targets: lbSelectedTargets
        };
        break;
      }

      case "future_fault_add": {
        const atMs = Number(faultAtMs);
        if (!faultTargetId || !Number.isFinite(atMs) || atMs < forkTimeMs) {
          setLocalError(`Future fault time (${String(atMs)}ms) cannot precede fork time (${String(forkTimeMs)}ms).`);
          return;
        }
        const newId = `branch-fault-${String(queuedMutations.length + 1)}-${String(Date.now()).slice(-4)}`;
        mut =
          faultType === "NODE_CRASH"
            ? { kind: "ADD_FUTURE_FAULT", fault: { id: newId, atTimeMs: atMs, type: "NODE_CRASH", targetId: faultTargetId } }
            : faultType === "LINK_DISCONNECT"
              ? {
                  kind: "ADD_FUTURE_FAULT",
                  fault: { id: newId, atTimeMs: atMs, type: "LINK_DISCONNECT", targetId: faultTargetId, direction: "BOTH" }
                }
              : {
                  kind: "ADD_FUTURE_FAULT",
                  fault: {
                    id: newId,
                    atTimeMs: atMs,
                    type: "LINK_LATENCY_SPIKE",
                    targetId: faultTargetId,
                    direction: "BOTH",
                    addedLatencyMs: Number(faultAddedMs) || 25,
                    durationMs: 1000
                  }
                };
        break;
      }

      case "future_fault_remove": {
        if (!faultToRemoveId) {
          setLocalError("No removable future scheduled fault selected.");
          return;
        }
        mut = { kind: "REMOVE_FUTURE_FAULT", faultId: faultToRemoveId };
        break;
      }

      case "topology_add_remove": {
        if (topoAction === "ADD_APP_SERVER") {
          const newNode = createDefaultNode("app_server", effectiveExperiment.nodes);
          mut = { kind: "ADD_NODE", node: newNode };
        } else if (topoAction === "REMOVE_NODE") {
          if (!topoTargetId) return;
          mut = { kind: "REMOVE_NODE", targetId: topoTargetId };
        } else {
          if (!selectedLinkId) return;
          mut = { kind: "REMOVE_LINK", targetId: selectedLinkId };
        }
        break;
      }
    }

    if (mut) {
      setQueuedMutations((prev) => [...prev, mut]);
    }
  };

  const handleSubmitFork = async () => {
    if (!ckpt) return;
    setLocalError(null);
    const trimmed = branchName.trim();
    if (!trimmed) {
      setLocalError("Branch name is required.");
      return;
    }
    const created = await forkAndMutateBranch({
      parentCheckpointId: ckpt.checkpointId,
      name: trimmed,
      mutations: queuedMutations,
      runImmediately
    });
    if (!created) {
      setLocalError("Fork rejected — check validation errors above.");
    }
  };

  return (
    <>
      <div className="dialog-header">
        <h1 id="fork-modal-title" className="dialog-title">
          Fork & Mutate Experiment Branch
        </h1>
        <button type="button" className="btn btn-sm" onClick={handleClose}>
          Close
        </button>
      </div>

      <div className="dialog-body">
        <div className="notice-box">
          <strong>Parent Checkpoint:</strong> <span className="mono">{ckpt.label}</span> ({ckpt.branchId} @{" "}
          <span className="mono">{formatSimTimeMs(ckpt.virtualTimeUs)}</span> · ev:{ckpt.eventsProcessed})
        </div>

        <div className="form-row">
          <label htmlFor="fork-branch-name-input" className="form-label">
            New Branch Name
          </label>
          <input
            id="fork-branch-name-input"
            type="text"
            className="input-field"
            value={branchName}
            onChange={(e) => setBranchName(e.target.value)}
          />
        </div>

        <section className="item-card">
          <h2 className="item-card-title">Compose Explicit Branch Mutation</h2>

          <div className="form-row">
            <label htmlFor="mutation-category-select" className="form-label">
              Mutation Type
            </label>
            <select
              id="mutation-category-select"
              className="select-field"
              value={category}
              onChange={(e) => setCategory(e.target.value as MutationComposerCategory)}
            >
              <option value="node_capacity">Scale Node Capacity / Queue Depth</option>
              <option value="node_processing">Modify Node Processing / DB Latency</option>
              <option value="workload">Modify Client Traffic Rate / Timeout</option>
              <option value="link_params">Modify Link Latency / Loss / Connectivity</option>
              <option value="lb_targets">Reconfigure Load Balancer Targets</option>
              <option value="future_fault_add">Add Future Fault (t &gt;= fork)</option>
              <option value="future_fault_remove">Remove Un-fired Future Fault</option>
              <option value="topology_add_remove">Add App Server / Remove Entity</option>
            </select>
          </div>

          {(category === "node_capacity" || category === "node_processing") && (
            <>
              <div className="form-row">
                <label htmlFor="mut-cap-node" className="form-label">
                  Target Node
                </label>
                <select
                  id="mut-cap-node"
                  className="select-field mono"
                  value={selectedNodeId}
                  onChange={(e) => setSelectedNodeId(e.target.value)}
                >
                  {capacityNodes.map((n) => (
                    <option key={n.id} value={n.id}>
                      {n.id} ({n.kind})
                    </option>
                  ))}
                </select>
              </div>
              {category === "node_capacity" ? (
                <div className="divergence-grid">
                  <div className="form-row">
                    <label htmlFor="mut-cap-concurrency" className="form-label">
                      Concurrency / Connections
                    </label>
                    <input
                      id="mut-cap-concurrency"
                      type="number"
                      min={1}
                      className="input-field mono"
                      value={capConcurrency}
                      onChange={(e) => setCapConcurrency(e.target.value)}
                    />
                  </div>
                  <div className="form-row">
                    <label htmlFor="mut-cap-queue" className="form-label">
                      Max Queue Depth
                    </label>
                    <input
                      id="mut-cap-queue"
                      type="number"
                      min={0}
                      className="input-field mono"
                      value={capQueueDepth}
                      onChange={(e) => setCapQueueDepth(e.target.value)}
                    />
                  </div>
                </div>
              ) : (
                <div className="divergence-grid">
                  <div className="form-row">
                    <label htmlFor="mut-proc-primary" className="form-label">
                      Service / Read Latency (ms)
                    </label>
                    <input
                      id="mut-proc-primary"
                      type="number"
                      min={0}
                      className="input-field mono"
                      value={procPrimaryMs}
                      onChange={(e) => setProcPrimaryMs(e.target.value)}
                    />
                  </div>
                  <div className="form-row">
                    <label htmlFor="mut-proc-secondary" className="form-label">
                      Write Latency (DB ms)
                    </label>
                    <input
                      id="mut-proc-secondary"
                      type="number"
                      min={0}
                      className="input-field mono"
                      value={procSecondaryMs}
                      onChange={(e) => setProcSecondaryMs(e.target.value)}
                    />
                  </div>
                </div>
              )}
            </>
          )}

          {category === "workload" && (
            <div className="divergence-grid">
              <div className="form-row">
                <label htmlFor="mut-work-rps" className="form-label">
                  Rate (req/s)
                </label>
                <input
                  id="mut-work-rps"
                  type="number"
                  min={1}
                  className="input-field mono"
                  value={workRateRps}
                  onChange={(e) => setWorkRateRps(e.target.value)}
                />
              </div>
              <div className="form-row">
                <label htmlFor="mut-work-timeout" className="form-label">
                  Timeout (ms)
                </label>
                <input
                  id="mut-work-timeout"
                  type="number"
                  min={1}
                  className="input-field mono"
                  value={workTimeoutMs}
                  onChange={(e) => setWorkTimeoutMs(e.target.value)}
                />
              </div>
              <div className="form-row">
                <label htmlFor="mut-work-read" className="form-label">
                  Read Ratio (0–1)
                </label>
                <input
                  id="mut-work-read"
                  type="number"
                  step={0.05}
                  min={0}
                  max={1}
                  className="input-field mono"
                  value={workReadRatio}
                  onChange={(e) => setWorkReadRatio(e.target.value)}
                />
              </div>
            </div>
          )}

          {category === "link_params" && (
            <div className="divergence-grid">
              <div className="form-row">
                <label htmlFor="mut-link-select" className="form-label">
                  Link
                </label>
                <select
                  id="mut-link-select"
                  className="select-field mono"
                  value={selectedLinkId}
                  onChange={(e) => setSelectedLinkId(e.target.value)}
                >
                  {effectiveExperiment.links.map((l) => (
                    <option key={l.id} value={l.id}>
                      {l.id}
                    </option>
                  ))}
                </select>
              </div>
              <div className="form-row">
                <label htmlFor="mut-link-dir" className="form-label">
                  Direction
                </label>
                <select
                  id="mut-link-dir"
                  className="select-field mono"
                  value={linkDirection}
                  onChange={(e) => setLinkDirection(e.target.value as FaultDirection)}
                >
                  <option value="BOTH">BOTH</option>
                  <option value="FORWARD">FORWARD</option>
                  <option value="REVERSE">REVERSE</option>
                </select>
              </div>
              <div className="form-row">
                <label htmlFor="mut-link-lat" className="form-label">
                  Latency (ms)
                </label>
                <input
                  id="mut-link-lat"
                  type="number"
                  min={0}
                  className="input-field mono"
                  value={linkLatencyMs}
                  onChange={(e) => setLinkLatencyMs(e.target.value)}
                />
              </div>
              <div className="form-row">
                <label htmlFor="mut-link-loss" className="form-label">
                  Loss (0–1)
                </label>
                <input
                  id="mut-link-loss"
                  type="number"
                  step={0.05}
                  min={0}
                  max={1}
                  className="input-field mono"
                  value={linkLossRate}
                  onChange={(e) => setLinkLossRate(e.target.value)}
                />
              </div>
              <div className="form-row">
                <label htmlFor="mut-link-conn" className="form-label">
                  Connectivity
                </label>
                <select
                  id="mut-link-conn"
                  className="select-field mono"
                  value={linkConn}
                  onChange={(e) => setLinkConn(e.target.value as "CONNECTED" | "DISCONNECTED")}
                >
                  <option value="CONNECTED">CONNECTED</option>
                  <option value="DISCONNECTED">DISCONNECTED</option>
                </select>
              </div>
            </div>
          )}

          {category === "lb_targets" && (
            <div className="form-row">
              {lbNodes.length > 1 && (
                <select
                  aria-label="Load Balancer"
                  className="select-field mono mb-6"
                  value={lbTargetNodeId}
                  onChange={(e) => {
                    const nextId = e.target.value;
                    setLbTargetNodeId(nextId);
                    const nextLb = lbNodes.find((n) => n.id === nextId);
                    if (nextLb?.kind === "load_balancer") {
                      setLbSelectedTargets([...nextLb.config.targets]);
                    }
                  }}
                >
                  {lbNodes.map((lb) => (
                    <option key={lb.id} value={lb.id}>
                      {lb.id}
                    </option>
                  ))}
                </select>
              )}
              <span className="form-label">Backends routed by {lbTargetNodeId || "LB"}</span>
              <div className="topbar-group">
                {effectiveExperiment.nodes
                  .filter((n) => n.kind === "app_server")
                  .map((app) => {
                    const checked = lbSelectedTargets.includes(app.id);
                    return (
                      <label key={app.id} className="checkbox-row">
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={(e) => {
                            setLbSelectedTargets((prev) =>
                              e.target.checked ? [...prev, app.id] : prev.filter((id) => id !== app.id)
                            );
                          }}
                        />
                        {app.id}
                      </label>
                    );
                  })}
              </div>
            </div>
          )}

          {category === "future_fault_add" && (
            <div className="divergence-grid">
              <div className="form-row">
                <label htmlFor="mut-fault-type" className="form-label">
                  Fault Type
                </label>
                <select
                  id="mut-fault-type"
                  className="select-field mono"
                  value={faultType}
                  onChange={(e) => setFaultType(e.target.value as typeof faultType)}
                >
                  <option value="LINK_LATENCY_SPIKE">LINK_LATENCY_SPIKE</option>
                  <option value="LINK_DISCONNECT">LINK_DISCONNECT</option>
                  <option value="NODE_CRASH">NODE_CRASH</option>
                </select>
              </div>
              <div className="form-row">
                <label htmlFor="mut-fault-target" className="form-label">
                  Target ID
                </label>
                <select
                  id="mut-fault-target"
                  className="select-field mono"
                  value={faultTargetId}
                  onChange={(e) => setFaultTargetId(e.target.value)}
                >
                  {faultType === "NODE_CRASH"
                    ? effectiveExperiment.nodes
                        .filter((n) => n.kind !== "client")
                        .map((n) => (
                          <option key={n.id} value={n.id}>
                            {n.id}
                          </option>
                        ))
                    : effectiveExperiment.links.map((l) => (
                        <option key={l.id} value={l.id}>
                          {l.id}
                        </option>
                      ))}
                </select>
              </div>
              <div className="form-row">
                <label htmlFor="mut-fault-at" className="form-label">
                  At Time (&gt;= {String(forkTimeMs)} ms)
                </label>
                <input
                  id="mut-fault-at"
                  type="number"
                  min={forkTimeMs}
                  className="input-field mono"
                  value={faultAtMs}
                  onChange={(e) => setFaultAtMs(e.target.value)}
                />
              </div>
              {faultType === "LINK_LATENCY_SPIKE" && (
                <div className="form-row">
                  <label htmlFor="mut-fault-spike" className="form-label">
                    Added Latency (ms)
                  </label>
                  <input
                    id="mut-fault-spike"
                    type="number"
                    min={1}
                    className="input-field mono"
                    value={faultAddedMs}
                    onChange={(e) => setFaultAddedMs(e.target.value)}
                  />
                </div>
              )}
            </div>
          )}

          {category === "future_fault_remove" && (
            <div className="form-row">
              <label htmlFor="mut-fault-remove" className="form-label">
                Un-fired Future Scheduled Fault
              </label>
              <select
                id="mut-fault-remove"
                className="select-field mono"
                value={faultToRemoveId}
                onChange={(e) => setFaultToRemoveId(e.target.value)}
              >
                {futureFaultCandidates.length === 0 ? (
                  <option value="">(None remaining at/after {String(forkTimeMs)}ms)</option>
                ) : (
                  futureFaultCandidates.map((f) => (
                    <option key={f.id} value={f.id}>
                      {f.id} ({f.type} @ {f.atTimeMs}ms)
                    </option>
                  ))
                )}
              </select>
            </div>
          )}

          {category === "topology_add_remove" && (
            <div className="divergence-grid">
              <div className="form-row">
                <label htmlFor="mut-topo-action" className="form-label">
                  Structural Op
                </label>
                <select
                  id="mut-topo-action"
                  className="select-field"
                  value={topoAction}
                  onChange={(e) => setTopoAction(e.target.value as typeof topoAction)}
                >
                  <option value="ADD_APP_SERVER">Add App Server</option>
                  <option value="REMOVE_NODE">Remove Node</option>
                  <option value="REMOVE_LINK">Remove Link</option>
                </select>
              </div>
              {topoAction !== "ADD_APP_SERVER" && (
                <div className="form-row">
                  <label htmlFor="mut-topo-target" className="form-label">
                    Entity ID
                  </label>
                  <select
                    id="mut-topo-target"
                    className="select-field mono"
                    value={topoAction === "REMOVE_LINK" ? selectedLinkId : topoTargetId}
                    onChange={(e) =>
                      topoAction === "REMOVE_LINK"
                        ? setSelectedLinkId(e.target.value)
                        : setTopoTargetId(e.target.value)
                    }
                  >
                    {(topoAction === "REMOVE_LINK" ? effectiveExperiment.links : effectiveExperiment.nodes).map(
                      (item) => (
                        <option key={item.id} value={item.id}>
                          {item.id}
                        </option>
                      )
                    )}
                  </select>
                </div>
              )}
            </div>
          )}

          <div className="item-actions mt-8">
            <button type="button" className="btn btn-sm" onClick={handleAddMutationToBatch}>
              + Queue Mutation
            </button>
          </div>
        </section>

        <section className="item-card">
          <h2 className="item-card-title">Queued Mutation Batch ({queuedMutations.length})</h2>
          {queuedMutations.length === 0 ? (
            <p className="item-card-meta">
              Empty batch creates an identical unmutated verification clone from this checkpoint.
            </p>
          ) : (
            <ul className="list-stack">
              {queuedMutations.map((mut, idx) => (
                <li key={`${mut.kind}-${String(idx)}`} className="item-card mutation-preview-item">
                  <span className="mono">{JSON.stringify(mut)}</span>
                  <button
                    type="button"
                    className="btn btn-sm btn-danger"
                    onClick={() => setQueuedMutations((prev) => prev.filter((_, i) => i !== idx))}
                  >
                    Remove
                  </button>
                </li>
              ))}
            </ul>
          )}

          <label className="checkbox-row mt-8">
            <input
              type="checkbox"
              checked={runImmediately}
              onChange={(e) => setRunImmediately(e.target.checked)}
            />
            Run forked branch to completion immediately
          </label>
        </section>

        {(localError || workerError) && (
          <div className="notice-box notice-box-error" role="alert">
            {localError ?? `${workerError?.code ?? "ERROR"}: ${workerError?.message ?? ""}`}
          </div>
        )}
      </div>

      <div className="dialog-footer">
        <button type="button" className="btn" onClick={handleClose}>
          Cancel
        </button>
        <button
          type="button"
          className="btn btn-primary"
          disabled={workerBusy}
          onClick={() => {
            void handleSubmitFork();
          }}
        >
          Fork & Apply Batch
        </button>
      </div>
    </>
  );
}
