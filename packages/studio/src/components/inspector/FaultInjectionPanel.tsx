import { useState } from "react";
import type { FaultDirection, LiveFaultInput } from "@paradox/faults";
import {
  MAX_CLOCK_DRIFT_PPM,
  MAX_CLOCK_OFFSET_MS,
  MIN_CLOCK_DRIFT_PPM,
  MIN_CLOCK_OFFSET_MS,
  type DiskIoScope
} from "@paradox/resilience";
import { selectEffectiveExperiment, useStudioStore } from "../../state/studio-store.js";
import { formatSimTimeMs } from "../../state/topology-templates.js";

type NodeFaultAction =
  | "NODE_CRASH"
  | "NODE_RECOVER"
  | "CLOCK_SKEW"
  | "CLOCK_SKEW_RESET"
  | "DISK_SLOW_IO"
  | "DISK_SLOW_IO_RESTORE"
  | "DISK_FAILURE"
  | "DISK_RECOVER";

type LinkFaultAction =
  | "LINK_DISCONNECT"
  | "LINK_RECONNECT"
  | "LINK_LATENCY_SPIKE"
  | "LINK_PACKET_LOSS";

function isStorageTargetKind(kind: string | undefined): boolean {
  return (
    kind === "database" ||
    kind === "replicated_primary" ||
    kind === "replicated_replica" ||
    kind === "message_queue" ||
    kind === "raft_node"
  );
}

function isClockSkewTargetKind(kind: string | undefined): boolean {
  return kind !== undefined && kind !== "client" && kind !== "load_balancer";
}

export function FaultInjectionPanel() {
  const draftExperiment = useStudioStore(selectEffectiveExperiment);
  const runStatus = useStudioStore((s) => s.runStatus);
  const selectedNodeId = useStudioStore((s) => s.selectedNodeId);
  const selectedLinkId = useStudioStore((s) => s.selectedLinkId);
  const recordedCommands = useStudioStore((s) => s.recordedCommands);

  const addScheduledFault = useStudioStore((s) => s.addScheduledFault);
  const removeScheduledFault = useStudioStore((s) => s.removeScheduledFault);
  const injectLiveFault = useStudioStore((s) => s.injectLiveFault);
  const selectNode = useStudioStore((s) => s.selectNode);
  const selectLink = useStudioStore((s) => s.selectLink);

  const [fallbackMode, setFallbackMode] = useState<"node" | "link">(selectedLinkId ? "link" : "node");
  const [nodeAction, setNodeAction] = useState<NodeFaultAction>("NODE_CRASH");
  const [linkAction, setLinkAction] = useState<LinkFaultAction>("LINK_DISCONNECT");
  const [direction, setDirection] = useState<FaultDirection>("BOTH");
  const [addedLatencyMs, setAddedLatencyMs] = useState<number>(250);
  const [packetLossRate, setPacketLossRate] = useState<number>(0.5);
  const [clockOffsetMs, setClockOffsetMs] = useState<number>(500);
  const [clockDriftPpm, setClockDriftPpm] = useState<number>(0);
  const [diskJitterMs, setDiskJitterMs] = useState<number>(10);
  const [diskIoScope, setDiskIoScope] = useState<DiskIoScope>("WRITES_ONLY");
  const [diskFailureMode, setDiskFailureMode] = useState<"FAIL_WRITES" | "FAIL_ALL_IO">("FAIL_WRITES");
  const [durationMs, setDurationMs] = useState<string>("");
  const [scheduledAtTimeMs, setScheduledAtTimeMs] = useState<number>(2000);

  const faultableNodes = draftExperiment.nodes.filter((n) => n.kind !== "client");
  const effectiveTargetMode = selectedLinkId ? "link" : selectedNodeId ? "node" : fallbackMode;
  const effectiveNodeId =
    selectedNodeId && faultableNodes.some((n) => n.id === selectedNodeId)
      ? selectedNodeId
      : (faultableNodes[0]?.id ?? "");
  const effectiveNodeKind = faultableNodes.find((n) => n.id === effectiveNodeId)?.kind;
  const effectiveLinkId =
    selectedLinkId && draftExperiment.links.some((l) => l.id === selectedLinkId)
      ? selectedLinkId
      : (draftExperiment.links[0]?.id ?? "");

  const isClockValidForTarget = isClockSkewTargetKind(effectiveNodeKind);
  const isDiskValidForTarget = isStorageTargetKind(effectiveNodeKind);
  const effectiveNodeAction: NodeFaultAction =
    (nodeAction === "CLOCK_SKEW" || nodeAction === "CLOCK_SKEW_RESET") && !isClockValidForTarget
      ? "NODE_CRASH"
      : (nodeAction === "DISK_SLOW_IO" ||
            nodeAction === "DISK_SLOW_IO_RESTORE" ||
            nodeAction === "DISK_FAILURE" ||
            nodeAction === "DISK_RECOVER") &&
          !isDiskValidForTarget
        ? "NODE_CRASH"
        : nodeAction;

  const isIdle = runStatus === "IDLE";
  const isLive = runStatus === "RUNNING" || runStatus === "PAUSED";
  const isTerminal =
    runStatus === "COMPLETED_BY_CONDITION" ||
    runStatus === "ABORTED_LIMIT_EXCEEDED" ||
    runStatus === "ABORTED_SAFETY_TIMEOUT" ||
    runStatus === "ABORTED_USER_CANCEL" ||
    runStatus === "FAILED_INTERNAL";

  const buildFaultInput = (): LiveFaultInput | null => {
    const parsedDuration =
      durationMs.trim().length > 0 && Number.isFinite(Number(durationMs)) && Number(durationMs) > 0
        ? Number(durationMs)
        : undefined;

    if (effectiveTargetMode === "node") {
      if (!effectiveNodeId) return null;
      switch (effectiveNodeAction) {
        case "NODE_CRASH":
          return { type: "NODE_CRASH", targetId: effectiveNodeId };
        case "NODE_RECOVER":
          return { type: "NODE_RECOVER", targetId: effectiveNodeId };
        case "CLOCK_SKEW":
          return {
            type: "CLOCK_SKEW",
            targetId: effectiveNodeId,
            offsetMs: Math.min(MAX_CLOCK_OFFSET_MS, Math.max(MIN_CLOCK_OFFSET_MS, clockOffsetMs)),
            driftPpm: Math.min(
              MAX_CLOCK_DRIFT_PPM,
              Math.max(MIN_CLOCK_DRIFT_PPM, Math.trunc(clockDriftPpm))
            ),
            ...(parsedDuration !== undefined ? { durationMs: parsedDuration } : {})
          };
        case "CLOCK_SKEW_RESET":
          return { type: "CLOCK_SKEW_RESET", targetId: effectiveNodeId };
        case "DISK_SLOW_IO":
          return {
            type: "DISK_SLOW_IO",
            targetId: effectiveNodeId,
            addedLatencyMs: Math.max(0, addedLatencyMs),
            jitterMs: Math.max(0, diskJitterMs),
            ioScope: diskIoScope,
            ...(parsedDuration !== undefined ? { durationMs: parsedDuration } : {})
          };
        case "DISK_SLOW_IO_RESTORE":
          return { type: "DISK_SLOW_IO_RESTORE", targetId: effectiveNodeId };
        case "DISK_FAILURE":
          return {
            type: "DISK_FAILURE",
            targetId: effectiveNodeId,
            mode: diskFailureMode,
            ...(parsedDuration !== undefined ? { durationMs: parsedDuration } : {})
          };
        case "DISK_RECOVER":
          return { type: "DISK_RECOVER", targetId: effectiveNodeId };
      }
    }

    if (!effectiveLinkId) return null;
    switch (linkAction) {
      case "LINK_DISCONNECT":
        return { type: "LINK_DISCONNECT", targetId: effectiveLinkId, direction };
      case "LINK_RECONNECT":
        return { type: "LINK_RECONNECT", targetId: effectiveLinkId, direction };
      case "LINK_LATENCY_SPIKE":
        return {
          type: "LINK_LATENCY_SPIKE",
          targetId: effectiveLinkId,
          direction,
          addedLatencyMs: Math.max(0, addedLatencyMs),
          ...(parsedDuration !== undefined ? { durationMs: parsedDuration } : {})
        };
      case "LINK_PACKET_LOSS":
        return {
          type: "LINK_PACKET_LOSS",
          targetId: effectiveLinkId,
          direction,
          packetLossRate: Math.min(1, Math.max(0, packetLossRate)),
          ...(parsedDuration !== undefined ? { durationMs: parsedDuration } : {})
        };
    }
  };

  const handleDispatchFault = () => {
    const faultInput = buildFaultInput();
    if (!faultInput) return;

    if (isIdle) {
      const used = new Set(draftExperiment.faults.map((f) => f.id));
      let nextIdx = draftExperiment.faults.length + 1;
      while (used.has(`fault-${String(nextIdx)}`)) {
        nextIdx += 1;
      }
      const id = `fault-${String(nextIdx)}`;
      addScheduledFault({
        ...faultInput,
        id,
        atTimeMs: Math.max(0, scheduledAtTimeMs)
      });
      return;
    }

    if (isLive) {
      void injectLiveFault(faultInput);
    }
  };

  return (
    <div className="form-grid">
      <div className="item-card">
        <p className="item-card-title">{isIdle ? "Schedule Fault (Pre-Run)" : "Live Fault Injection"}</p>
        <p className="item-card-meta">
          {isIdle
            ? "Faults execute deterministically at scheduled virtual time."
            : "Live commands record exact (atTimeUs, afterSeq) boundaries for replay."}
        </p>

        <div className="form-row-2col mt-6">
          <button
            type="button"
            className={effectiveTargetMode === "node" ? "btn btn-sm btn-primary" : "btn btn-sm"}
            onClick={() => {
              setFallbackMode("node");
              selectNode(effectiveNodeId || null);
            }}
          >
            Target: Node
          </button>
          <button
            type="button"
            className={effectiveTargetMode === "link" ? "btn btn-sm btn-primary" : "btn btn-sm"}
            disabled={draftExperiment.links.length === 0}
            onClick={() => {
              setFallbackMode("link");
              selectLink(effectiveLinkId || null);
            }}
          >
            Target: Link
          </button>
        </div>

        {effectiveTargetMode === "node" ? (
          <>
            <div className="form-row">
              <label htmlFor="fault-node-select" className="form-label">
                Node Target
              </label>
              <select
                id="fault-node-select"
                className="select-field mono"
                value={effectiveNodeId}
                onChange={(e) => {
                  selectNode(e.target.value);
                }}
              >
                {faultableNodes.length === 0 ? (
                  <option value="">No crashable nodes</option>
                ) : (
                  faultableNodes.map((n) => (
                    <option key={n.id} value={n.id}>
                      {n.id} ({n.kind})
                    </option>
                  ))
                )}
              </select>
            </div>

            <div className="form-row">
              <label htmlFor="fault-node-action" className="form-label">
                Fault Action
              </label>
              <select
                id="fault-node-action"
                className="select-field"
                value={effectiveNodeAction}
                onChange={(e) => {
                  setNodeAction(e.target.value as NodeFaultAction);
                }}
              >
                <option value="NODE_CRASH">Crash Node (NODE_CRASH)</option>
                <option value="NODE_RECOVER">Recover Node (NODE_RECOVER)</option>
                {isClockValidForTarget && (
                  <>
                    <option value="CLOCK_SKEW">Clock Skew / Drift (CLOCK_SKEW)</option>
                    <option value="CLOCK_SKEW_RESET">Reset Clock Skew (CLOCK_SKEW_RESET)</option>
                  </>
                )}
                {isDiskValidForTarget && (
                  <>
                    <option value="DISK_SLOW_IO">Slow Disk I/O (DISK_SLOW_IO)</option>
                    <option value="DISK_SLOW_IO_RESTORE">Restore Disk Latency (DISK_SLOW_IO_RESTORE)</option>
                    <option value="DISK_FAILURE">Disk Failure (DISK_FAILURE)</option>
                    <option value="DISK_RECOVER">Recover Disk (DISK_RECOVER)</option>
                  </>
                )}
              </select>
            </div>

            {effectiveNodeAction === "CLOCK_SKEW" && (
              <div className="form-row-2col">
                <div className="form-row">
                  <label htmlFor="fault-clock-offset" className="form-label">
                    Clock Offset (ms)
                  </label>
                  <input
                    id="fault-clock-offset"
                    type="number"
                    min={MIN_CLOCK_OFFSET_MS}
                    max={MAX_CLOCK_OFFSET_MS}
                    className="input-field mono"
                    value={clockOffsetMs}
                    onChange={(e) => {
                      const val = Number(e.target.value);
                      if (Number.isFinite(val)) setClockOffsetMs(val);
                    }}
                  />
                </div>
                <div className="form-row">
                  <label htmlFor="fault-clock-drift" className="form-label">
                    Drift (ppm)
                  </label>
                  <input
                    id="fault-clock-drift"
                    type="number"
                    min={MIN_CLOCK_DRIFT_PPM}
                    max={MAX_CLOCK_DRIFT_PPM}
                    className="input-field mono"
                    value={clockDriftPpm}
                    onChange={(e) => {
                      const val = Number(e.target.value);
                      if (Number.isFinite(val)) setClockDriftPpm(Math.trunc(val));
                    }}
                  />
                </div>
                <div className="form-row">
                  <label htmlFor="fault-clock-duration" className="form-label">
                    Duration (ms, opt.)
                  </label>
                  <input
                    id="fault-clock-duration"
                    type="number"
                    min={1}
                    className="input-field mono"
                    value={durationMs}
                    onChange={(e) => {
                      setDurationMs(e.target.value);
                    }}
                  />
                </div>
              </div>
            )}

            {effectiveNodeAction === "DISK_SLOW_IO" && (
              <div className="form-row-2col">
                <div className="form-row">
                  <label htmlFor="fault-disk-lat" className="form-label">
                    Added Disk Latency (ms)
                  </label>
                  <input
                    id="fault-disk-lat"
                    type="number"
                    min={0}
                    className="input-field mono"
                    value={addedLatencyMs}
                    onChange={(e) => {
                      setAddedLatencyMs(Math.max(0, Number(e.target.value) || 0));
                    }}
                  />
                </div>
                <div className="form-row">
                  <label htmlFor="fault-disk-jitter" className="form-label">
                    Disk Jitter (ms)
                  </label>
                  <input
                    id="fault-disk-jitter"
                    type="number"
                    min={0}
                    className="input-field mono"
                    value={diskJitterMs}
                    onChange={(e) => {
                      setDiskJitterMs(Math.max(0, Number(e.target.value) || 0));
                    }}
                  />
                </div>
                <div className="form-row">
                  <label htmlFor="fault-disk-scope" className="form-label">
                    I/O Scope
                  </label>
                  <select
                    id="fault-disk-scope"
                    className="select-field mono"
                    value={diskIoScope}
                    onChange={(e) => {
                      setDiskIoScope(e.target.value as DiskIoScope);
                    }}
                  >
                    <option value="WRITES_ONLY">WRITES_ONLY</option>
                    <option value="ALL_IO">ALL_IO</option>
                  </select>
                </div>
                <div className="form-row">
                  <label htmlFor="fault-disk-duration" className="form-label">
                    Duration (ms, opt.)
                  </label>
                  <input
                    id="fault-disk-duration"
                    type="number"
                    min={1}
                    className="input-field mono"
                    value={durationMs}
                    onChange={(e) => {
                      setDurationMs(e.target.value);
                    }}
                  />
                </div>
              </div>
            )}

            {effectiveNodeAction === "DISK_FAILURE" && (
              <div className="form-row-2col">
                <div className="form-row">
                  <label htmlFor="fault-disk-mode" className="form-label">
                    Disk Failure Mode
                  </label>
                  <select
                    id="fault-disk-mode"
                    className="select-field mono"
                    value={diskFailureMode}
                    onChange={(e) => {
                      setDiskFailureMode(e.target.value as "FAIL_WRITES" | "FAIL_ALL_IO");
                    }}
                  >
                    <option value="FAIL_WRITES">FAIL_WRITES</option>
                    <option value="FAIL_ALL_IO">FAIL_ALL_IO</option>
                  </select>
                </div>
                <div className="form-row">
                  <label htmlFor="fault-disk-fail-duration" className="form-label">
                    Duration (ms, opt.)
                  </label>
                  <input
                    id="fault-disk-fail-duration"
                    type="number"
                    min={1}
                    className="input-field mono"
                    value={durationMs}
                    onChange={(e) => {
                      setDurationMs(e.target.value);
                    }}
                  />
                </div>
              </div>
            )}
          </>
        ) : (
          <>
            <div className="form-row">
              <label htmlFor="fault-link-select" className="form-label">
                Bidirectional Link Target
              </label>
              <select
                id="fault-link-select"
                className="select-field mono"
                value={effectiveLinkId}
                onChange={(e) => {
                  selectLink(e.target.value);
                }}
              >
                {draftExperiment.links.map((l) => (
                  <option key={l.id} value={l.id}>
                    {l.id} ({l.sourceId} ⇄ {l.targetId})
                  </option>
                ))}
              </select>
            </div>

            <div className="form-row-2col">
              <div className="form-row">
                <label htmlFor="fault-link-action" className="form-label">
                  Fault Type
                </label>
                <select
                  id="fault-link-action"
                  className="select-field"
                  value={linkAction}
                  onChange={(e) => {
                    setLinkAction(
                      e.target.value as
                        | "LINK_DISCONNECT"
                        | "LINK_RECONNECT"
                        | "LINK_LATENCY_SPIKE"
                        | "LINK_PACKET_LOSS"
                    );
                  }}
                >
                  <option value="LINK_DISCONNECT">Disconnect</option>
                  <option value="LINK_RECONNECT">Reconnect</option>
                  <option value="LINK_LATENCY_SPIKE">Latency Spike</option>
                  <option value="LINK_PACKET_LOSS">Packet Loss</option>
                </select>
              </div>

              <div className="form-row">
                <label htmlFor="fault-direction-select" className="form-label">
                  Direction (Default BOTH)
                </label>
                <select
                  id="fault-direction-select"
                  className="select-field mono"
                  value={direction}
                  onChange={(e) => {
                    setDirection(e.target.value as FaultDirection);
                  }}
                >
                  <option value="BOTH">BOTH</option>
                  <option value="FORWARD">FORWARD</option>
                  <option value="REVERSE">REVERSE</option>
                </select>
              </div>
            </div>

            {linkAction === "LINK_LATENCY_SPIKE" && (
              <div className="form-row-2col">
                <div className="form-row">
                  <label htmlFor="fault-latency-ms" className="form-label">
                    Added Latency (ms)
                  </label>
                  <input
                    id="fault-latency-ms"
                    type="number"
                    min={0}
                    className="input-field mono"
                    value={addedLatencyMs}
                    onChange={(e) => {
                      setAddedLatencyMs(Number(e.target.value) || 0);
                    }}
                  />
                </div>
                <div className="form-row">
                  <label htmlFor="fault-lat-duration" className="form-label">
                    Duration (ms, opt.)
                  </label>
                  <input
                    id="fault-lat-duration"
                    type="number"
                    min={1}
                    className="input-field mono"
                    value={durationMs}
                    onChange={(e) => {
                      setDurationMs(e.target.value);
                    }}
                  />
                </div>
              </div>
            )}

            {linkAction === "LINK_PACKET_LOSS" && (
              <div className="form-row-2col">
                <div className="form-row">
                  <label htmlFor="fault-loss-rate" className="form-label">
                    Packet Loss (0..1)
                  </label>
                  <input
                    id="fault-loss-rate"
                    type="number"
                    min={0}
                    max={1}
                    step={0.05}
                    className="input-field mono"
                    value={packetLossRate}
                    onChange={(e) => {
                      setPacketLossRate(Number(e.target.value) || 0);
                    }}
                  />
                </div>
                <div className="form-row">
                  <label htmlFor="fault-loss-duration" className="form-label">
                    Duration (ms, opt.)
                  </label>
                  <input
                    id="fault-loss-duration"
                    type="number"
                    min={1}
                    className="input-field mono"
                    value={durationMs}
                    onChange={(e) => {
                      setDurationMs(e.target.value);
                    }}
                  />
                </div>
              </div>
            )}
          </>
        )}

        {isIdle && (
          <div className="form-row">
            <label htmlFor="fault-at-time-ms" className="form-label">
              Trigger at Virtual Time (ms)
            </label>
            <input
              id="fault-at-time-ms"
              type="number"
              min={0}
              className="input-field mono"
              value={scheduledAtTimeMs}
              onChange={(e) => {
                setScheduledAtTimeMs(Math.max(0, Number(e.target.value) || 0));
              }}
            />
          </div>
        )}

        <button
          type="button"
          className="btn btn-danger"
          disabled={isTerminal || (effectiveTargetMode === "node" ? !effectiveNodeId : !effectiveLinkId)}
          onClick={handleDispatchFault}
        >
          {isIdle ? "Schedule Fault" : isLive ? "Inject Live Fault Now" : "Reset Simulation First"}
        </button>
      </div>

      <div>
        <h3 className="panel-heading">
          <span>Scheduled Faults</span>
          <span className="mono">{draftExperiment.faults.length}</span>
        </h3>
        {draftExperiment.faults.length === 0 ? (
          <p className="item-card-meta">No pre-scheduled faults.</p>
        ) : (
          <ul className="list-stack">
            {draftExperiment.faults.map((f) => (
              <li key={f.id} className="item-card">
                <div className="item-card-header">
                  <span className="badge badge-warn mono">{f.atTimeMs} ms</span>
                  {"direction" in f && f.direction && <span className="badge mono">{f.direction}</span>}
                </div>
                <p className="item-card-meta mono">
                  {f.type} → {f.targetId}
                </p>
                {isIdle && (
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => {
                      removeScheduledFault(f.id);
                    }}
                  >
                    Remove
                  </button>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>

      {recordedCommands.length > 0 && (
        <div>
          <h3 className="panel-heading">
            <span>Recorded Live Commands</span>
            <span className="mono">{recordedCommands.length}</span>
          </h3>
          <ul className="list-stack">
            {recordedCommands.map((cmd) => (
              <li key={cmd.commandSeq} className="item-card">
                <div className="item-card-header mono">
                  <span className="badge">#{cmd.commandSeq}</span>
                  <span className="item-card-meta">{formatSimTimeMs(cmd.atTimeUs)}</span>
                </div>
                <p className="item-card-meta mono">
                  {cmd.action.kind} → {cmd.action.targetId} (afterSeq:{cmd.afterSeq})
                </p>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
