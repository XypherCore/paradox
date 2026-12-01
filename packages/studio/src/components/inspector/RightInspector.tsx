import { selectEffectiveExperiment, useStudioStore, type RightInspectorTab } from "../../state/studio-store.js";
import { formatPercent, formatSimTimeMs } from "../../state/topology-templates.js";
import { FaultInjectionPanel } from "./FaultInjectionPanel.js";
import { LinkConfigForm } from "./LinkConfigForm.js";
import { NodeConfigForm } from "./NodeConfigForm.js";

const INSPECTOR_TABS: readonly { readonly id: RightInspectorTab; readonly label: string }[] = [
  { id: "config", label: "Config" },
  { id: "state", label: "Live State" },
  { id: "faults", label: "Faults" }
] as const;

export function RightInspector() {
  const effectiveExperiment = useStudioStore(selectEffectiveExperiment);
  const activeBranchId = useStudioStore((s) => s.activeBranchId);
  const virtualTimeUs = useStudioStore((s) => s.virtualTimeUs);
  const eventsProcessed = useStudioStore((s) => s.eventsProcessed);
  const checkpoints = useStudioStore((s) => s.checkpoints);
  const workerBusy = useStudioStore((s) => s.workerBusy);
  const runStatus = useStudioStore((s) => s.runStatus);
  const selectedNodeId = useStudioStore((s) => s.selectedNodeId);
  const selectedLinkId = useStudioStore((s) => s.selectedLinkId);
  const inspectorTab = useStudioStore((s) => s.inspectorTab);
  const nodeTelemetryById = useStudioStore((s) => s.nodeTelemetryById);
  const linkTelemetryById = useStudioStore((s) => s.linkTelemetryById);
  const metrics = useStudioStore((s) => s.metrics);
  const canonicalStateHash = useStudioStore((s) => s.canonicalStateHash);

  const setInspectorTab = useStudioStore((s) => s.setInspectorTab);
  const updateTermination = useStudioStore((s) => s.updateTermination);
  const resetSimulation = useStudioStore((s) => s.resetSimulation);
  const captureCheckpoint = useStudioStore((s) => s.captureCheckpoint);
  const openForkModal = useStudioStore((s) => s.openForkModal);

  const isIdle = runStatus === "IDLE";
  const isEditable = isIdle && activeBranchId === "trunk";
  const isNondeterministicAbort =
    runStatus === "ABORTED_SAFETY_TIMEOUT" || runStatus === "ABORTED_USER_CANCEL";
  const selectedNode = selectedNodeId
    ? effectiveExperiment.nodes.find((n) => n.id === selectedNodeId) ?? null
    : null;
  const selectedLink = selectedLinkId
    ? effectiveExperiment.links.find((l) => l.id === selectedLinkId) ?? null
    : null;

  const handleForkFromCurrent = async () => {
    const existing = checkpoints.find(
      (c) =>
        c.branchId === activeBranchId &&
        c.virtualTimeUs === virtualTimeUs &&
        c.eventsProcessed === eventsProcessed
    );
    if (existing) {
      openForkModal(existing.checkpointId);
      return;
    }
    const captured = await captureCheckpoint(`Fork point @ ${formatSimTimeMs(virtualTimeUs)}`);
    if (captured) {
      openForkModal(captured.checkpointId);
    }
  };

  const nodeTelemetry = selectedNode ? nodeTelemetryById[selectedNode.id] : undefined;
  const linkTelemetry = selectedLink ? linkTelemetryById[selectedLink.id] : undefined;
  const componentMetric = selectedNode && metrics ? metrics.components[selectedNode.id] : undefined;

  return (
    <aside className="zone-inspector" aria-label="Component Inspector and Fault Injection">
      <div className="tabs-row" role="tablist" aria-label="Inspector sections">
        {INSPECTOR_TABS.map((tab) => (
          <button
            key={tab.id}
            type="button"
            role="tab"
            aria-selected={inspectorTab === tab.id}
            className={inspectorTab === tab.id ? "tab-btn tab-btn-active" : "tab-btn"}
            onClick={() => {
              setInspectorTab(tab.id);
            }}
          >
            {tab.label}
          </button>
        ))}
      </div>

      <div className="inspector-body">
        {inspectorTab === "config" && (
          <>
            {!isEditable && (
              <div className="lock-banner" role="status">
                <span>Reset simulation to edit topology/capacity.</span>
                <div className="item-actions">
                  <button
                    type="button"
                    className="btn btn-sm btn-primary"
                    disabled={workerBusy || isNondeterministicAbort}
                    onClick={() => {
                      void handleForkFromCurrent();
                    }}
                  >
                    Fork & Mutate From Here
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => {
                      void resetSimulation();
                    }}
                  >
                    Reset Simulation
                  </button>
                </div>
              </div>
            )}

            {selectedNode ? (
              <NodeConfigForm node={selectedNode} allNodes={effectiveExperiment.nodes} disabled={!isEditable} />
            ) : selectedLink ? (
              <LinkConfigForm link={selectedLink} disabled={!isEditable} />
            ) : (
              <div className="form-grid">
                <h2 className="panel-heading">Experiment Termination</h2>
                <p className="item-card-meta">
                  Select a node or network link on the canvas to configure it, or tune termination bounds below.
                </p>

                <div className="form-row">
                  <label htmlFor="term-max-time-ms" className="form-label">
                    Max Virtual Time (ms)
                  </label>
                  <input
                    id="term-max-time-ms"
                    type="number"
                    min={1}
                    disabled={!isEditable}
                    className="input-field mono"
                    value={effectiveExperiment.termination.maxVirtualTimeMs ?? ""}
                    onChange={(e) => {
                      const raw = e.target.value.trim();
                      if (raw === "") return;
                      const num = Number(raw);
                      if (Number.isFinite(num) && num > 0) {
                        updateTermination({ maxVirtualTimeMs: num });
                      }
                    }}
                  />
                </div>

                <div className="form-row">
                  <label htmlFor="term-max-events" className="form-label">
                    Max Simulation Events
                  </label>
                  <input
                    id="term-max-events"
                    type="number"
                    min={1}
                    disabled={!isEditable}
                    className="input-field mono"
                    value={effectiveExperiment.termination.maxEventsProcessed ?? ""}
                    onChange={(e) => {
                      const num = Number(e.target.value);
                      if (Number.isFinite(num) && num >= 1) {
                        updateTermination({ maxEventsProcessed: Math.trunc(num) });
                      }
                    }}
                  />
                </div>

                <label className="checkbox-row">
                  <input
                    type="checkbox"
                    disabled={!isEditable}
                    checked={Boolean(effectiveExperiment.termination.stopWhenIdle)}
                    onChange={(e) => {
                      updateTermination({ stopWhenIdle: e.target.checked });
                    }}
                  />
                  Stop when idle
                </label>
              </div>
            )}
          </>
        )}

        {inspectorTab === "state" && (
          <div className="form-grid">
            <h2 className="panel-heading">Live Telemetry</h2>
            {!metrics ? (
              <p className="item-card-meta">Press Run or Step to inspect live component telemetry.</p>
            ) : (
              <table className="kv-table mono">
                <tbody>
                  <tr>
                    <th scope="row">Generated</th>
                    <td>{metrics.generatedRequests}</td>
                  </tr>
                  <tr>
                    <th scope="row">Completed</th>
                    <td>{metrics.completedRequests}</td>
                  </tr>
                  <tr>
                    <th scope="row">Failed</th>
                    <td>{metrics.failedRequests}</td>
                  </tr>
                  <tr>
                    <th scope="row">Pending</th>
                    <td>{metrics.pendingRequests}</td>
                  </tr>
                  <tr>
                    <th scope="row">Rolling RPS</th>
                    <td>{metrics.windowCompletedRps.toFixed(1)} req/s</td>
                  </tr>
                  <tr>
                    <th scope="row">Latency p50 / p95 / p99</th>
                    <td>
                      {metrics.completedLatency.p50Ms?.toFixed(1) ?? "-"} /{" "}
                      {metrics.completedLatency.p95Ms?.toFixed(1) ?? "-"} /{" "}
                      {metrics.completedLatency.p99Ms?.toFixed(1) ?? "-"} ms
                    </td>
                  </tr>
                  {canonicalStateHash && (
                    <tr>
                      <th scope="row">State SHA-256</th>
                      <td>{canonicalStateHash.slice(0, 16)}…</td>
                    </tr>
                  )}
                </tbody>
              </table>
            )}

            {selectedNode && nodeTelemetry && (
              <div className="item-card">
                <h3 className="item-card-title">Node: {selectedNode.id}</h3>
                <table className="kv-table mono">
                  <tbody>
                    <tr>
                      <th scope="row">Availability</th>
                      <td>{nodeTelemetry.availability}</td>
                    </tr>
                    <tr>
                      <th scope="row">Active Slots</th>
                      <td>
                        {nodeTelemetry.activeSlots} / {nodeTelemetry.maxSlots}
                      </td>
                    </tr>
                    <tr>
                      <th scope="row">Queue Depth</th>
                      <td>
                        {nodeTelemetry.queueDepth} / {nodeTelemetry.maxQueueDepth}
                      </td>
                    </tr>
                    {componentMetric && (
                      <tr>
                        <th scope="row">Time-Wtd Utilization</th>
                        <td>{formatPercent(componentMetric.utilization)}</td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
            )}

            {selectedLink && linkTelemetry && (
              <div className="item-card">
                <h3 className="item-card-title">Link: {selectedLink.id}</h3>
                <table className="kv-table mono">
                  <tbody>
                    <tr>
                      <th scope="row">Forward ({linkTelemetry.sourceId} → {linkTelemetry.targetId})</th>
                      <td>
                        {linkTelemetry.forward.connectivity} · {linkTelemetry.forward.effectiveLatencyMs}ms · loss{" "}
                        {formatPercent(linkTelemetry.forward.effectivePacketLossRate)} ·{" "}
                        {linkTelemetry.forward.inFlightCount} in-flight
                      </td>
                    </tr>
                    <tr>
                      <th scope="row">Reverse ({linkTelemetry.targetId} → {linkTelemetry.sourceId})</th>
                      <td>
                        {linkTelemetry.reverse.connectivity} · {linkTelemetry.reverse.effectiveLatencyMs}ms · loss{" "}
                        {formatPercent(linkTelemetry.reverse.effectivePacketLossRate)} ·{" "}
                        {linkTelemetry.reverse.inFlightCount} in-flight
                      </td>
                    </tr>
                  </tbody>
                </table>

                {linkTelemetry.inFlightMessages.length > 0 && (
                  <p className="item-card-meta mono">
                    Next arrival: {formatSimTimeMs(linkTelemetry.inFlightMessages[0]!.deliverAtUs)}
                  </p>
                )}
              </div>
            )}

            {metrics && Object.keys(metrics.failedByReason).length > 0 && (
              <div className="item-card">
                <h3 className="item-card-title">Failure Breakdown</h3>
                <table className="kv-table mono">
                  <tbody>
                    {Object.entries(metrics.failedByReason).map(([reason, count]) => (
                      <tr key={reason}>
                        <th scope="row">{reason}</th>
                        <td>{count}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}

        {inspectorTab === "faults" && <FaultInjectionPanel />}
      </div>
    </aside>
  );
}
