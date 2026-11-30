import { useCallback, useMemo, useState } from "react";
import {
  Background,
  BackgroundVariant,
  Controls,
  ReactFlow,
  type Connection,
  type EdgeTypes,
  type NodeTypes,
  type OnNodesChange
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { useStudioStore } from "../../state/studio-store.js";
import { InfrastructureNode, type InfraFlowNode } from "./InfrastructureNode.js";
import { NetworkLinkEdge, type NetworkFlowEdge } from "./NetworkLinkEdge.js";

const NODE_TYPES: NodeTypes = {
  infraNode: InfrastructureNode
};

const EDGE_TYPES: EdgeTypes = {
  networkLink: NetworkLinkEdge
};

export function TopologyCanvas() {
  const draftExperiment = useStudioStore((s) => s.draftExperiment);
  const validation = useStudioStore((s) => s.validation);
  const runStatus = useStudioStore((s) => s.runStatus);
  const virtualTimeUs = useStudioStore((s) => s.virtualTimeUs);
  const nodeTelemetryById = useStudioStore((s) => s.nodeTelemetryById);
  const linkTelemetryById = useStudioStore((s) => s.linkTelemetryById);
  const selectedNodeId = useStudioStore((s) => s.selectedNodeId);
  const selectedLinkId = useStudioStore((s) => s.selectedLinkId);
  const canonicalStateHash = useStudioStore((s) => s.canonicalStateHash);
  const workerError = useStudioStore((s) => s.workerError);
  const lockNotice = useStudioStore((s) => s.lockNotice);
  const networkLockdownActive = useStudioStore((s) => s.networkLockdownActive);

  const selectNode = useStudioStore((s) => s.selectNode);
  const selectLink = useStudioStore((s) => s.selectLink);
  const moveNodePosition = useStudioStore((s) => s.moveNodePosition);
  const addLink = useStudioStore((s) => s.addLink);
  const dismissLockNotice = useStudioStore((s) => s.dismissLockNotice);
  const dismissWorkerError = useStudioStore((s) => s.dismissWorkerError);

  const [dragPositions, setDragPositions] = useState<Record<string, { readonly x: number; readonly y: number }>>({});

  const isIdle = runStatus === "IDLE";

  const errorEntityIds = useMemo(() => {
    const ids = new Set<string>();
    for (const issue of validation.issues) {
      if (issue.severity === "error" && issue.entityId) {
        ids.add(issue.entityId);
      }
    }
    return ids;
  }, [validation.issues]);

  const nodes: InfraFlowNode[] = useMemo(
    () =>
      draftExperiment.nodes.map((nodeDef) => ({
        id: nodeDef.id,
        type: "infraNode",
        position: dragPositions[nodeDef.id] ?? nodeDef.position,
        selected: selectedNodeId === nodeDef.id,
        draggable: isIdle,
        data: {
          nodeDef,
          telemetry: nodeTelemetryById[nodeDef.id],
          hasErrorIssue: errorEntityIds.has(nodeDef.id)
        }
      })),
    [draftExperiment.nodes, dragPositions, selectedNodeId, isIdle, nodeTelemetryById, errorEntityIds]
  );

  const edges: NetworkFlowEdge[] = useMemo(
    () =>
      draftExperiment.links.map((linkDef) => ({
        id: linkDef.id,
        type: "networkLink",
        source: linkDef.sourceId,
        target: linkDef.targetId,
        selected: selectedLinkId === linkDef.id,
        data: {
          linkDef,
          telemetry: linkTelemetryById[linkDef.id],
          virtualTimeUs,
          onSelectLink: selectLink
        }
      })),
    [draftExperiment.links, selectedLinkId, linkTelemetryById, virtualTimeUs, selectLink]
  );

  const handleNodesChange: OnNodesChange<InfraFlowNode> = useCallback(
    (changes) => {
      if (!isIdle) return;
      for (const ch of changes.getByType("position")) {
        if (ch.position) {
          const nextPos = ch.position;
          if (ch.dragging) {
            setDragPositions((prev) => ({ ...prev, [ch.id]: nextPos }));
          } else {
            setDragPositions((prev) => {
              const { [ch.id]: _removed, ...rest } = prev;
              return rest;
            });
            moveNodePosition(ch.id, nextPos);
          }
        }
      }
    },
    [isIdle, moveNodePosition]
  );

  const handleConnect = (conn: Connection) => {
    if (!isIdle || !conn.source || !conn.target) return;
    addLink(conn.source, conn.target);
  };

  return (
    <main className="zone-canvas" aria-label="Simulation Topology Canvas">
      {workerError && (
        <div role="alert" className="canvas-overlay-banner canvas-banner-error">
          <span>
            <strong>{workerError.code}:</strong> {workerError.message}
          </span>
          <button type="button" className="btn btn-sm" onClick={dismissWorkerError}>
            Dismiss
          </button>
        </div>
      )}

      {!workerError && lockNotice && (
        <div role="status" className="canvas-overlay-banner canvas-banner-warn">
          <span>{lockNotice}</span>
          <button type="button" className="btn btn-sm" onClick={dismissLockNotice}>
            Dismiss
          </button>
        </div>
      )}

      <ReactFlow
        nodes={nodes}
        edges={edges}
        nodeTypes={NODE_TYPES}
        edgeTypes={EDGE_TYPES}
        onNodesChange={handleNodesChange}
        nodesDraggable={isIdle}
        nodesConnectable={isIdle}
        elementsSelectable
        deleteKeyCode={null}
        fitView
        forceColorMode="dark"
        onNodeClick={(_event, node) => {
          selectNode(node.id);
        }}
        onEdgeClick={(_event, edge) => {
          selectLink(edge.id);
        }}
        onConnect={handleConnect}
        onPaneClick={() => {
          selectNode(null);
        }}
      >
        <Background variant={BackgroundVariant.Dots} gap={20} size={1} color="#232a35" />
        <Controls showInteractive={false} />
      </ReactFlow>

      <div
        className="mono"
        style={{
          position: "absolute",
          bottom: "8px",
          right: "10px",
          fontSize: "10px",
          color: "var(--text-muted)",
          backgroundColor: "rgba(11, 13, 16, 0.85)",
          padding: "3px 7px",
          borderRadius: "4px",
          border: "1px solid var(--border-subtle)"
        }}
      >
        {canonicalStateHash ? `hash:${canonicalStateHash.slice(0, 12)} · ` : ""}
        {networkLockdownActive ? "worker:offline-locked" : "worker:ready"}
      </div>
    </main>
  );
}
