import type { ExperimentNode } from "@paradox/schema";
import { useStudioStore } from "../../state/studio-store.js";

interface NodeConfigFormProps {
  readonly node: ExperimentNode;
  readonly allNodes: readonly ExperimentNode[];
  readonly disabled: boolean;
}

function parseFiniteOrFallback(raw: string, fallback: number, min = 0): number {
  const num = Number(raw);
  if (!Number.isFinite(num) || num < min) return fallback;
  return num;
}

function parsePositiveIntOrFallback(raw: string, fallback: number, min = 1): number {
  const num = Number(raw);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.trunc(num));
}

export function NodeConfigForm({ node, allNodes, disabled }: NodeConfigFormProps) {
  const updateNode = useStudioStore((s) => s.updateNode);
  const deleteNode = useStudioStore((s) => s.deleteNode);
  const openModelDocs = useStudioStore((s) => s.openModelDocs);

  const nonSelfNodes = allNodes.filter((n) => n.id !== node.id);
  const appServerNodes = allNodes.filter((n) => n.kind === "app_server");
  const dbNodes = allNodes.filter((n) => n.kind === "database");
  const primaryNodes = allNodes.filter((n) => n.kind === "replicated_primary");
  const replicaNodes = allNodes.filter((n) => n.kind === "replicated_replica");
  const writeTargetCandidates = allNodes.filter(
    (n) => n.kind === "database" || n.kind === "replicated_primary"
  );
  const readTargetCandidates = allNodes.filter(
    (n) => n.kind === "database" || n.kind === "replicated_primary" || n.kind === "replicated_replica"
  );
  const hasReplicationNodes = primaryNodes.length > 0 || replicaNodes.length > 0;

  return (
    <div className="form-grid">
      <div className="item-card-header">
        <span className="badge mono">{node.id}</span>
        <button
          type="button"
          className="btn btn-sm"
          onClick={() => {
            openModelDocs(node.kind === "message_queue" ? null : node.kind);
          }}
        >
          Model Docs
        </button>
      </div>

      <div className="form-row">
        <label htmlFor="node-label-input" className="form-label">
          Component Label
        </label>
        <input
          id="node-label-input"
          type="text"
          className="input-field"
          disabled={disabled}
          value={node.label}
          onChange={(e) => {
            const label = e.target.value;
            updateNode(node.id, (n) => ({ ...n, label }));
          }}
        />
      </div>

      {node.kind === "client" && (
        <>
          <div className="form-row">
            <label htmlFor="client-target-select" className="form-label">
              Target Node ID
            </label>
            <select
              id="client-target-select"
              className="select-field mono"
              disabled={disabled}
              value={node.config.targetId}
              onChange={(e) => {
                const targetId = e.target.value;
                updateNode(node.id, (n) =>
                  n.kind === "client" ? { ...n, config: { ...n.config, targetId } } : n
                );
              }}
            >
              {nonSelfNodes.map((candidate) => (
                <option key={candidate.id} value={candidate.id}>
                  {candidate.id} ({candidate.label})
                </option>
              ))}
              {!nonSelfNodes.some((c) => c.id === node.config.targetId) && (
                <option value={node.config.targetId}>{node.config.targetId} (missing)</option>
              )}
            </select>
          </div>

          <div className="form-row-2col">
            <div className="form-row">
              <label htmlFor="client-pattern-select" className="form-label">
                Arrival Pattern
              </label>
              <select
                id="client-pattern-select"
                className="select-field"
                disabled={disabled}
                value={node.config.arrivalPattern}
                onChange={(e) => {
                  const pattern = e.target.value as "constant" | "poisson" | "burst" | "finite_batch";
                  updateNode(node.id, (n) => {
                    if (n.kind !== "client") return n;
                    return {
                      ...n,
                      config: {
                        ...n.config,
                        arrivalPattern: pattern,
                        ...(pattern === "burst" && !n.config.burstConfig
                          ? {
                              burstConfig: {
                                burstRateRps: Math.max(n.config.rateRps * 2, 10),
                                burstDurationMs: 1000,
                                quietDurationMs: 2000
                              }
                            }
                          : {})
                      }
                    };
                  });
                }}
              >
                <option value="constant">Constant</option>
                <option value="poisson">Poisson</option>
                <option value="burst">Burst</option>
                <option value="finite_batch">Finite Batch</option>
              </select>
            </div>

            <div className="form-row">
              <label htmlFor="client-rate-input" className="form-label">
                Rate (RPS)
              </label>
              <input
                id="client-rate-input"
                type="number"
                min={0.1}
                step="1"
                className="input-field mono"
                disabled={disabled}
                value={node.config.rateRps}
                onChange={(e) => {
                  const rateRps = parseFiniteOrFallback(e.target.value, node.config.rateRps, 0.001);
                  updateNode(node.id, (n) =>
                    n.kind === "client" ? { ...n, config: { ...n.config, rateRps } } : n
                  );
                }}
              />
            </div>
          </div>

          <div className="form-row-2col">
            <div className="form-row">
              <label htmlFor="client-timeout-input" className="form-label">
                Timeout (ms)
              </label>
              <input
                id="client-timeout-input"
                type="number"
                min={1}
                className="input-field mono"
                disabled={disabled}
                value={node.config.requestTimeoutMs}
                onChange={(e) => {
                  const requestTimeoutMs = parseFiniteOrFallback(
                    e.target.value,
                    node.config.requestTimeoutMs,
                    1
                  );
                  updateNode(node.id, (n) =>
                    n.kind === "client" ? { ...n, config: { ...n.config, requestTimeoutMs } } : n
                  );
                }}
              />
            </div>

            <div className="form-row">
              <label htmlFor="client-readratio-input" className="form-label">
                Read Ratio (0..1)
              </label>
              <input
                id="client-readratio-input"
                type="number"
                min={0}
                max={1}
                step={0.05}
                className="input-field mono"
                disabled={disabled}
                value={node.config.readRatio}
                onChange={(e) => {
                  const raw = parseFiniteOrFallback(e.target.value, node.config.readRatio, 0);
                  const readRatio = Math.min(1, Math.max(0, raw));
                  updateNode(node.id, (n) =>
                    n.kind === "client" ? { ...n, config: { ...n.config, readRatio } } : n
                  );
                }}
              />
            </div>
          </div>

          <div className="form-row">
            <label htmlFor="client-maxreq-input" className="form-label">
              Max Requests (blank = unlimited until termination)
            </label>
            <input
              id="client-maxreq-input"
              type="number"
              min={1}
              className="input-field mono"
              disabled={disabled}
              value={node.config.maxRequests ?? ""}
              onChange={(e) => {
                const trimmed = e.target.value.trim();
                updateNode(node.id, (n) => {
                  if (n.kind !== "client") return n;
                  const { maxRequests: _omit, ...rest } = n.config;
                  if (trimmed === "") {
                    return { ...n, config: rest };
                  }
                  const val = parsePositiveIntOrFallback(trimmed, 1, 1);
                  return { ...n, config: { ...rest, maxRequests: val } };
                });
              }}
            />
          </div>

          <fieldset className="fieldset-panel">
            <legend className="form-label">Replication Session Settings (v1.1.0)</legend>
            <div className="form-row mb-6">
              <label htmlFor="client-consistency-select" className="form-label">
                Requested Read Consistency
              </label>
              <select
                id="client-consistency-select"
                className="select-field mono"
                disabled={disabled}
                value={node.config.operationConsistency ?? ""}
                onChange={(e) => {
                  const val = e.target.value;
                  updateNode(node.id, (n) => {
                    if (n.kind !== "client") return n;
                    const { operationConsistency: _omit, ...rest } = n.config;
                    if (!val) return { ...n, config: rest };
                    return {
                      ...n,
                      config: {
                        ...rest,
                        operationConsistency: val as
                          | "EVENTUAL"
                          | "MONOTONIC_READS"
                          | "READ_YOUR_WRITES"
                          | "PRIMARY_LOCAL_READ"
                      }
                    };
                  });
                }}
              >
                <option value="">Default (target replica setting)</option>
                <option value="EVENTUAL">EVENTUAL</option>
                <option value="MONOTONIC_READS">MONOTONIC_READS</option>
                <option value="READ_YOUR_WRITES">READ_YOUR_WRITES</option>
                <option value="PRIMARY_LOCAL_READ">PRIMARY_LOCAL_READ</option>
              </select>
            </div>

            <div className="form-row-2col">
              <div className="form-row">
                <label htmlFor="client-keyspace-input" className="form-label">
                  Key Space Size
                </label>
                <input
                  id="client-keyspace-input"
                  type="number"
                  min={1}
                  placeholder="optional"
                  className="input-field mono"
                  disabled={disabled}
                  value={node.config.keySpaceSize ?? ""}
                  onChange={(e) => {
                    const trimmed = e.target.value.trim();
                    updateNode(node.id, (n) => {
                      if (n.kind !== "client") return n;
                      const { keySpaceSize: _omit, ...rest } = n.config;
                      if (!trimmed) return { ...n, config: rest };
                      return {
                        ...n,
                        config: { ...rest, keySpaceSize: parsePositiveIntOrFallback(trimmed, 4, 1) }
                      };
                    });
                  }}
                />
              </div>

              <div className="form-row">
                <label htmlFor="client-sessions-input" className="form-label">
                  Client Sessions
                </label>
                <input
                  id="client-sessions-input"
                  type="number"
                  min={1}
                  placeholder="optional"
                  className="input-field mono"
                  disabled={disabled}
                  value={node.config.sessionCount ?? ""}
                  onChange={(e) => {
                    const trimmed = e.target.value.trim();
                    updateNode(node.id, (n) => {
                      if (n.kind !== "client") return n;
                      const { sessionCount: _omit, ...rest } = n.config;
                      if (!trimmed) return { ...n, config: rest };
                      return {
                        ...n,
                        config: { ...rest, sessionCount: parsePositiveIntOrFallback(trimmed, 1, 1) }
                      };
                    });
                  }}
                />
              </div>
            </div>
          </fieldset>
        </>
      )}

      {node.kind === "load_balancer" && (
        <>
          <fieldset className="fieldset-panel">
            <legend className="form-label">Round-Robin Backends</legend>
            {appServerNodes.length === 0 ? (
              <p className="item-card-meta">Add ApplicationServer nodes first.</p>
            ) : (
              appServerNodes.map((app) => {
                const checked = node.config.targets.includes(app.id);
                return (
                  <label key={app.id} className="checkbox-row mono">
                    <input
                      type="checkbox"
                      disabled={disabled}
                      checked={checked}
                      onChange={(e) => {
                        const nextChecked = e.target.checked;
                        updateNode(node.id, (n) => {
                          if (n.kind !== "load_balancer") return n;
                          const targets = nextChecked
                            ? [...n.config.targets, app.id]
                            : n.config.targets.filter((t) => t !== app.id);
                          return { ...n, config: { ...n.config, targets } };
                        });
                      }}
                    />
                    {app.id}
                  </label>
                );
              })
            )}
          </fieldset>

          <label className="checkbox-row">
            <input
              type="checkbox"
              disabled={disabled}
              checked={node.config.healthCheck.enabled}
              onChange={(e) => {
                const enabled = e.target.checked;
                updateNode(node.id, (n) =>
                  n.kind === "load_balancer"
                    ? { ...n, config: { ...n.config, healthCheck: { ...n.config.healthCheck, enabled } } }
                    : n
                );
              }}
            />
            Active Health Checks
          </label>

          <div className="form-row-2col">
            <div className="form-row">
              <label htmlFor="lb-hc-interval" className="form-label">
                Probe Interval (ms)
              </label>
              <input
                id="lb-hc-interval"
                type="number"
                min={10}
                className="input-field mono"
                disabled={disabled}
                value={node.config.healthCheck.intervalMs}
                onChange={(e) => {
                  const intervalMs = parseFiniteOrFallback(
                    e.target.value,
                    node.config.healthCheck.intervalMs,
                    10
                  );
                  updateNode(node.id, (n) =>
                    n.kind === "load_balancer"
                      ? { ...n, config: { ...n.config, healthCheck: { ...n.config.healthCheck, intervalMs } } }
                      : n
                  );
                }}
              />
            </div>

            <div className="form-row">
              <label htmlFor="lb-hc-timeout" className="form-label">
                Probe Timeout (ms)
              </label>
              <input
                id="lb-hc-timeout"
                type="number"
                min={5}
                className="input-field mono"
                disabled={disabled}
                value={node.config.healthCheck.timeoutMs}
                onChange={(e) => {
                  const timeoutMs = parseFiniteOrFallback(
                    e.target.value,
                    node.config.healthCheck.timeoutMs,
                    5
                  );
                  updateNode(node.id, (n) =>
                    n.kind === "load_balancer"
                      ? { ...n, config: { ...n.config, healthCheck: { ...n.config.healthCheck, timeoutMs } } }
                      : n
                  );
                }}
              />
            </div>
          </div>

          <div className="form-row-2col">
            <div className="form-row">
              <label htmlFor="lb-unhealthy-thresh" className="form-label">
                Unhealthy Threshold
              </label>
              <input
                id="lb-unhealthy-thresh"
                type="number"
                min={1}
                max={100}
                className="input-field mono"
                disabled={disabled}
                value={node.config.healthCheck.unhealthyThreshold}
                onChange={(e) => {
                  const unhealthyThreshold = parsePositiveIntOrFallback(
                    e.target.value,
                    node.config.healthCheck.unhealthyThreshold,
                    1
                  );
                  updateNode(node.id, (n) =>
                    n.kind === "load_balancer"
                      ? {
                          ...n,
                          config: {
                            ...n.config,
                            healthCheck: { ...n.config.healthCheck, unhealthyThreshold }
                          }
                        }
                      : n
                  );
                }}
              />
            </div>

            <div className="form-row">
              <label htmlFor="lb-healthy-thresh" className="form-label">
                Healthy Threshold
              </label>
              <input
                id="lb-healthy-thresh"
                type="number"
                min={1}
                max={100}
                className="input-field mono"
                disabled={disabled}
                value={node.config.healthCheck.healthyThreshold}
                onChange={(e) => {
                  const healthyThreshold = parsePositiveIntOrFallback(
                    e.target.value,
                    node.config.healthCheck.healthyThreshold,
                    1
                  );
                  updateNode(node.id, (n) =>
                    n.kind === "load_balancer"
                      ? {
                          ...n,
                          config: {
                            ...n.config,
                            healthCheck: { ...n.config.healthCheck, healthyThreshold }
                          }
                        }
                      : n
                  );
                }}
              />
            </div>
          </div>
        </>
      )}

      {node.kind === "app_server" && (
        <>
          <div className="form-row-2col">
            <div className="form-row">
              <label htmlFor="app-service-ms" className="form-label">
                Service Time (ms)
              </label>
              <input
                id="app-service-ms"
                type="number"
                min={0}
                className="input-field mono"
                disabled={disabled}
                value={node.config.serviceTimeMs}
                onChange={(e) => {
                  const serviceTimeMs = parseFiniteOrFallback(e.target.value, node.config.serviceTimeMs, 0);
                  updateNode(node.id, (n) =>
                    n.kind === "app_server" ? { ...n, config: { ...n.config, serviceTimeMs } } : n
                  );
                }}
              />
            </div>

            <div className="form-row">
              <label htmlFor="app-jitter-ms" className="form-label">
                Jitter (ms)
              </label>
              <input
                id="app-jitter-ms"
                type="number"
                min={0}
                className="input-field mono"
                disabled={disabled}
                value={node.config.serviceJitterMs ?? 0}
                onChange={(e) => {
                  const serviceJitterMs = parseFiniteOrFallback(e.target.value, 0, 0);
                  updateNode(node.id, (n) =>
                    n.kind === "app_server" ? { ...n, config: { ...n.config, serviceJitterMs } } : n
                  );
                }}
              />
            </div>
          </div>

          <div className="form-row-2col">
            <div className="form-row">
              <label htmlFor="app-conc-input" className="form-label">
                Max Concurrency
              </label>
              <input
                id="app-conc-input"
                type="number"
                min={1}
                className="input-field mono"
                disabled={disabled}
                value={node.config.maxConcurrency}
                onChange={(e) => {
                  const maxConcurrency = parsePositiveIntOrFallback(e.target.value, node.config.maxConcurrency, 1);
                  updateNode(node.id, (n) =>
                    n.kind === "app_server" ? { ...n, config: { ...n.config, maxConcurrency } } : n
                  );
                }}
              />
            </div>

            <div className="form-row">
              <label htmlFor="app-queue-input" className="form-label">
                Max Queue Depth
              </label>
              <input
                id="app-queue-input"
                type="number"
                min={0}
                className="input-field mono"
                disabled={disabled}
                value={node.config.maxQueueDepth}
                onChange={(e) => {
                  const maxQueueDepth = parsePositiveIntOrFallback(e.target.value, node.config.maxQueueDepth, 0);
                  updateNode(node.id, (n) =>
                    n.kind === "app_server" ? { ...n, config: { ...n.config, maxQueueDepth } } : n
                  );
                }}
              />
            </div>
          </div>

          <div className="form-row-2col">
            <div className="form-row">
              <label htmlFor="app-downstream-select" className="form-label">
                Downstream Target
              </label>
              <select
                id="app-downstream-select"
                className="select-field mono"
                disabled={disabled}
                value={node.config.downstreamTargetId ?? ""}
                onChange={(e) => {
                  const val = e.target.value;
                  updateNode(node.id, (n) => {
                    if (n.kind !== "app_server") return n;
                    const { downstreamTargetId: _omit, ...rest } = n.config;
                    return val ? { ...n, config: { ...rest, downstreamTargetId: val } } : { ...n, config: rest };
                  });
                }}
              >
                <option value="">None (standalone)</option>
                {dbNodes.map((db) => (
                  <option key={db.id} value={db.id}>
                    {db.id}
                  </option>
                ))}
                {primaryNodes.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.id} (Primary)
                  </option>
                ))}
              </select>
            </div>

            <div className="form-row">
              <label htmlFor="app-downstream-timeout" className="form-label">
                Downstream Timeout (ms)
              </label>
              <input
                id="app-downstream-timeout"
                type="number"
                min={1}
                className="input-field mono"
                disabled={
                  disabled || (!node.config.downstreamTargetId && !node.config.downstreamWriteTargetId)
                }
                value={node.config.downstreamTimeoutMs ?? ""}
                onChange={(e) => {
                  const trimmed = e.target.value.trim();
                  updateNode(node.id, (n) => {
                    if (n.kind !== "app_server") return n;
                    const { downstreamTimeoutMs: _omit, ...rest } = n.config;
                    if (!trimmed) return { ...n, config: rest };
                    const ms = parseFiniteOrFallback(trimmed, 400, 1);
                    return { ...n, config: { ...rest, downstreamTimeoutMs: ms } };
                  });
                }}
              />
            </div>
          </div>

          {(hasReplicationNodes ||
            Boolean(node.config.readRoutingPolicy) ||
            Boolean(node.config.downstreamWriteTargetId) ||
            Boolean(node.config.downstreamReadTargets?.length)) && (
            <fieldset className="fieldset-panel">
              <legend className="form-label">Replication Read/Write Routing Split</legend>
              <div className="form-row-2col mb-6">
                <div className="form-row">
                  <label htmlFor="app-write-target-select" className="form-label">
                    Write Target (Primary)
                  </label>
                  <select
                    id="app-write-target-select"
                    className="select-field mono"
                    disabled={disabled}
                    value={node.config.downstreamWriteTargetId ?? ""}
                    onChange={(e) => {
                      const val = e.target.value;
                      updateNode(node.id, (n) => {
                        if (n.kind !== "app_server") return n;
                        const { downstreamWriteTargetId: _omit, ...rest } = n.config;
                        return val ? { ...n, config: { ...rest, downstreamWriteTargetId: val } } : { ...n, config: rest };
                      });
                    }}
                  >
                    <option value="">Use single downstreamTargetId</option>
                    {writeTargetCandidates.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.id} ({c.kind})
                      </option>
                    ))}
                  </select>
                </div>

                <div className="form-row">
                  <label htmlFor="app-read-policy-select" className="form-label">
                    Read Routing Policy
                  </label>
                  <select
                    id="app-read-policy-select"
                    className="select-field mono"
                    disabled={disabled}
                    value={node.config.readRoutingPolicy ?? ""}
                    onChange={(e) => {
                      const val = e.target.value;
                      updateNode(node.id, (n) => {
                        if (n.kind !== "app_server") return n;
                        const { readRoutingPolicy: _omit, ...rest } = n.config;
                        return val
                          ? {
                              ...n,
                              config: {
                                ...rest,
                                readRoutingPolicy: val as
                                  | "PRIMARY_ONLY"
                                  | "REPLICAS_ROUND_ROBIN"
                                  | "PRIMARY_AND_REPLICAS_RR"
                                  | "SESSION_STICKY_REPLICA"
                              }
                            }
                          : { ...n, config: rest };
                      });
                    }}
                  >
                    <option value="">Default routing</option>
                    <option value="PRIMARY_ONLY">PRIMARY_ONLY</option>
                    <option value="REPLICAS_ROUND_ROBIN">REPLICAS_ROUND_ROBIN</option>
                    <option value="PRIMARY_AND_REPLICAS_RR">PRIMARY_AND_REPLICAS_RR</option>
                    <option value="SESSION_STICKY_REPLICA">SESSION_STICKY_REPLICA</option>
                  </select>
                </div>
              </div>

              <div className="form-row">
                <span className="form-label">Read Replica Targets</span>
                {readTargetCandidates.length === 0 ? (
                  <p className="item-card-meta">Add Read Replica or Primary DB nodes first.</p>
                ) : (
                  readTargetCandidates.map((cand) => {
                    const checked = node.config.downstreamReadTargets?.includes(cand.id) ?? false;
                    return (
                      <label key={cand.id} className="checkbox-row mono">
                        <input
                          type="checkbox"
                          disabled={disabled}
                          checked={checked}
                          onChange={(e) => {
                            const nextChecked = e.target.checked;
                            updateNode(node.id, (n) => {
                              if (n.kind !== "app_server") return n;
                              const current = n.config.downstreamReadTargets ?? [];
                              const nextList = nextChecked
                                ? current.includes(cand.id)
                                  ? current
                                  : [...current, cand.id]
                                : current.filter((id) => id !== cand.id);
                              const { downstreamReadTargets: _omit, ...rest } = n.config;
                              return nextList.length > 0
                                ? { ...n, config: { ...rest, downstreamReadTargets: nextList } }
                                : { ...n, config: rest };
                            });
                          }}
                        />
                        {cand.id} ({cand.kind})
                      </label>
                    );
                  })
                )}
              </div>
            </fieldset>
          )}
        </>
      )}

      {node.kind === "database" && (
        <>
          <div className="form-row-2col">
            <div className="form-row">
              <label htmlFor="db-read-ms" className="form-label">
                Read Latency (ms)
              </label>
              <input
                id="db-read-ms"
                type="number"
                min={0}
                className="input-field mono"
                disabled={disabled}
                value={node.config.readLatencyMs}
                onChange={(e) => {
                  const readLatencyMs = parseFiniteOrFallback(e.target.value, node.config.readLatencyMs, 0);
                  updateNode(node.id, (n) =>
                    n.kind === "database" ? { ...n, config: { ...n.config, readLatencyMs } } : n
                  );
                }}
              />
            </div>

            <div className="form-row">
              <label htmlFor="db-write-ms" className="form-label">
                Write Latency (ms)
              </label>
              <input
                id="db-write-ms"
                type="number"
                min={0}
                className="input-field mono"
                disabled={disabled}
                value={node.config.writeLatencyMs}
                onChange={(e) => {
                  const writeLatencyMs = parseFiniteOrFallback(e.target.value, node.config.writeLatencyMs, 0);
                  updateNode(node.id, (n) =>
                    n.kind === "database" ? { ...n, config: { ...n.config, writeLatencyMs } } : n
                  );
                }}
              />
            </div>
          </div>

          <div className="form-row-2col">
            <div className="form-row">
              <label htmlFor="db-conn-input" className="form-label">
                Max Connections
              </label>
              <input
                id="db-conn-input"
                type="number"
                min={1}
                className="input-field mono"
                disabled={disabled}
                value={node.config.maxConnections}
                onChange={(e) => {
                  const maxConnections = parsePositiveIntOrFallback(e.target.value, node.config.maxConnections, 1);
                  updateNode(node.id, (n) =>
                    n.kind === "database" ? { ...n, config: { ...n.config, maxConnections } } : n
                  );
                }}
              />
            </div>

            <div className="form-row">
              <label htmlFor="db-queue-input" className="form-label">
                Max Queue Depth
              </label>
              <input
                id="db-queue-input"
                type="number"
                min={0}
                className="input-field mono"
                disabled={disabled}
                value={node.config.maxQueueDepth}
                onChange={(e) => {
                  const maxQueueDepth = parsePositiveIntOrFallback(e.target.value, node.config.maxQueueDepth, 0);
                  updateNode(node.id, (n) =>
                    n.kind === "database" ? { ...n, config: { ...n.config, maxQueueDepth } } : n
                  );
                }}
              />
            </div>
          </div>
        </>
      )}

      {node.kind === "replicated_primary" && (
        <>
          <fieldset className="fieldset-panel">
            <legend className="form-label">Replication & Durability Policy</legend>

            <div className="form-row-2col mb-6">
              <div className="form-row">
                <label htmlFor="prim-mode-select" className="form-label">
                  Replication Mode
                </label>
                <select
                  id="prim-mode-select"
                  className="select-field mono"
                  disabled={disabled}
                  value={node.config.replicationMode}
                  onChange={(e) => {
                    const mode = e.target.value as "ASYNC" | "SEMI_SYNC" | "SYNC_ALL";
                    updateNode(node.id, (n) =>
                      n.kind === "replicated_primary"
                        ? { ...n, config: { ...n.config, replicationMode: mode } }
                        : n
                    );
                  }}
                >
                  <option value="ASYNC">ASYNC</option>
                  <option value="SEMI_SYNC">SEMI_SYNC</option>
                  <option value="SYNC_ALL">SYNC_ALL</option>
                </select>
              </div>

              <div className="form-row">
                <label htmlFor="prim-ack-select" className="form-label">
                  Write Ack Policy
                </label>
                <select
                  id="prim-ack-select"
                  className="select-field mono"
                  disabled={disabled}
                  value={node.config.writeAckPolicy}
                  onChange={(e) => {
                    const writeAckPolicy = e.target.value as "LEADER_ONLY" | "SYNC_QUORUM" | "SYNC_ALL";
                    updateNode(node.id, (n) =>
                      n.kind === "replicated_primary" ? { ...n, config: { ...n.config, writeAckPolicy } } : n
                    );
                  }}
                >
                  <option value="LEADER_ONLY">LEADER_ONLY</option>
                  <option value="SYNC_QUORUM">SYNC_QUORUM</option>
                  <option value="SYNC_ALL">SYNC_ALL</option>
                </select>
              </div>
            </div>

            <div className="form-row-2col mb-6">
              <div className="form-row">
                <label htmlFor="prim-standby-stage" className="form-label">
                  Standby Ack Stage
                </label>
                <select
                  id="prim-standby-stage"
                  className="select-field mono"
                  disabled={disabled}
                  value={node.config.standbyAckStage}
                  onChange={(e) => {
                    const standbyAckStage = e.target.value as "LOG_RECEIVED" | "APPLIED";
                    updateNode(node.id, (n) =>
                      n.kind === "replicated_primary" ? { ...n, config: { ...n.config, standbyAckStage } } : n
                    );
                  }}
                >
                  <option value="APPLIED">APPLIED</option>
                  <option value="LOG_RECEIVED">LOG_RECEIVED</option>
                </select>
              </div>

              <div className="form-row">
                <label htmlFor="prim-sync-quorum" className="form-label">
                  Sync Replicas Required
                </label>
                <input
                  id="prim-sync-quorum"
                  type="number"
                  min={0}
                  className="input-field mono"
                  disabled={disabled || node.config.replicationMode === "ASYNC"}
                  value={node.config.requiredSyncReplicas ?? ""}
                  onChange={(e) => {
                    const trimmed = e.target.value.trim();
                    updateNode(node.id, (n) => {
                      if (n.kind !== "replicated_primary") return n;
                      const { requiredSyncReplicas: _omit, ...rest } = n.config;
                      if (!trimmed) return { ...n, config: rest };
                      return {
                        ...n,
                        config: { ...rest, requiredSyncReplicas: parsePositiveIntOrFallback(trimmed, 1, 0) }
                      };
                    });
                  }}
                />
              </div>
            </div>

            <div className="form-row-2col mb-6">
              <div className="form-row">
                <label htmlFor="prim-durability-select" className="form-label">
                  Crash Durability Mode
                </label>
                <select
                  id="prim-durability-select"
                  className="select-field mono"
                  disabled={disabled}
                  value={node.config.crashDurabilityMode}
                  onChange={(e) => {
                    const crashDurabilityMode = e.target.value as "DURABLE_WAL" | "VOLATILE_TAIL_LOSS";
                    updateNode(node.id, (n) =>
                      n.kind === "replicated_primary"
                        ? { ...n, config: { ...n.config, crashDurabilityMode } }
                        : n
                    );
                  }}
                >
                  <option value="DURABLE_WAL">DURABLE_WAL</option>
                  <option value="VOLATILE_TAIL_LOSS">VOLATILE_TAIL_LOSS</option>
                </select>
              </div>

              <div className="form-row">
                <label htmlFor="prim-ack-timeout" className="form-label">
                  Ack Timeout (ms)
                </label>
                <input
                  id="prim-ack-timeout"
                  type="number"
                  min={1}
                  placeholder="optional"
                  className="input-field mono"
                  disabled={disabled}
                  value={node.config.writeAckTimeoutMs ?? ""}
                  onChange={(e) => {
                    const trimmed = e.target.value.trim();
                    updateNode(node.id, (n) => {
                      if (n.kind !== "replicated_primary") return n;
                      const { writeAckTimeoutMs: _omit, ...rest } = n.config;
                      if (!trimmed) return { ...n, config: rest };
                      return {
                        ...n,
                        config: { ...rest, writeAckTimeoutMs: parseFiniteOrFallback(trimmed, 250, 1) }
                      };
                    });
                  }}
                />
              </div>
            </div>

            {node.config.crashDurabilityMode === "VOLATILE_TAIL_LOSS" && (
              <div className="form-row mb-6">
                <label htmlFor="prim-wal-flush-ms" className="form-label">
                  WAL Flush Interval (ms)
                </label>
                <input
                  id="prim-wal-flush-ms"
                  type="number"
                  min={1}
                  className="input-field mono"
                  disabled={disabled}
                  value={node.config.walFlushIntervalMs ?? ""}
                  onChange={(e) => {
                    const trimmed = e.target.value.trim();
                    updateNode(node.id, (n) => {
                      if (n.kind !== "replicated_primary") return n;
                      const { walFlushIntervalMs: _omit, ...rest } = n.config;
                      if (!trimmed) return { ...n, config: rest };
                      return {
                        ...n,
                        config: { ...rest, walFlushIntervalMs: parseFiniteOrFallback(trimmed, 50, 1) }
                      };
                    });
                  }}
                />
              </div>
            )}

            <p className="item-card-meta mono">
              Recovery: {node.config.recoveryPolicy} · Timeout: {node.config.writeTimeoutBehavior}
            </p>
          </fieldset>

          <div className="form-row-2col">
            <div className="form-row">
              <label htmlFor="prim-read-ms" className="form-label">
                Read Latency (ms)
              </label>
              <input
                id="prim-read-ms"
                type="number"
                min={0}
                className="input-field mono"
                disabled={disabled}
                value={node.config.readLatencyMs}
                onChange={(e) => {
                  const readLatencyMs = parseFiniteOrFallback(e.target.value, node.config.readLatencyMs, 0);
                  updateNode(node.id, (n) =>
                    n.kind === "replicated_primary" ? { ...n, config: { ...n.config, readLatencyMs } } : n
                  );
                }}
              />
            </div>

            <div className="form-row">
              <label htmlFor="prim-write-ms" className="form-label">
                Write Latency (ms)
              </label>
              <input
                id="prim-write-ms"
                type="number"
                min={0}
                className="input-field mono"
                disabled={disabled}
                value={node.config.writeLatencyMs}
                onChange={(e) => {
                  const writeLatencyMs = parseFiniteOrFallback(e.target.value, node.config.writeLatencyMs, 0);
                  updateNode(node.id, (n) =>
                    n.kind === "replicated_primary" ? { ...n, config: { ...n.config, writeLatencyMs } } : n
                  );
                }}
              />
            </div>
          </div>

          <div className="form-row-2col">
            <div className="form-row">
              <label htmlFor="prim-conn-input" className="form-label">
                Max Connections
              </label>
              <input
                id="prim-conn-input"
                type="number"
                min={1}
                className="input-field mono"
                disabled={disabled}
                value={node.config.maxConnections}
                onChange={(e) => {
                  const maxConnections = parsePositiveIntOrFallback(e.target.value, node.config.maxConnections, 1);
                  updateNode(node.id, (n) =>
                    n.kind === "replicated_primary" ? { ...n, config: { ...n.config, maxConnections } } : n
                  );
                }}
              />
            </div>

            <div className="form-row">
              <label htmlFor="prim-delay-ms" className="form-label">
                Replication Delay (ms)
              </label>
              <input
                id="prim-delay-ms"
                type="number"
                min={0}
                className="input-field mono"
                disabled={disabled}
                value={node.config.replicationDelayMs ?? 0}
                onChange={(e) => {
                  const replicationDelayMs = parseFiniteOrFallback(e.target.value, 0, 0);
                  updateNode(node.id, (n) =>
                    n.kind === "replicated_primary" ? { ...n, config: { ...n.config, replicationDelayMs } } : n
                  );
                }}
              />
            </div>
          </div>

          <fieldset className="fieldset-panel">
            <legend className="form-label">Attached Replicas</legend>
            {replicaNodes.length === 0 ? (
              <p className="item-card-meta">Add Read Replica nodes first.</p>
            ) : (
              replicaNodes.map((rep) => {
                const checked = node.config.replicaIds.includes(rep.id);
                return (
                  <label key={rep.id} className="checkbox-row mono">
                    <input
                      type="checkbox"
                      disabled={disabled}
                      checked={checked}
                      onChange={(e) => {
                        const nextChecked = e.target.checked;
                        updateNode(node.id, (n) => {
                          if (n.kind !== "replicated_primary") return n;
                          const replicaIds = nextChecked
                            ? n.config.replicaIds.includes(rep.id)
                              ? n.config.replicaIds
                              : [...n.config.replicaIds, rep.id]
                            : n.config.replicaIds.filter((id) => id !== rep.id);
                          return { ...n, config: { ...n.config, replicaIds } };
                        });
                      }}
                    />
                    {rep.id}
                  </label>
                );
              })
            )}
          </fieldset>
        </>
      )}

      {node.kind === "replicated_replica" && (
        <>
          <div className="form-row">
            <label htmlFor="rep-primary-select" className="form-label">
              Primary Node ID
            </label>
            <select
              id="rep-primary-select"
              className="select-field mono"
              disabled={disabled}
              value={node.config.primaryId}
              onChange={(e) => {
                const primaryId = e.target.value;
                updateNode(node.id, (n) =>
                  n.kind === "replicated_replica" ? { ...n, config: { ...n.config, primaryId } } : n
                );
              }}
            >
              {primaryNodes.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.id} ({p.label})
                </option>
              ))}
              {!primaryNodes.some((p) => p.id === node.config.primaryId) && (
                <option value={node.config.primaryId}>{node.config.primaryId} (missing)</option>
              )}
            </select>
          </div>

          <fieldset className="fieldset-panel">
            <legend className="form-label">Read Consistency & Crash Persistence</legend>
            <div className="form-row-2col mb-6">
              <div className="form-row">
                <label htmlFor="rep-consistency-select" className="form-label">
                  Default Consistency
                </label>
                <select
                  id="rep-consistency-select"
                  className="select-field mono"
                  disabled={disabled}
                  value={node.config.defaultReadConsistency}
                  onChange={(e) => {
                    const defaultReadConsistency = e.target.value as
                      | "EVENTUAL"
                      | "MONOTONIC_READS"
                      | "READ_YOUR_WRITES"
                      | "PRIMARY_LOCAL_READ";
                    updateNode(node.id, (n) =>
                      n.kind === "replicated_replica"
                        ? { ...n, config: { ...n.config, defaultReadConsistency } }
                        : n
                    );
                  }}
                >
                  <option value="EVENTUAL">EVENTUAL</option>
                  <option value="MONOTONIC_READS">MONOTONIC_READS</option>
                  <option value="READ_YOUR_WRITES">READ_YOUR_WRITES</option>
                  <option value="PRIMARY_LOCAL_READ">PRIMARY_LOCAL_READ</option>
                </select>
              </div>

              <div className="form-row">
                <label htmlFor="rep-behavior-select" className="form-label">
                  Violation Behavior
                </label>
                <select
                  id="rep-behavior-select"
                  className="select-field mono"
                  disabled={disabled}
                  value={node.config.consistencyViolationBehavior}
                  onChange={(e) => {
                    const consistencyViolationBehavior = e.target.value as
                      | "SERVE_ANYWAY"
                      | "FAIL_UNMET_503"
                      | "WAIT_FOR_LSN"
                      | "FORWARD_TO_PRIMARY";
                    updateNode(node.id, (n) =>
                      n.kind === "replicated_replica"
                        ? { ...n, config: { ...n.config, consistencyViolationBehavior } }
                        : n
                    );
                  }}
                >
                  <option value="SERVE_ANYWAY">SERVE_ANYWAY</option>
                  <option value="FAIL_UNMET_503">FAIL_UNMET_503</option>
                  <option value="WAIT_FOR_LSN">WAIT_FOR_LSN</option>
                  <option value="FORWARD_TO_PRIMARY">FORWARD_TO_PRIMARY</option>
                </select>
              </div>
            </div>

            <div className="form-row-2col">
              <div className="form-row">
                <label htmlFor="rep-crash-persistence" className="form-label">
                  Crash Persistence
                </label>
                <select
                  id="rep-crash-persistence"
                  className="select-field mono"
                  disabled={disabled}
                  value={node.config.crashPersistence}
                  onChange={(e) => {
                    const crashPersistence = e.target.value as "PERSISTENT_KV" | "VOLATILE_RESET";
                    updateNode(node.id, (n) =>
                      n.kind === "replicated_replica" ? { ...n, config: { ...n.config, crashPersistence } } : n
                    );
                  }}
                >
                  <option value="PERSISTENT_KV">PERSISTENT_KV</option>
                  <option value="VOLATILE_RESET">VOLATILE_RESET</option>
                </select>
              </div>

              <div className="form-row">
                <label htmlFor="rep-wait-timeout" className="form-label">
                  Wait LSN Timeout (ms)
                </label>
                <input
                  id="rep-wait-timeout"
                  type="number"
                  min={1}
                  className="input-field mono"
                  disabled={disabled || node.config.consistencyViolationBehavior !== "WAIT_FOR_LSN"}
                  value={node.config.waitForLsnTimeoutMs ?? ""}
                  onChange={(e) => {
                    const trimmed = e.target.value.trim();
                    updateNode(node.id, (n) => {
                      if (n.kind !== "replicated_replica") return n;
                      const { waitForLsnTimeoutMs: _omit, ...rest } = n.config;
                      if (!trimmed) return { ...n, config: rest };
                      return {
                        ...n,
                        config: { ...rest, waitForLsnTimeoutMs: parseFiniteOrFallback(trimmed, 250, 1) }
                      };
                    });
                  }}
                />
              </div>
            </div>
          </fieldset>

          <div className="form-row-2col">
            <div className="form-row">
              <label htmlFor="rep-apply-ms" className="form-label">
                Apply Latency (ms)
              </label>
              <input
                id="rep-apply-ms"
                type="number"
                min={0}
                className="input-field mono"
                disabled={disabled}
                value={node.config.applyLatencyMs}
                onChange={(e) => {
                  const applyLatencyMs = parseFiniteOrFallback(e.target.value, node.config.applyLatencyMs, 0);
                  updateNode(node.id, (n) =>
                    n.kind === "replicated_replica" ? { ...n, config: { ...n.config, applyLatencyMs } } : n
                  );
                }}
              />
            </div>

            <div className="form-row">
              <label htmlFor="rep-read-ms" className="form-label">
                Read Latency (ms)
              </label>
              <input
                id="rep-read-ms"
                type="number"
                min={0}
                className="input-field mono"
                disabled={disabled}
                value={node.config.readLatencyMs}
                onChange={(e) => {
                  const readLatencyMs = parseFiniteOrFallback(e.target.value, node.config.readLatencyMs, 0);
                  updateNode(node.id, (n) =>
                    n.kind === "replicated_replica" ? { ...n, config: { ...n.config, readLatencyMs } } : n
                  );
                }}
              />
            </div>
          </div>

          <div className="form-row-2col">
            <div className="form-row">
              <label htmlFor="rep-conn-input" className="form-label">
                Max Connections
              </label>
              <input
                id="rep-conn-input"
                type="number"
                min={1}
                className="input-field mono"
                disabled={disabled}
                value={node.config.maxConnections}
                onChange={(e) => {
                  const maxConnections = parsePositiveIntOrFallback(e.target.value, node.config.maxConnections, 1);
                  updateNode(node.id, (n) =>
                    n.kind === "replicated_replica" ? { ...n, config: { ...n.config, maxConnections } } : n
                  );
                }}
              />
            </div>

            <div className="form-row">
              <label htmlFor="rep-ooo-input" className="form-label">
                Max OOO Buffer
              </label>
              <input
                id="rep-ooo-input"
                type="number"
                min={0}
                className="input-field mono"
                disabled={disabled}
                value={node.config.maxOutOfOrderBuffer ?? 64}
                onChange={(e) => {
                  const maxOutOfOrderBuffer = parsePositiveIntOrFallback(e.target.value, 64, 0);
                  updateNode(node.id, (n) =>
                    n.kind === "replicated_replica"
                      ? { ...n, config: { ...n.config, maxOutOfOrderBuffer } }
                      : n
                  );
                }}
              />
            </div>
          </div>
        </>
      )}

      {!disabled && (
        <button
          type="button"
          className="btn btn-danger"
          onClick={() => {
            deleteNode(node.id);
          }}
        >
          Delete Node
        </button>
      )}
    </div>
  );
}
