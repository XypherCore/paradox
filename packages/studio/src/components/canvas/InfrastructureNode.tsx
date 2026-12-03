import { memo } from "react";
import { Handle, Position, type Node, type NodeProps } from "@xyflow/react";
import type { NodeTelemetrySnapshot } from "@paradox/components";
import type { ExperimentNode } from "@paradox/schema";

export interface InfraNodeData extends Record<string, unknown> {
  readonly nodeDef: ExperimentNode;
  readonly telemetry: NodeTelemetrySnapshot | undefined;
  readonly hasErrorIssue: boolean;
  readonly isMutated?: boolean;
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
  }
}

export const InfrastructureNode = memo(function InfrastructureNode({ data, selected }: NodeProps<InfraFlowNode>) {
  const { nodeDef, telemetry, hasErrorIssue, isMutated } = data;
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

  let fillClass = "util-fill";
  if (isCrashed || utilizationRatio >= 0.95) {
    fillClass += " util-fill-error";
  } else if (utilizationRatio >= 0.75 || queueDepth > 0) {
    fillClass += " util-fill-warn";
  }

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
      <div className="item-card-meta mono">{nodeDef.id}</div>

      <div className="rf-infra-node-metrics mono">
        <span>
          Slots: {activeSlots}/{maxSlots > 0 ? maxSlots : "-"}
        </span>
        <span>
          Queue: {queueDepth}/{maxQueueDepth > 0 ? maxQueueDepth : "-"}
        </span>
      </div>

      <div className="util-track" aria-hidden="true">
        <div className={fillClass} style={{ width: `${String(Math.round(utilizationRatio * 100))}%` }} />
      </div>
      <Handle type="source" position={Position.Right} />
    </div>
  );
});
