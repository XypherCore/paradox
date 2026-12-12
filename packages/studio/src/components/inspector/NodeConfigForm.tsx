import { RAFT_RESOURCE_CEILINGS } from "@paradox/protocols";
import { RESILIENCE_LIMIT_CEILINGS } from "@paradox/resilience";
import type { ExperimentNode } from "@paradox/schema";
import { useStudioStore } from "../../state/studio-store.js";
import {
  CircuitBreakerEditor,
  IdempotencyEditor,
  RetryPolicyEditor,
  TokenBucketEditor
} from "./ResilienceConfigEditors.js";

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

function toMutableRetryPolicy(policy: Parameters<typeof RetryPolicyEditor>[0]["value"] & object) {
  const { retryableFailureReasons, ...rest } = policy;
  return {
    ...rest,
    ...(retryableFailureReasons !== undefined
      ? { retryableFailureReasons: [...retryableFailureReasons] }
      : {})
  };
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
  const messageQueueNodes = allNodes.filter((n) => n.kind === "message_queue");
  const raftNodes = allNodes.filter((n) => n.kind === "raft_node");
  const consumerCandidates = allNodes.filter(
    (n) => n.kind === "app_server" || n.kind === "database" || n.kind === "replicated_primary"
  );
  const writeTargetCandidates = allNodes.filter(
    (n) => n.kind === "database" || n.kind === "replicated_primary"
  );
  const readTargetCandidates = allNodes.filter(
    (n) => n.kind === "database" || n.kind === "replicated_primary" || n.kind === "replicated_replica"
  );
  const hasReplicationNodes = primaryNodes.length > 0 || replicaNodes.length > 0;
  const hasConsensusNodes = raftNodes.length > 0;

  return (
    <div className="form-grid">
      <div className="item-card-header">
        <span className="badge mono">{node.id}</span>
        <button
          type="button"
          className="btn btn-sm"
          onClick={() => {
            openModelDocs(node.kind);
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

          <RetryPolicyEditor
            idPrefix={`node-${node.id}`}
            legend="Client Retry & Idempotency"
            value={node.config.retryPolicy}
            attachIdempotencyKey={node.config.attachIdempotencyKey}
            disabled={disabled}
            onChangeAttachIdempotencyKey={(attachIdempotencyKey) => {
              updateNode(node.id, (n) => {
                if (n.kind !== "client") return n;
                const { attachIdempotencyKey: _omit, ...rest } = n.config;
                return attachIdempotencyKey ? { ...n, config: { ...rest, attachIdempotencyKey: true } } : { ...n, config: rest };
              });
            }}
            onChange={(retryPolicy) => {
              updateNode(node.id, (n) => {
                if (n.kind !== "client") return n;
                const { retryPolicy: _omit, ...rest } = n.config;
                return retryPolicy
                  ? { ...n, config: { ...rest, retryPolicy: toMutableRetryPolicy(retryPolicy) } }
                  : { ...n, config: rest };
              });
            }}
          />

          {(hasConsensusNodes ||
            Boolean(node.config.consensusPeerIds?.length) ||
            node.config.raftReadConsistency !== undefined) && (
            <fieldset className="fieldset-panel">
              <legend className="form-label">Raft Consensus Routing (v1.3.0)</legend>
              <div className="form-row mb-6">
                <label htmlFor="client-raft-read-select" className="form-label">
                  Consensus Read Consistency
                </label>
                <select
                  id="client-raft-read-select"
                  className="select-field mono"
                  disabled={disabled}
                  value={node.config.raftReadConsistency ?? ""}
                  onChange={(e) => {
                    const val = e.target.value;
                    updateNode(node.id, (n) => {
                      if (n.kind !== "client") return n;
                      const { raftReadConsistency: _omit, ...rest } = n.config;
                      return val
                        ? {
                            ...n,
                            config: {
                              ...rest,
                              raftReadConsistency: val as "READ_AS_LOG_ENTRY" | "STALE_LOCAL_READ"
                            }
                          }
                        : { ...n, config: rest };
                    });
                  }}
                >
                  <option value="">Default (cluster node policy)</option>
                  <option value="READ_AS_LOG_ENTRY">READ_AS_LOG_ENTRY (ordered Raft log)</option>
                  <option value="STALE_LOCAL_READ">STALE_LOCAL_READ (non-linearizable)</option>
                </select>
              </div>
              <div className="form-row">
                <span className="form-label">Redirectable Raft Peer IDs</span>
                {raftNodes.length === 0 ? (
                  <p className="item-card-meta">Add a Raft cluster first.</p>
                ) : (
                  raftNodes.map((cand) => {
                    const checked = node.config.consensusPeerIds?.includes(cand.id) ?? false;
                    return (
                      <label key={cand.id} className="checkbox-row mono">
                        <input
                          type="checkbox"
                          disabled={disabled}
                          checked={checked}
                          onChange={(e) => {
                            const nextChecked = e.target.checked;
                            updateNode(node.id, (n) => {
                              if (n.kind !== "client") return n;
                              const current = n.config.consensusPeerIds ?? [];
                              const nextList = nextChecked
                                ? Array.from(new Set([...current, cand.id]))
                                : current.filter((id) => id !== cand.id);
                              const { consensusPeerIds: _omit, ...rest } = n.config;
                              return nextList.length > 0
                                ? { ...n, config: { ...rest, consensusPeerIds: nextList } }
                                : { ...n, config: rest };
                            });
                          }}
                        />
                        {cand.id} ({cand.label})
                      </label>
                    );
                  })
                )}
              </div>
            </fieldset>
          )}

          <CircuitBreakerEditor
            idPrefix={`node-${node.id}`}
            legend="Client Circuit Breaker"
            value={node.config.circuitBreaker}
            disabled={disabled}
            onChange={(circuitBreaker) => {
              updateNode(node.id, (n) => {
                if (n.kind !== "client") return n;
                const { circuitBreaker: _omit, ...rest } = n.config;
                return circuitBreaker ? { ...n, config: { ...rest, circuitBreaker } } : { ...n, config: rest };
              });
            }}
          />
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
                  const targetNode = allNodes.find((cand) => cand.id === val);
                  updateNode(node.id, (n) => {
                    if (n.kind !== "app_server") return n;
                    const { downstreamTargetId: _omit, downstreamQueueTarget: _omitQueue, ...rest } = n.config;
                    if (!val) return { ...n, config: rest };
                    return {
                      ...n,
                      config: {
                        ...rest,
                        downstreamTargetId: val,
                        ...(targetNode?.kind === "message_queue" ? { downstreamQueueTarget: true } : {})
                      }
                    };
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
                {messageQueueNodes.map((mq) => (
                  <option key={mq.id} value={mq.id}>
                    {mq.id} (Message Queue)
                  </option>
                ))}
                {raftNodes.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.id} (Raft)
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
                  disabled ||
                  (!node.config.downstreamTargetId &&
                    !node.config.downstreamWriteTargetId &&
                    !node.config.downstreamConsensusTargets?.length)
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

          {(hasConsensusNodes ||
            Boolean(node.config.downstreamConsensusTargets?.length) ||
            node.config.raftReadConsistency !== undefined) && (
            <fieldset className="fieldset-panel">
              <legend className="form-label">Raft Consensus Downstream Targets (v1.3.0)</legend>
              <div className="form-row mb-6">
                <label htmlFor="app-raft-read-select" className="form-label">
                  Consensus Read Consistency
                </label>
                <select
                  id="app-raft-read-select"
                  className="select-field mono"
                  disabled={disabled}
                  value={node.config.raftReadConsistency ?? ""}
                  onChange={(e) => {
                    const val = e.target.value;
                    updateNode(node.id, (n) => {
                      if (n.kind !== "app_server") return n;
                      const { raftReadConsistency: _omit, ...rest } = n.config;
                      return val
                        ? {
                            ...n,
                            config: {
                              ...rest,
                              raftReadConsistency: val as "READ_AS_LOG_ENTRY" | "STALE_LOCAL_READ"
                            }
                          }
                        : { ...n, config: rest };
                    });
                  }}
                >
                  <option value="">Default (cluster node policy)</option>
                  <option value="READ_AS_LOG_ENTRY">READ_AS_LOG_ENTRY (ordered Raft log)</option>
                  <option value="STALE_LOCAL_READ">STALE_LOCAL_READ (non-linearizable)</option>
                </select>
              </div>
              <div className="form-row">
                <span className="form-label">Consensus Failover Peer List</span>
                {raftNodes.length === 0 ? (
                  <p className="item-card-meta">Add a Raft cluster first.</p>
                ) : (
                  raftNodes.map((cand) => {
                    const checked = node.config.downstreamConsensusTargets?.includes(cand.id) ?? false;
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
                              const current = n.config.downstreamConsensusTargets ?? [];
                              const nextList = nextChecked
                                ? Array.from(new Set([...current, cand.id]))
                                : current.filter((id) => id !== cand.id);
                              const { downstreamConsensusTargets: _omit, ...rest } = n.config;
                              return nextList.length > 0
                                ? { ...n, config: { ...rest, downstreamConsensusTargets: nextList } }
                                : { ...n, config: rest };
                            });
                          }}
                        />
                        {cand.id} ({cand.label})
                      </label>
                    );
                  })
                )}
              </div>
            </fieldset>
          )}

          <TokenBucketEditor
            idPrefix={`node-${node.id}`}
            legend="Ingress Rate Limiter"
            value={node.config.rateLimiter}
            disabled={disabled}
            onChange={(rateLimiter) => {
              updateNode(node.id, (n) => {
                if (n.kind !== "app_server") return n;
                const { rateLimiter: _omit, ...rest } = n.config;
                return rateLimiter ? { ...n, config: { ...rest, rateLimiter } } : { ...n, config: rest };
              });
            }}
          />

          <RetryPolicyEditor
            idPrefix={`node-${node.id}`}
            legend="Downstream Retry & Idempotency"
            value={node.config.downstreamRetryPolicy}
            attachIdempotencyKey={node.config.attachIdempotencyKey}
            disabled={disabled}
            onChangeAttachIdempotencyKey={(attachIdempotencyKey) => {
              updateNode(node.id, (n) => {
                if (n.kind !== "app_server") return n;
                const { attachIdempotencyKey: _omit, ...rest } = n.config;
                return attachIdempotencyKey ? { ...n, config: { ...rest, attachIdempotencyKey: true } } : { ...n, config: rest };
              });
            }}
            onChange={(downstreamRetryPolicy) => {
              updateNode(node.id, (n) => {
                if (n.kind !== "app_server") return n;
                const { downstreamRetryPolicy: _omit, ...rest } = n.config;
                return downstreamRetryPolicy
                  ? {
                      ...n,
                      config: {
                        ...rest,
                        downstreamRetryPolicy: toMutableRetryPolicy(downstreamRetryPolicy)
                      }
                    }
                  : { ...n, config: rest };
              });
            }}
          />

          <CircuitBreakerEditor
            idPrefix={`node-${node.id}`}
            legend="Downstream Circuit Breaker"
            value={node.config.downstreamCircuitBreaker}
            disabled={disabled}
            onChange={(downstreamCircuitBreaker) => {
              updateNode(node.id, (n) => {
                if (n.kind !== "app_server") return n;
                const { downstreamCircuitBreaker: _omit, ...rest } = n.config;
                return downstreamCircuitBreaker
                  ? { ...n, config: { ...rest, downstreamCircuitBreaker } }
                  : { ...n, config: rest };
              });
            }}
          />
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

          <TokenBucketEditor
            idPrefix={`node-${node.id}`}
            legend="Database Rate Limiter"
            value={node.config.rateLimiter}
            disabled={disabled}
            onChange={(rateLimiter) => {
              updateNode(node.id, (n) => {
                if (n.kind !== "database") return n;
                const { rateLimiter: _omit, ...rest } = n.config;
                return rateLimiter ? { ...n, config: { ...rest, rateLimiter } } : { ...n, config: rest };
              });
            }}
          />

          <IdempotencyEditor
            idPrefix={`node-${node.id}`}
            legend="Write Idempotency Deduplication"
            value={node.config.idempotency}
            disabled={disabled}
            onChange={(idempotency) => {
              updateNode(node.id, (n) => {
                if (n.kind !== "database") return n;
                const { idempotency: _omit, ...rest } = n.config;
                return idempotency ? { ...n, config: { ...rest, idempotency } } : { ...n, config: rest };
              });
            }}
          />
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

          <TokenBucketEditor
            idPrefix={`node-${node.id}`}
            legend="Primary Rate Limiter"
            value={node.config.rateLimiter}
            disabled={disabled}
            onChange={(rateLimiter) => {
              updateNode(node.id, (n) => {
                if (n.kind !== "replicated_primary") return n;
                const { rateLimiter: _omit, ...rest } = n.config;
                return rateLimiter ? { ...n, config: { ...rest, rateLimiter } } : { ...n, config: rest };
              });
            }}
          />

          <IdempotencyEditor
            idPrefix={`node-${node.id}`}
            legend="Primary Idempotency Deduplication"
            value={node.config.idempotency}
            disabled={disabled}
            onChange={(idempotency) => {
              updateNode(node.id, (n) => {
                if (n.kind !== "replicated_primary") return n;
                const { idempotency: _omit, ...rest } = n.config;
                return idempotency ? { ...n, config: { ...rest, idempotency } } : { ...n, config: rest };
              });
            }}
          />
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

      {node.kind === "message_queue" && (
        <>
          <div className="form-row-2col">
            <div className="form-row">
              <label htmlFor="mq-guarantee-select" className="form-label">
                Delivery Guarantee
              </label>
              <select
                id="mq-guarantee-select"
                className="select-field mono"
                disabled={disabled}
                value={node.config.deliveryGuarantee}
                onChange={(e) => {
                  const deliveryGuarantee = e.target.value as "AT_MOST_ONCE" | "AT_LEAST_ONCE";
                  updateNode(node.id, (n) =>
                    n.kind === "message_queue"
                      ? { ...n, config: { ...n.config, deliveryGuarantee } }
                      : n
                  );
                }}
              >
                <option value="AT_LEAST_ONCE">AT_LEAST_ONCE</option>
                <option value="AT_MOST_ONCE">AT_MOST_ONCE</option>
              </select>
            </div>

            <div className="form-row">
              <label htmlFor="mq-prod-ack-select" className="form-label">
                Producer Ack Mode
              </label>
              <select
                id="mq-prod-ack-select"
                className="select-field mono"
                disabled={disabled}
                value={node.config.producerAckMode ?? "ON_ENQUEUE"}
                onChange={(e) => {
                  const producerAckMode = e.target.value as "ON_ENQUEUE" | "ON_CONSUMER_ACK";
                  updateNode(node.id, (n) =>
                    n.kind === "message_queue" ? { ...n, config: { ...n.config, producerAckMode } } : n
                  );
                }}
              >
                <option value="ON_ENQUEUE">ON_ENQUEUE</option>
                <option value="ON_CONSUMER_ACK">ON_CONSUMER_ACK</option>
              </select>
            </div>
          </div>

          <div className="form-row-2col">
            <div className="form-row">
              <label htmlFor="mq-overflow-select" className="form-label">
                Overflow Policy
              </label>
              <select
                id="mq-overflow-select"
                className="select-field mono"
                disabled={disabled}
                value={node.config.overflowPolicy}
                onChange={(e) => {
                  const overflowPolicy = e.target.value as "REJECT_NEW" | "DROP_OLDEST" | "DEAD_LETTER_NEW";
                  updateNode(node.id, (n) =>
                    n.kind === "message_queue" ? { ...n, config: { ...n.config, overflowPolicy } } : n
                  );
                }}
              >
                <option value="REJECT_NEW">REJECT_NEW</option>
                <option value="DROP_OLDEST">DROP_OLDEST</option>
                <option value="DEAD_LETTER_NEW">DEAD_LETTER_NEW</option>
              </select>
            </div>

            <div className="form-row">
              <label htmlFor="mq-durability-select" className="form-label">
                Durability Mode
              </label>
              <select
                id="mq-durability-select"
                className="select-field mono"
                disabled={disabled}
                value={node.config.durabilityMode}
                onChange={(e) => {
                  const durabilityMode = e.target.value as "IN_MEMORY" | "DURABLE_LOG";
                  updateNode(node.id, (n) =>
                    n.kind === "message_queue" ? { ...n, config: { ...n.config, durabilityMode } } : n
                  );
                }}
              >
                <option value="DURABLE_LOG">DURABLE_LOG</option>
                <option value="IN_MEMORY">IN_MEMORY</option>
              </select>
            </div>
          </div>

          <div className="form-row-2col">
            <div className="form-row">
              <label htmlFor="mq-max-depth" className="form-label">
                Max Queue Depth
              </label>
              <input
                id="mq-max-depth"
                type="number"
                min={1}
                max={RESILIENCE_LIMIT_CEILINGS.maxQueueDepthPerNode}
                className="input-field mono"
                disabled={disabled}
                value={node.config.maxQueueDepth}
                onChange={(e) => {
                  const maxQueueDepth = Math.min(
                    RESILIENCE_LIMIT_CEILINGS.maxQueueDepthPerNode,
                    parsePositiveIntOrFallback(e.target.value, node.config.maxQueueDepth, 1)
                  );
                  updateNode(node.id, (n) =>
                    n.kind === "message_queue" ? { ...n, config: { ...n.config, maxQueueDepth } } : n
                  );
                }}
              />
            </div>

            <div className="form-row">
              <label htmlFor="mq-max-inflight" className="form-label">
                Max In-Flight Deliveries
              </label>
              <input
                id="mq-max-inflight"
                type="number"
                min={1}
                max={RESILIENCE_LIMIT_CEILINGS.maxInFlightDeliveriesPerQueue}
                className="input-field mono"
                disabled={disabled}
                value={node.config.maxInFlightDeliveries}
                onChange={(e) => {
                  const maxInFlightDeliveries = Math.min(
                    RESILIENCE_LIMIT_CEILINGS.maxInFlightDeliveriesPerQueue,
                    parsePositiveIntOrFallback(e.target.value, node.config.maxInFlightDeliveries, 1)
                  );
                  updateNode(node.id, (n) =>
                    n.kind === "message_queue"
                      ? { ...n, config: { ...n.config, maxInFlightDeliveries } }
                      : n
                  );
                }}
              />
            </div>

            <div className="form-row">
              <label htmlFor="mq-max-deliveries" className="form-label">
                Max Deliveries
              </label>
              <input
                id="mq-max-deliveries"
                type="number"
                min={1}
                max={32}
                className="input-field mono"
                disabled={disabled}
                value={node.config.maxDeliveries}
                onChange={(e) => {
                  const maxDeliveries = Math.min(
                    32,
                    parsePositiveIntOrFallback(e.target.value, node.config.maxDeliveries, 1)
                  );
                  updateNode(node.id, (n) =>
                    n.kind === "message_queue" ? { ...n, config: { ...n.config, maxDeliveries } } : n
                  );
                }}
              />
            </div>

            <div className="form-row">
              <label htmlFor="mq-ack-timeout" className="form-label">
                Ack Timeout (ms)
              </label>
              <input
                id="mq-ack-timeout"
                type="number"
                min={1}
                className="input-field mono"
                disabled={disabled}
                value={node.config.ackTimeoutMs}
                onChange={(e) => {
                  const ackTimeoutMs = parseFiniteOrFallback(e.target.value, node.config.ackTimeoutMs, 1);
                  updateNode(node.id, (n) =>
                    n.kind === "message_queue" ? { ...n, config: { ...n.config, ackTimeoutMs } } : n
                  );
                }}
              />
            </div>

            <div className="form-row">
              <label htmlFor="mq-redelivery-delay" className="form-label">
                Redelivery Delay (ms)
              </label>
              <input
                id="mq-redelivery-delay"
                type="number"
                min={0}
                className="input-field mono"
                disabled={disabled}
                value={node.config.redeliveryDelayMs ?? 0}
                onChange={(e) => {
                  const redeliveryDelayMs = parseFiniteOrFallback(e.target.value, 0, 0);
                  updateNode(node.id, (n) =>
                    n.kind === "message_queue"
                      ? { ...n, config: { ...n.config, redeliveryDelayMs } }
                      : n
                  );
                }}
              />
            </div>

            <div className="form-row">
              <label htmlFor="mq-ttl-ms" className="form-label">
                Message TTL (ms, optional)
              </label>
              <input
                id="mq-ttl-ms"
                type="number"
                min={1}
                className="input-field mono"
                disabled={disabled}
                value={node.config.messageTtlMs ?? ""}
                onChange={(e) => {
                  const trimmed = e.target.value.trim();
                  updateNode(node.id, (n) => {
                    if (n.kind !== "message_queue") return n;
                    const { messageTtlMs: _omit, ...rest } = n.config;
                    if (!trimmed) return { ...n, config: rest };
                    return {
                      ...n,
                      config: {
                        ...rest,
                        messageTtlMs: parseFiniteOrFallback(trimmed, 2000, 1)
                      }
                    };
                  });
                }}
              />
            </div>

            <div className="form-row">
              <label htmlFor="mq-watermark" className="form-label">
                High Watermark Ratio (0..1]
              </label>
              <input
                id="mq-watermark"
                type="number"
                min={0.05}
                max={1}
                step={0.05}
                className="input-field mono"
                disabled={disabled}
                value={node.config.highWatermarkRatio ?? 0.8}
                onChange={(e) => {
                  const highWatermarkRatio = Math.min(
                    1,
                    parseFiniteOrFallback(e.target.value, node.config.highWatermarkRatio ?? 0.8, 0.05)
                  );
                  updateNode(node.id, (n) =>
                    n.kind === "message_queue"
                      ? { ...n, config: { ...n.config, highWatermarkRatio } }
                      : n
                  );
                }}
              />
            </div>

            <div className="form-row">
              <label htmlFor="mq-dlq-depth" className="form-label">
                Max DLQ Depth
              </label>
              <input
                id="mq-dlq-depth"
                type="number"
                min={0}
                max={RESILIENCE_LIMIT_CEILINGS.maxDlqDepthPerQueue}
                className="input-field mono"
                disabled={disabled}
                value={node.config.maxDlqDepth}
                onChange={(e) => {
                  const num = Number(e.target.value);
                  const maxDlqDepth = Number.isFinite(num)
                    ? Math.min(RESILIENCE_LIMIT_CEILINGS.maxDlqDepthPerQueue, Math.max(0, Math.trunc(num)))
                    : node.config.maxDlqDepth;
                  updateNode(node.id, (n) =>
                    n.kind === "message_queue" ? { ...n, config: { ...n.config, maxDlqDepth } } : n
                  );
                }}
              />
            </div>
          </div>

          <div className="form-row">
            <label htmlFor="mq-dlq-policy" className="form-label">
              DLQ Retention Policy
            </label>
            <select
              id="mq-dlq-policy"
              className="select-field mono"
              disabled={disabled}
              value={node.config.dlqRetentionPolicy ?? "DROP_OLDEST_DLQ"}
              onChange={(e) => {
                const dlqRetentionPolicy = e.target.value as "DROP_OLDEST_DLQ" | "REJECT_WHEN_FULL";
                updateNode(node.id, (n) =>
                  n.kind === "message_queue" ? { ...n, config: { ...n.config, dlqRetentionPolicy } } : n
                );
              }}
            >
              <option value="DROP_OLDEST_DLQ">DROP_OLDEST_DLQ</option>
              <option value="REJECT_WHEN_FULL">REJECT_WHEN_FULL</option>
            </select>
          </div>

          <fieldset className="fieldset-panel">
            <legend className="form-label">Queue Consumers (at least 1)</legend>
            {consumerCandidates.length === 0 ? (
              <p className="item-card-meta">Add App Server, Database, or Primary nodes first.</p>
            ) : (
              consumerCandidates.map((cand) => {
                const checked = node.config.consumerIds.includes(cand.id);
                return (
                  <label key={cand.id} className="checkbox-row mono">
                    <input
                      type="checkbox"
                      disabled={disabled}
                      checked={checked}
                      onChange={(e) => {
                        const isChecked = e.target.checked;
                        updateNode(node.id, (n) => {
                          if (n.kind !== "message_queue") return n;
                          const next = isChecked
                            ? Array.from(new Set([...n.config.consumerIds, cand.id]))
                            : n.config.consumerIds.filter((id) => id !== cand.id);
                          return {
                            ...n,
                            config: {
                              ...n.config,
                              consumerIds: next.length > 0 ? next : n.config.consumerIds
                            }
                          };
                        });
                      }}
                    />
                    {cand.id} ({cand.label})
                  </label>
                );
              })
            )}
          </fieldset>

          <TokenBucketEditor
            idPrefix={`node-${node.id}`}
            legend="Queue Rate Limiter"
            value={node.config.rateLimiter}
            disabled={disabled}
            onChange={(rateLimiter) => {
              updateNode(node.id, (n) => {
                if (n.kind !== "message_queue") return n;
                const { rateLimiter: _omit, ...rest } = n.config;
                return rateLimiter ? { ...n, config: { ...rest, rateLimiter } } : { ...n, config: rest };
              });
            }}
          />

          <IdempotencyEditor
            idPrefix={`node-${node.id}`}
            legend="Queue Publish Deduplication"
            value={node.config.idempotency}
            disabled={disabled}
            onChange={(idempotency) => {
              updateNode(node.id, (n) => {
                if (n.kind !== "message_queue") return n;
                const { idempotency: _omit, ...rest } = n.config;
                return idempotency ? { ...n, config: { ...rest, idempotency } } : { ...n, config: rest };
              });
            }}
          />
        </>
      )}

      {node.kind === "raft_node" && (
        <>
          <fieldset className="fieldset-panel">
            <legend className="form-label">Raft Consensus Configuration (v1.3.0)</legend>
            <div className="form-row-2col mb-6">
              <div className="form-row">
                <label htmlFor="raft-cluster-id" className="form-label">
                  Cluster ID
                </label>
                <input
                  id="raft-cluster-id"
                  type="text"
                  className="input-field mono"
                  disabled={disabled}
                  value={node.config.clusterId}
                  onChange={(e) => {
                    const clusterId = e.target.value;
                    updateNode(node.id, (n) =>
                      n.kind === "raft_node" ? { ...n, config: { ...n.config, clusterId } } : n
                    );
                  }}
                />
              </div>

              <div className="form-row">
                <span className="form-label">Persistence Mode</span>
                <span className="badge mono">{node.config.storageMode}</span>
              </div>
            </div>

            <div className="form-row mb-6">
              <span className="form-label">
                Fixed Cluster Membership ({node.config.clusterNodeIds.length} nodes · Q=
                {Math.floor(node.config.clusterNodeIds.length / 2) + 1})
              </span>
              <span className="item-card-meta mono">{node.config.clusterNodeIds.join(", ")}</span>
            </div>

            <div className="form-row mb-6">
              <label htmlFor="raft-read-consistency" className="form-label">
                Client Read Consistency Policy
              </label>
              <select
                id="raft-read-consistency"
                className="select-field mono"
                disabled={disabled}
                value={node.config.readConsistency}
                onChange={(e) => {
                  const readConsistency = e.target.value;
                  updateNode(node.id, (n) =>
                    n.kind === "raft_node" ? { ...n, config: { ...n.config, readConsistency } } : n
                  );
                }}
              >
                <option value="READ_AS_LOG_ENTRY">READ_AS_LOG_ENTRY (ordered Raft log)</option>
                <option value="STALE_LOCAL_READ">STALE_LOCAL_READ (non-linearizable)</option>
              </select>
            </div>

            <div className="form-row-2col mb-6">
              <div className="form-row">
                <label htmlFor="raft-heartbeat-ms" className="form-label">
                  Heartbeat Interval (ms)
                </label>
                <input
                  id="raft-heartbeat-ms"
                  type="number"
                  min={1}
                  step="any"
                  className="input-field mono"
                  disabled={disabled}
                  value={node.config.heartbeatIntervalMs}
                  onChange={(e) => {
                    const heartbeatIntervalMs = parseFiniteOrFallback(
                      e.target.value,
                      node.config.heartbeatIntervalMs,
                      0.1
                    );
                    updateNode(node.id, (n) =>
                      n.kind === "raft_node" ? { ...n, config: { ...n.config, heartbeatIntervalMs } } : n
                    );
                  }}
                />
              </div>

              <div className="form-row">
                <label htmlFor="raft-disk-flush-ms" className="form-label">
                  Disk Flush Latency (ms)
                </label>
                <input
                  id="raft-disk-flush-ms"
                  type="number"
                  min={0}
                  step="any"
                  className="input-field mono"
                  disabled={disabled}
                  value={node.config.diskFlushLatencyMs}
                  onChange={(e) => {
                    const diskFlushLatencyMs = parseFiniteOrFallback(
                      e.target.value,
                      node.config.diskFlushLatencyMs,
                      0
                    );
                    updateNode(node.id, (n) =>
                      n.kind === "raft_node" ? { ...n, config: { ...n.config, diskFlushLatencyMs } } : n
                    );
                  }}
                />
              </div>
            </div>

            <div className="form-row-2col mb-6">
              <div className="form-row">
                <label htmlFor="raft-election-min-ms" className="form-label">
                  Election Timeout Min (ms)
                </label>
                <input
                  id="raft-election-min-ms"
                  type="number"
                  min={1}
                  step="any"
                  className="input-field mono"
                  disabled={disabled}
                  value={node.config.electionTimeoutMinMs}
                  onChange={(e) => {
                    const electionTimeoutMinMs = parseFiniteOrFallback(
                      e.target.value,
                      node.config.electionTimeoutMinMs,
                      1
                    );
                    updateNode(node.id, (n) =>
                      n.kind === "raft_node" ? { ...n, config: { ...n.config, electionTimeoutMinMs } } : n
                    );
                  }}
                />
              </div>

              <div className="form-row">
                <label htmlFor="raft-election-max-ms" className="form-label">
                  Election Timeout Max (ms)
                </label>
                <input
                  id="raft-election-max-ms"
                  type="number"
                  min={1}
                  step="any"
                  className="input-field mono"
                  disabled={disabled}
                  value={node.config.electionTimeoutMaxMs}
                  onChange={(e) => {
                    const electionTimeoutMaxMs = parseFiniteOrFallback(
                      e.target.value,
                      node.config.electionTimeoutMaxMs,
                      1
                    );
                    updateNode(node.id, (n) =>
                      n.kind === "raft_node" ? { ...n, config: { ...n.config, electionTimeoutMaxMs } } : n
                    );
                  }}
                />
              </div>
            </div>

            <div className="form-row-2col">
              <div className="form-row">
                <label htmlFor="raft-max-log" className="form-label">
                  Max Log Entries
                </label>
                <input
                  id="raft-max-log"
                  type="number"
                  min={1}
                  max={RAFT_RESOURCE_CEILINGS.hardMaxLogEntries}
                  placeholder={String(RAFT_RESOURCE_CEILINGS.defaultMaxLogEntries)}
                  className="input-field mono"
                  disabled={disabled}
                  value={node.config.maxLogEntries ?? ""}
                  onChange={(e) => {
                    const trimmed = e.target.value.trim();
                    updateNode(node.id, (n) => {
                      if (n.kind !== "raft_node") return n;
                      const { maxLogEntries: _omit, ...rest } = n.config;
                      if (!trimmed) return { ...n, config: rest };
                      return {
                        ...n,
                        config: {
                          ...rest,
                          maxLogEntries: Math.min(
                            RAFT_RESOURCE_CEILINGS.hardMaxLogEntries,
                            parsePositiveIntOrFallback(trimmed, RAFT_RESOURCE_CEILINGS.defaultMaxLogEntries, 1)
                          )
                        }
                      };
                    });
                  }}
                />
              </div>

              <div className="form-row">
                <label htmlFor="raft-max-persist" className="form-label">
                  Max Persist Queue
                </label>
                <input
                  id="raft-max-persist"
                  type="number"
                  min={1}
                  max={RAFT_RESOURCE_CEILINGS.hardMaxPendingPersistenceOpsPerNode}
                  placeholder={String(RAFT_RESOURCE_CEILINGS.defaultMaxPendingPersistenceOpsPerNode)}
                  className="input-field mono"
                  disabled={disabled}
                  value={node.config.maxPendingPersistenceOpsPerNode ?? ""}
                  onChange={(e) => {
                    const trimmed = e.target.value.trim();
                    updateNode(node.id, (n) => {
                      if (n.kind !== "raft_node") return n;
                      const { maxPendingPersistenceOpsPerNode: _omit, ...rest } = n.config;
                      if (!trimmed) return { ...n, config: rest };
                      return {
                        ...n,
                        config: {
                          ...rest,
                          maxPendingPersistenceOpsPerNode: Math.min(
                            RAFT_RESOURCE_CEILINGS.hardMaxPendingPersistenceOpsPerNode,
                            parsePositiveIntOrFallback(
                              trimmed,
                              RAFT_RESOURCE_CEILINGS.defaultMaxPendingPersistenceOpsPerNode,
                              1
                            )
                          )
                        }
                      };
                    });
                  }}
                />
              </div>
            </div>
          </fieldset>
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
