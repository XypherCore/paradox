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
  const replicationSummary = useStudioStore((s) => s.replicationSummary);
  const consensusNodeDetails = useStudioStore((s) => s.consensusNodeDetails);
  const consensusClusters = useStudioStore((s) => s.consensusClusters);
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

  const expNodes = effectiveExperiment.nodes;
  const expLinks = effectiveExperiment.links;

  const replicaLagMap = useMemo(() => {
    const map = new Map<string, number>();
    for (const nt of Object.values(nodeTelemetryById)) {
      if (nt.kind !== "replicated_primary" || !nt.extra) continue;
      const replicas: unknown = nt.extra.replicas;
      if (!Array.isArray(replicas)) continue;
      for (const item of replicas) {
        if (item && typeof item === "object") {
          const rec = item as Readonly<Record<string, unknown>>;
          const rId = rec.replicaId;
          const lag = rec.lagEntries;
          if (typeof rId === "string" && typeof lag === "number") {
            map.set(rId, lag);
          }
        }
      }
    }
    return map;
  }, [nodeTelemetryById]);

  const hasConsistencyViolation = Boolean(
    replicationSummary &&
      (replicationSummary.ackedWritesLost > 0 ||
        replicationSummary.enforcedViolations.readYourWrites > 0 ||
        replicationSummary.enforcedViolations.monotonicReads > 0 ||
        replicationSummary.enforcedViolations.primaryLocalRead > 0 ||
        replicationSummary.enforcedViolations.consistentPrefix > 0)
  );

  const nodeKindById = useMemo(() => {
    const map = new Map<string, string>();
    for (const n of expNodes) {
      map.set(n.id, n.kind);
    }
    return map;
  }, [expNodes]);

  const primaryModeById = useMemo(() => {
    const map = new Map<string, string>();
    for (const n of expNodes) {
      if (n.kind === "replicated_primary") {
        map.set(n.id, n.config.replicationMode);
      }
    }
    return map;
  }, [expNodes]);

  const hasConsensusViolationClusterIds = useMemo(() => {
    const ids = new Set<string>();
    for (const cluster of consensusClusters) {
      if (cluster.invariantReport.violationCount > 0) {
        ids.add(cluster.clusterId);
      }
    }
    return ids;
  }, [consensusClusters]);

  const baseNodes: InfraFlowNode[] = useMemo(
    () =>
      expNodes.map((nodeDef) => {
        const measured = measuredMap[nodeDef.id];
        const replicaLagEntries =
          nodeDef.kind === "replicated_replica" ? replicaLagMap.get(nodeDef.id) : undefined;
        const showConsistencyAlert =
          ((nodeDef.kind === "replicated_primary" || nodeDef.kind === "replicated_replica") &&
            hasConsistencyViolation) ||
          (nodeDef.kind === "raft_node" && hasConsensusViolationClusterIds.has(nodeDef.config.clusterId));
        const consensusDetail =
          nodeDef.kind === "raft_node" ? consensusNodeDetails[nodeDef.id] : undefined;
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
            isMutated: mutatedIds.has(nodeDef.id),
            ...(replicaLagEntries !== undefined ? { replicaLagEntries } : {}),
            ...(showConsistencyAlert ? { hasConsistencyViolation: true } : {}),
            ...(consensusDetail !== undefined ? { consensusDetail } : {})
          }
        };
      }),
    [
      expNodes,
      measuredMap,
      selectedNodeId,
      isEditable,
      nodeTelemetryById,
      errorEntityIds,
      mutatedIds,
      replicaLagMap,
      hasConsistencyViolation,
      hasConsensusViolationClusterIds,
      consensusNodeDetails
    ]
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
      expLinks.map((linkDef) => {
        const srcKind = nodeKindById.get(linkDef.sourceId);
        const tgtKind = nodeKindById.get(linkDef.targetId);
        let replicationStreamLabel: string | undefined;
        const primaryMode =
          srcKind === "replicated_primary" && tgtKind === "replicated_replica"
            ? primaryModeById.get(linkDef.sourceId)
            : tgtKind === "replicated_primary" && srcKind === "replicated_replica"
              ? primaryModeById.get(linkDef.targetId)
              : undefined;
        if (primaryMode) {
          const replicaId =
            srcKind === "replicated_replica" ? linkDef.sourceId : linkDef.targetId;
          const lag = replicaLagMap.get(replicaId);
          replicationStreamLabel =
            lag !== undefined && lag > 0
              ? `${primaryMode} · LAG ${String(lag)}`
              : primaryMode;
        }
        return {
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
            ...(replicationStreamLabel !== undefined ? { replicationStreamLabel } : {}),
            onSelectLink: selectLink
          }
        };
      }),
    [
      expLinks,
      nodeKindById,
      primaryModeById,
      replicaLagMap,
      selectedLinkId,
      linkTelemetryById,
      virtualTimeUs,
      mutatedIds,
      selectLink
    ]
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
