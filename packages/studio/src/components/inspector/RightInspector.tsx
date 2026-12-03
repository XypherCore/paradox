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

function numExtra(extra: Readonly<Record<string, unknown>>, key: string, fallback = 0): number {
  const val = extra[key];
  return typeof val === "number" && Number.isFinite(val) ? val : fallback;
}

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
  const replicationSummary = useStudioStore((s) => s.replicationSummary);
  const replicationNodeDetails = useStudioStore((s) => s.replicationNodeDetails);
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
  const replNodeDetail = selectedNode ? replicationNodeDetails[selectedNode.id] : undefined;
  const primaryReplicas =
    nodeTelemetry?.kind === "replicated_primary" && Array.isArray(nodeTelemetry.extra?.replicas)
      ? (nodeTelemetry.extra.replicas as ReadonlyArray<{
          readonly replicaId: string;
          readonly lastReceivedEpoch: number;
          readonly lastReceivedLsn: number;
          readonly lastAppliedEpoch: number;
          readonly lastAppliedLsn: number;
          readonly lastDurableEpoch: number;
          readonly lastDurableLsn: number;
          readonly lagEntries: number;
        }>)
      : [];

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
                    {nodeTelemetry.kind === "replicated_primary" && nodeTelemetry.extra && (
                      <>
                        <tr>
                          <th scope="row">Epoch / Head LSN</th>
                          <td>
                            e{numExtra(nodeTelemetry.extra, "epoch", 1)} : LSN{" "}
                            {numExtra(nodeTelemetry.extra, "headLsn", 0)}
                          </td>
                        </tr>
                        <tr>
                          <th scope="row">Durable Flushed LSN</th>
                          <td>LSN {numExtra(nodeTelemetry.extra, "durableFlushedLsn", 0)}</td>
                        </tr>
                        <tr>
                          <th scope="row">Pending Sync Acks</th>
                          <td>{numExtra(nodeTelemetry.extra, "pendingWriteAcks", 0)}</td>
                        </tr>
                        <tr>
                          <th scope="row">Max Replica Lag</th>
                          <td>{numExtra(nodeTelemetry.extra, "maxLagEntries", 0)} ops</td>
                        </tr>
                      </>
                    )}
                    {nodeTelemetry.kind === "replicated_replica" && nodeTelemetry.extra && (
                      <>
                        <tr>
                          <th scope="row">Known Primary Epoch</th>
                          <td>e{numExtra(nodeTelemetry.extra, "knownPrimaryEpoch", 1)}</td>
                        </tr>
                        <tr>
                          <th scope="row">Received (epoch:lsn)</th>
                          <td>
                            e{numExtra(nodeTelemetry.extra, "receivedEpoch", 0)}:
                            {numExtra(nodeTelemetry.extra, "receivedLsn", 0)}
                          </td>
                        </tr>
                        <tr>
                          <th scope="row">Applied (epoch:lsn)</th>
                          <td>
                            e{numExtra(nodeTelemetry.extra, "appliedEpoch", 0)}:
                            {numExtra(nodeTelemetry.extra, "appliedLsn", 0)}
                          </td>
                        </tr>
                        <tr>
                          <th scope="row">Pending Consistency Waiters</th>
                          <td>{numExtra(nodeTelemetry.extra, "pendingConsistencyWaiters", 0)}</td>
                        </tr>
                        <tr>
                          <th scope="row">OOO Buf / Dup / Stale / Trunc</th>
                          <td>
                            {numExtra(nodeTelemetry.extra, "outOfOrderBufferedCount", 0)} /{" "}
                            {numExtra(nodeTelemetry.extra, "duplicateEntriesIgnored", 0)} /{" "}
                            {numExtra(nodeTelemetry.extra, "staleMessagesRejected", 0)} /{" "}
                            {numExtra(nodeTelemetry.extra, "divergentTailsTruncated", 0)}
                          </td>
                        </tr>
                      </>
                    )}
                  </tbody>
                </table>
              </div>
            )}

            {replicationSummary && (
              <div className="item-card" data-testid="replication-monitor-card">
                <h3 className="item-card-title">Replication &amp; Consistency Monitor</h3>
                <div
                  tabIndex={0}
                  role="region"
                  aria-label="Replication consistency summary"
                  className="table-wrapper"
                >
                  <table className="kv-table mono">
                    <tbody>
                      <tr>
                        <th scope="row">Writes Committed / Acked</th>
                        <td>
                          {replicationSummary.writesCommitted} / {replicationSummary.writesAcknowledged}
                        </td>
                      </tr>
                      <tr>
                        <th scope="row">Write Ack Timeouts (Uncertain)</th>
                        <td>
                          {replicationSummary.writeAckTimeouts} ({replicationSummary.uncertainTimeoutsTotal})
                        </td>
                      </tr>
                      <tr>
                        <th scope="row">Expected Stale Reads</th>
                        <td>{replicationSummary.expectedStaleReads}</td>
                      </tr>
                      <tr>
                        <th scope="row">Observed Anomalies (RYW / MR)</th>
                        <td>
                          {replicationSummary.observedSessionAnomalies.readYourWrites} /{" "}
                          {replicationSummary.observedSessionAnomalies.monotonicReads}
                        </td>
                      </tr>
                      <tr>
                        <th scope="row">Enforced Violations (RYW/MR/Pri/Pfx)</th>
                        <td
                          className={
                            replicationSummary.enforcedViolations.readYourWrites +
                              replicationSummary.enforcedViolations.monotonicReads +
                              replicationSummary.enforcedViolations.primaryLocalRead +
                              replicationSummary.enforcedViolations.consistentPrefix >
                            0
                              ? "text-error-soft"
                              : undefined
                          }
                        >
                          {replicationSummary.enforcedViolations.readYourWrites} /{" "}
                          {replicationSummary.enforcedViolations.monotonicReads} /{" "}
                          {replicationSummary.enforcedViolations.primaryLocalRead} /{" "}
                          {replicationSummary.enforcedViolations.consistentPrefix}
                        </td>
                      </tr>
                      <tr>
                        <th scope="row">Acked Writes Lost (Crash)</th>
                        <td className={replicationSummary.ackedWritesLost > 0 ? "text-error-soft" : undefined}>
                          {replicationSummary.ackedWritesLost}
                        </td>
                      </tr>
                      <tr>
                        <th scope="row">Dup / OOO / Stale / Reconciled</th>
                        <td>
                          {replicationSummary.duplicateEntriesIgnored} /{" "}
                          {replicationSummary.outOfOrderBufferedTotal} /{" "}
                          {replicationSummary.staleMessagesRejected} /{" "}
                          {replicationSummary.divergentTailsReconciled}
                        </td>
                      </tr>
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            {primaryReplicas.length > 0 && (
              <div className="item-card" data-testid="primary-replica-progress-card">
                <h3 className="item-card-title">Replica Progress ({selectedNode?.id})</h3>
                <div
                  tabIndex={0}
                  role="region"
                  aria-label="Per-replica replication progress"
                  className="table-wrapper"
                >
                  <table className="kv-table mono inspector-repl-table">
                    <thead>
                      <tr>
                        <th scope="col">Replica</th>
                        <th scope="col">Recv</th>
                        <th scope="col">App</th>
                        <th scope="col">Dur</th>
                        <th scope="col">Lag</th>
                      </tr>
                    </thead>
                    <tbody>
                      {primaryReplicas.map((rep) => (
                        <tr key={rep.replicaId}>
                          <th scope="row">{rep.replicaId}</th>
                          <td>{rep.lastReceivedLsn}</td>
                          <td>{rep.lastAppliedLsn}</td>
                          <td>{rep.lastDurableLsn}</td>
                          <td className={rep.lagEntries > 0 ? "text-warn-soft" : undefined}>{rep.lagEntries}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            {replNodeDetail && (
              <div className="item-card" data-testid="replication-kv-card">
                <h3 className="item-card-title">
                  Versioned KV State ({replNodeDetail.totalKvKeys} keys)
                </h3>
                {replNodeDetail.kvEntries.length === 0 ? (
                  <p className="item-card-meta">No KV entries applied yet.</p>
                ) : (
                  <div
                    tabIndex={0}
                    role="region"
                    aria-label="Replication key-value entries"
                    className="table-wrapper"
                  >
                    <table className="kv-table mono inspector-repl-table">
                      <thead>
                        <tr>
                          <th scope="col">Key</th>
                          <th scope="col">Value</th>
                          <th scope="col">e:LSN</th>
                          <th scope="col">Ver</th>
                        </tr>
                      </thead>
                      <tbody>
                        {replNodeDetail.kvEntries.map((entry) => (
                          <tr key={entry.key}>
                            <th scope="row">{entry.key}</th>
                            <td>{entry.value}</td>
                            <td>
                              {entry.epoch}:{entry.lsn}
                            </td>
                            <td>v{entry.version}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}

                {replNodeDetail.kind === "replicated_replica" && (
                  <div className="mt-6">
                    <h4 className="form-label">
                      Out-of-Order Buffer ({replNodeDetail.outOfOrderCount})
                    </h4>
                    {replNodeDetail.outOfOrderEntries.length === 0 ? (
                      <p className="item-card-meta">Buffer empty (in-order prefix applied).</p>
                    ) : (
                      <ul className="list-stack mt-6">
                        {replNodeDetail.outOfOrderEntries.map((ooo) => (
                          <li key={`${String(ooo.epoch)}:${String(ooo.lsn)}`} className="item-card-meta mono">
                            e{ooo.epoch}:LSN {ooo.lsn} ({ooo.key}={ooo.value})
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                )}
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
