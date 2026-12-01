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
  readonly onSelectLink: (linkId: string) => void;
}

export type NetworkFlowEdge = Edge<NetworkEdgeData, "networkLink">;

function clamp01(v: number): number {
  if (v <= 0) return 0;
  if (v >= 1) return 1;
  return v;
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

  let badgeClass = "rf-edge-badge mono";
  if (selected) badgeClass += " rf-edge-badge-selected";
  if (data?.isMutated) badgeClass += " rf-edge-badge-mutated";
  if (isFaulted) badgeClass += " rf-edge-badge-faulted";

  return (
    <>
      <BaseEdge
        id={id}
        path={edgePath}
        style={{
          stroke: isFaulted ? "#ef4444" : selected ? "#38bdf8" : "#4b5563",
          strokeWidth: selected ? 2.5 : 1.75,
          strokeDasharray: fwdConn === "DISCONNECTED" && revConn === "DISCONNECTED" ? "5 5" : undefined
        }}
      />

      {packets.map((pkt) => {
        const span = Math.max(1, pkt.deliverAtUs - pkt.sentAtUs);
        const progress = clamp01((virtualTimeUs - pkt.sentAtUs) / span);
        const t = pkt.direction === "FORWARD" ? progress : 1 - progress;
        const offsetSign = pkt.direction === "FORWARD" ? 6 : -6;
        const cx = sourceX + dx * t + nx * offsetSign;
        const cy = sourceY + dy * t + ny * offsetSign;
        const color = pkt.direction === "FORWARD" ? "#38bdf8" : "#22c55e";

        return (
          <circle
            key={pkt.messageId}
            cx={cx}
            cy={cy}
            r={3.8}
            fill={color}
            stroke="#0b0d10"
            strokeWidth={1}
            style={{ pointerEvents: "none" }}
          />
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
