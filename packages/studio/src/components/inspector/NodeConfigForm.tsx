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

  return (
    <div className="form-grid">
      <div className="item-card-header">
        <span className="badge mono">{node.id}</span>
        <button
          type="button"
          className="btn btn-sm"
          onClick={() => {
            openModelDocs(
              node.kind === "replicated_primary" || node.kind === "replicated_replica" ? "database" : node.kind
            );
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
                disabled={disabled || !node.config.downstreamTargetId}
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
