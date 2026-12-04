import { useState } from "react";
import type { FaultDirection, LiveFaultInput } from "@paradox/faults";
import { selectEffectiveExperiment, useStudioStore } from "../../state/studio-store.js";
import { formatSimTimeMs } from "../../state/topology-templates.js";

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
  const [nodeAction, setNodeAction] = useState<"NODE_CRASH" | "NODE_RECOVER">("NODE_CRASH");
  const [linkAction, setLinkAction] = useState<
    "LINK_DISCONNECT" | "LINK_RECONNECT" | "LINK_LATENCY_SPIKE" | "LINK_PACKET_LOSS"
  >("LINK_DISCONNECT");
  const [direction, setDirection] = useState<FaultDirection>("BOTH");
  const [addedLatencyMs, setAddedLatencyMs] = useState<number>(250);
  const [packetLossRate, setPacketLossRate] = useState<number>(0.5);
  const [durationMs, setDurationMs] = useState<string>("");
  const [scheduledAtTimeMs, setScheduledAtTimeMs] = useState<number>(2000);

  const faultableNodes = draftExperiment.nodes.filter((n) => n.kind !== "client");
  const effectiveTargetMode = selectedLinkId ? "link" : selectedNodeId ? "node" : fallbackMode;
  const effectiveNodeId =
    selectedNodeId && faultableNodes.some((n) => n.id === selectedNodeId)
      ? selectedNodeId
      : (faultableNodes[0]?.id ?? "");
  const effectiveLinkId =
    selectedLinkId && draftExperiment.links.some((l) => l.id === selectedLinkId)
      ? selectedLinkId
      : (draftExperiment.links[0]?.id ?? "");

  const isIdle = runStatus === "IDLE";
  const isLive = runStatus === "RUNNING" || runStatus === "PAUSED";
  const isTerminal =
    runStatus === "COMPLETED_BY_CONDITION" ||
    runStatus === "ABORTED_LIMIT_EXCEEDED" ||
    runStatus === "ABORTED_SAFETY_TIMEOUT" ||
    runStatus === "ABORTED_USER_CANCEL";

  const buildFaultInput = ():
    | Extract<
        LiveFaultInput,
        {
          type:
            | "NODE_CRASH"
            | "NODE_RECOVER"
            | "LINK_DISCONNECT"
            | "LINK_RECONNECT"
            | "LINK_LATENCY_SPIKE"
            | "LINK_PACKET_LOSS";
        }
      >
    | null => {
    const parsedDuration =
      durationMs.trim().length > 0 && Number.isFinite(Number(durationMs)) && Number(durationMs) > 0
        ? Number(durationMs)
        : undefined;

    if (effectiveTargetMode === "node") {
      if (!effectiveNodeId) return null;
      return {
        type: nodeAction,
        targetId: effectiveNodeId
      };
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
                value={nodeAction}
                onChange={(e) => {
                  setNodeAction(e.target.value as "NODE_CRASH" | "NODE_RECOVER");
                }}
              >
                <option value="NODE_CRASH">Crash Node (NODE_CRASH)</option>
                <option value="NODE_RECOVER">Recover Node (NODE_RECOVER)</option>
              </select>
            </div>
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
