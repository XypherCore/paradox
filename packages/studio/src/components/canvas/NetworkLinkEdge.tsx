import { memo } from "react";
import { BaseEdge, EdgeLabelRenderer, getStraightPath, type Edge, type EdgeProps } from "@xyflow/react";
import type { LinkTelemetrySnapshot } from "@paradox/components";
import type { SimTimeUs } from "@paradox/core";
import type { ExperimentLink } from "@paradox/schema";

export interface NetworkEdgeData extends Record<string, unknown> {
  readonly linkDef: ExperimentLink;
  readonly telemetry: LinkTelemetrySnapshot | undefined;
  readonly virtualTimeUs: SimTimeUs;
  readonly isMutated?: boolean;
  readonly replicationStreamLabel?: string;
  readonly onSelectLink: (linkId: string) => void;
}

export type NetworkFlowEdge = Edge<NetworkEdgeData, "networkLink">;

function clamp01(v: number): number {
  if (v <= 0) return 0;
  if (v >= 1) return 1;
  return v;
}

function packetColor(kind: string, direction: "FORWARD" | "REVERSE"): string {
  switch (kind) {
    case "REPL_APPEND_REQ":
      return "#c084fc";
    case "REPL_APPEND_ACK":
      return "#34d399";
    case "REPL_NACK_GAP":
      return "#f59e0b";
    case "REPL_FORWARD_READ":
    case "REPL_FORWARD_RESP":
      return "#f472b6";
    case "MQ_ENQUEUE":
      return "#818cf8";
    case "MQ_ENQUEUE_ACK":
      return "#60a5fa";
    case "MQ_DELIVER":
      return "#a855f7";
    case "MQ_ACK":
      return "#34d399";
    case "MQ_NACK":
      return "#fb7185";
    case "RAFT_REQUEST_VOTE":
      return "#f59e0b";
    case "RAFT_REQUEST_VOTE_RESP":
      return "#fbbf24";
    case "RAFT_APPEND_ENTRIES":
      return "#38bdf8";
    case "RAFT_APPEND_ENTRIES_RESP":
      return "#22d3ee";
    default:
      return direction === "FORWARD" ? "#38bdf8" : "#22c55e";
  }
}

export const NetworkLinkEdge = memo(function NetworkLinkEdge({
  id,
  sourceX,
  sourceY,
  targetX,
  targetY,
  selected,
  data
}: EdgeProps<NetworkFlowEdge>) {
  const [edgePath, labelX, labelY] = getStraightPath({
    sourceX,
    sourceY,
    targetX,
    targetY
  });

  const linkDef = data?.linkDef;
  const telemetry = data?.telemetry;
  const virtualTimeUs = data?.virtualTimeUs ?? 0;

  const fwdConn = telemetry?.forward.connectivity ?? linkDef?.forward.connectivity ?? "CONNECTED";
  const revConn = telemetry?.reverse.connectivity ?? linkDef?.reverse.connectivity ?? "CONNECTED";
  const fwdLatency = telemetry?.forward.effectiveLatencyMs ?? linkDef?.forward.baseLatencyMs ?? 0;
  const revLatency = telemetry?.reverse.effectiveLatencyMs ?? linkDef?.reverse.baseLatencyMs ?? 0;
  const fwdLoss = telemetry?.forward.effectivePacketLossRate ?? linkDef?.forward.packetLossRate ?? 0;
  const revLoss = telemetry?.reverse.effectivePacketLossRate ?? linkDef?.reverse.packetLossRate ?? 0;

  const isFaulted =
    fwdConn === "DISCONNECTED" || revConn === "DISCONNECTED" || fwdLoss > 0 || revLoss > 0;

  const dx = targetX - sourceX;
  const dy = targetY - sourceY;
  const length = Math.hypot(dx, dy) || 1;
  const nx = -dy / length;
  const ny = dx / length;

  const packets = telemetry?.inFlightMessages ?? [];
  const replLabel = data?.replicationStreamLabel;

  let badgeClass = "rf-edge-badge mono";
  if (selected) badgeClass += " rf-edge-badge-selected";
  if (data?.isMutated) badgeClass += " rf-edge-badge-mutated";
  if (isFaulted) badgeClass += " rf-edge-badge-faulted";
  if (replLabel) badgeClass += " rf-edge-badge-repl";

  return (
    <>
      <BaseEdge
        id={id}
        path={edgePath}
        style={{
          stroke: isFaulted ? "#ef4444" : selected ? "#38bdf8" : replLabel ? "#8b5cf6" : "#4b5563",
          strokeWidth: selected ? 2.5 : 1.75,
          strokeDasharray:
            fwdConn === "DISCONNECTED" && revConn === "DISCONNECTED"
              ? "5 5"
              : replLabel
                ? "6 2"
                : undefined
        }}
      />

      {packets.map((pkt) => {
        const span = Math.max(1, pkt.deliverAtUs - pkt.sentAtUs);
        const progress = clamp01((virtualTimeUs - pkt.sentAtUs) / span);
        const t = pkt.direction === "FORWARD" ? progress : 1 - progress;
        const offsetSign = pkt.direction === "FORWARD" ? 6 : -6;
        const cx = sourceX + dx * t + nx * offsetSign;
        const cy = sourceY + dy * t + ny * offsetSign;
        const color = packetColor(pkt.kind, pkt.direction);

        return (
          <circle
            key={pkt.messageId}
            cx={cx}
            cy={cy}
            r={pkt.kind.startsWith("REPL_") ? 4.2 : 3.8}
            fill={color}
            stroke="#0b0d10"
            strokeWidth={1}
            style={{ pointerEvents: "none" }}
          >
            <title>
              {pkt.kind} ({pkt.requestId})
            </title>
          </circle>
        );
      })}

      <EdgeLabelRenderer>
        <div
          style={{
            position: "absolute",
            transform: `translate(-50%, -50%) translate(${String(labelX)}px, ${String(labelY)}px)`,
            pointerEvents: "all"
          }}
        >
          <button
            type="button"
            className={badgeClass}
            onClick={() => {
              if (linkDef) {
                data?.onSelectLink(linkDef.id);
              }
            }}
          >
            {replLabel && <div className="rf-edge-repl-tag">REPL · {replLabel}</div>}
            <div>
              → {fwdLatency}ms {fwdConn === "DISCONNECTED" ? "DOWN" : fwdLoss > 0 ? `${Math.round(fwdLoss * 100)}%` : "OK"}
              {data?.isMutated ? " · MOD" : ""}
            </div>
            <div>
              ← {revLatency}ms {revConn === "DISCONNECTED" ? "DOWN" : revLoss > 0 ? `${Math.round(revLoss * 100)}%` : "OK"}
            </div>
          </button>
        </div>
      </EdgeLabelRenderer>
    </>
  );
});
