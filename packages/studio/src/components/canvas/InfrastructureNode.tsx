import { memo } from "react";
import { Handle, Position, type Node, type NodeProps } from "@xyflow/react";
import type { NodeTelemetrySnapshot } from "@paradox/components";
import type { ExperimentNode } from "@paradox/schema";

export interface InfraNodeData extends Record<string, unknown> {
  readonly nodeDef: ExperimentNode;
  readonly telemetry: NodeTelemetrySnapshot | undefined;
  readonly hasErrorIssue: boolean;
  readonly isMutated?: boolean;
  readonly replicaLagEntries?: number;
  readonly hasConsistencyViolation?: boolean;
}

export type InfraFlowNode = Node<InfraNodeData, "infraNode">;

function kindLabel(kind: ExperimentNode["kind"]): string {
  switch (kind) {
    case "client":
      return "CLIENT";
    case "load_balancer":
      return "LOAD BALANCER";
    case "app_server":
      return "APP SERVER";
    case "database":
      return "DATABASE";
    case "replicated_primary":
      return "PRIMARY DB";
    case "replicated_replica":
      return "READ REPLICA";
    case "message_queue":
      return "MESSAGE QUEUE";
  }
}

function numExtra(extra: Readonly<Record<string, unknown>> | undefined, key: string): number | null {
  const val = extra?.[key];
  return typeof val === "number" && Number.isFinite(val) ? val : null;
}

function strExtra(extra: Readonly<Record<string, unknown>> | undefined, key: string): string | null {
  const val = extra?.[key];
  return typeof val === "string" && val.length > 0 ? val : null;
}

export const InfrastructureNode = memo(function InfrastructureNode({ data, selected }: NodeProps<InfraFlowNode>) {
  const { nodeDef, telemetry, hasErrorIssue, isMutated, replicaLagEntries, hasConsistencyViolation } = data;
  const availability = telemetry?.availability ?? "HEALTHY";
  const isCrashed = availability === "CRASHED";
  const activeSlots = telemetry?.activeSlots ?? 0;
  const maxSlots = telemetry?.maxSlots ?? 0;
  const queueDepth = telemetry?.queueDepth ?? 0;
  const maxQueueDepth = telemetry?.maxQueueDepth ?? 0;
  const utilizationRatio = maxSlots > 0 ? Math.min(1, activeSlots / maxSlots) : 0;

  let cardClass = "rf-infra-node";
  if (selected) cardClass += " rf-infra-node-selected";
  if (isMutated) cardClass += " rf-infra-node-mutated";
  if (isCrashed) cardClass += " rf-infra-node-crashed";
  else if (hasConsistencyViolation) cardClass += " rf-infra-node-repl-alert";

  let fillClass = "util-fill";
  if (isCrashed || utilizationRatio >= 0.95) {
    fillClass += " util-fill-error";
  } else if (utilizationRatio >= 0.75 || queueDepth > 0) {
    fillClass += " util-fill-warn";
  }

  const extra = telemetry?.extra;
  const primaryEpoch = numExtra(extra, "epoch");
  const primaryHeadLsn = numExtra(extra, "headLsn");
  const primaryMaxLag = numExtra(extra, "maxLagEntries");
  const primaryPendingAcks = numExtra(extra, "pendingWriteAcks");
  const primaryMode =
    strExtra(extra, "replicationMode") ??
    (nodeDef.kind === "replicated_primary" ? nodeDef.config.replicationMode : null);

  const replicaReceivedLsn = numExtra(extra, "receivedLsn");
  const replicaAppliedLsn = numExtra(extra, "appliedLsn");
  const replicaOooCount = numExtra(extra, "outOfOrderBufferedCount");
  const replicaConsistency =
    strExtra(extra, "defaultReadConsistency") ??
    (nodeDef.kind === "replicated_replica" ? nodeDef.config.defaultReadConsistency : null);

  return (
    <div className={cardClass}>
      <Handle type="target" position={Position.Left} />
      <div className="rf-infra-node-header">
        <span className="rf-infra-node-kind">{kindLabel(nodeDef.kind)}</span>
        <span className="topbar-group">
          {isMutated && <span className="badge-mutated">MOD</span>}
          <span className={isCrashed ? "badge badge-error" : hasErrorIssue ? "badge badge-warn" : "badge badge-running"}>
            {isCrashed ? "CRASHED" : telemetry ? "HEALTHY" : "READY"}
          </span>
        </span>
      </div>

      <div className="rf-infra-node-label">{nodeDef.label}</div>
      <div className="item-card-meta mono">
        {nodeDef.id}
        {nodeDef.kind === "replicated_primary" && primaryMode ? ` · ${primaryMode}` : ""}
        {nodeDef.kind === "replicated_replica" && replicaConsistency ? ` · ${replicaConsistency}` : ""}
      </div>

      <div className="rf-infra-node-metrics mono">
        <span>
          Slots: {activeSlots}/{maxSlots > 0 ? maxSlots : "-"}
        </span>
        <span>
          Queue: {queueDepth}/{maxQueueDepth > 0 ? maxQueueDepth : "-"}
        </span>
      </div>

      {nodeDef.kind === "replicated_primary" && (
        <div className="rf-infra-node-repl mono">
          <span>
            e{primaryEpoch ?? 1}:LSN {primaryHeadLsn ?? 0}
          </span>
          <span className={(primaryMaxLag ?? 0) > 0 ? "text-warn-soft" : undefined}>
            Lag:{primaryMaxLag ?? 0}
            {(primaryPendingAcks ?? 0) > 0 ? ` · AckWait:${String(primaryPendingAcks)}` : ""}
          </span>
        </div>
      )}

      {nodeDef.kind === "replicated_replica" && (
        <div className="rf-infra-node-repl mono">
          <span>
            Recv:{replicaReceivedLsn ?? 0} App:{replicaAppliedLsn ?? 0}
          </span>
          <span className={(replicaLagEntries ?? 0) > 0 || (replicaOooCount ?? 0) > 0 ? "text-warn-soft" : undefined}>
            Lag:{replicaLagEntries ?? 0}
            {(replicaOooCount ?? 0) > 0 ? ` · OOO:${String(replicaOooCount)}` : ""}
          </span>
        </div>
      )}

      <div className="util-track" aria-hidden="true">
        <div className={fillClass} style={{ width: `${String(Math.round(utilizationRatio * 100))}%` }} />
      </div>
      <Handle type="source" position={Position.Right} />
    </div>
  );
});
