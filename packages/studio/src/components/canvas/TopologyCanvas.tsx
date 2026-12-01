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
import { selectEffectiveExperiment, useStudioStore } from "../../state/studio-store.js";
import { InfrastructureNode, type InfraFlowNode } from "./InfrastructureNode.js";
import { NetworkLinkEdge, type NetworkFlowEdge } from "./NetworkLinkEdge.js";

const NODE_TYPES: NodeTypes = {
  infraNode: InfrastructureNode
};

const EDGE_TYPES: EdgeTypes = {
  networkLink: NetworkLinkEdge
};

export function TopologyCanvas() {
  const effectiveExperiment = useStudioStore(selectEffectiveExperiment);
  const activeBranchId = useStudioStore((s) => s.activeBranchId);
  const branches = useStudioStore((s) => s.branches);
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
  const [measuredMap, setMeasuredMap] = useState<
    Record<string, { readonly width?: number; readonly height?: number }>
  >({});

  const isEditable = runStatus === "IDLE" && activeBranchId === "trunk";

  const mutatedIds = useMemo(() => {
    const ids = new Set<string>();
    const activeBranch = branches.find((b) => b.branchId === activeBranchId);
    if (!activeBranch) return ids;
    for (const rec of activeBranch.appliedMutations) {
      const m = rec.mutation;
      if ("targetId" in m) ids.add(m.targetId);
      else if ("node" in m) ids.add(m.node.id);
      else if ("link" in m) ids.add(m.link.id);
      else if ("fault" in m) ids.add(m.fault.targetId);
    }
    return ids;
  }, [branches, activeBranchId]);

  const errorEntityIds = useMemo(() => {
    const ids = new Set<string>();
    for (const issue of validation.issues) {
      if (issue.severity === "error" && issue.entityId) {
        ids.add(issue.entityId);
      }
    }
    return ids;
  }, [validation.issues]);

  const baseNodes: InfraFlowNode[] = useMemo(
    () =>
      effectiveExperiment.nodes.map((nodeDef) => {
        const measured = measuredMap[nodeDef.id];
        return {
          id: nodeDef.id,
          type: "infraNode",
          position: nodeDef.position,
          ...(measured !== undefined ? { measured } : {}),
          selected: selectedNodeId === nodeDef.id,
          draggable: isEditable,
          data: {
            nodeDef,
            telemetry: nodeTelemetryById[nodeDef.id],
            hasErrorIssue: errorEntityIds.has(nodeDef.id),
            isMutated: mutatedIds.has(nodeDef.id)
          }
        };
      }),
    [effectiveExperiment.nodes, measuredMap, selectedNodeId, isEditable, nodeTelemetryById, errorEntityIds, mutatedIds]
  );

  const nodes: InfraFlowNode[] = useMemo(() => {
    const activeDragIds = Object.keys(dragPositions);
    if (activeDragIds.length === 0) {
      return baseNodes;
    }
    return baseNodes.map((node) => {
      const dragPos = dragPositions[node.id];
      return dragPos ? { ...node, position: dragPos, dragging: true } : node;
    });
  }, [baseNodes, dragPositions]);

  const edges: NetworkFlowEdge[] = useMemo(
    () =>
      effectiveExperiment.links.map((linkDef) => ({
        id: linkDef.id,
        type: "networkLink",
        source: linkDef.sourceId,
        target: linkDef.targetId,
        selected: selectedLinkId === linkDef.id,
        data: {
          linkDef,
          telemetry: linkTelemetryById[linkDef.id],
          virtualTimeUs,
          isMutated: mutatedIds.has(linkDef.id),
          onSelectLink: selectLink
        }
      })),
    [effectiveExperiment.links, selectedLinkId, linkTelemetryById, virtualTimeUs, mutatedIds, selectLink]
  );

  const handleNodesChange: OnNodesChange<InfraFlowNode> = useCallback(
    (changes) => {
      const dimChanges = changes.getByType("dimensions");
      if (dimChanges.length > 0) {
        setMeasuredMap((prev) => {
          let updated: Record<string, { readonly width?: number; readonly height?: number }> | null = null;
          for (const ch of dimChanges) {
            if (!ch.dimensions) continue;
            const cur = prev[ch.id];
            if (cur?.width === ch.dimensions.width && cur?.height === ch.dimensions.height) {
              continue;
            }
            if (!updated) {
              updated = { ...prev };
            }
            updated[ch.id] = {
              width: ch.dimensions.width,
              height: ch.dimensions.height
            };
          }
          return updated ?? prev;
        });
      }

      if (!isEditable) return;
      for (const ch of changes.getByType("position")) {
        if (ch.position) {
          const nextPos = ch.position;
          if (ch.dragging) {
            setDragPositions((prev) => ({ ...prev, [ch.id]: nextPos }));
          } else {
            setDragPositions((prev) => {
              if (!(ch.id in prev)) return prev;
              const { [ch.id]: _removed, ...rest } = prev;
              return rest;
            });
            moveNodePosition(ch.id, nextPos);
          }
        }
      }
    },
    [isEditable, moveNodePosition]
  );

  const handleConnect = (conn: Connection) => {
    if (!isEditable || !conn.source || !conn.target) return;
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
        nodesDraggable={isEditable}
        nodesConnectable={isEditable}
        elementsSelectable
        deleteKeyCode={null}
        fitView
        forceColorMode="dark"
        onNodeClick={(_event, node) => {
          selectNode(node.id);
        }}
        onNodeDragStart={(_event, node) => {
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
        className="mono canvas-worker-status"
        data-testid="worker-status-pill"
        data-canonical-hash={canonicalStateHash ?? ""}
        data-run-status={runStatus}
      >
        {canonicalStateHash ? `hash:${canonicalStateHash.slice(0, 12)} · ` : ""}
        {networkLockdownActive ? "worker:offline-locked" : "worker:ready"}
      </div>
    </main>
  );
}
