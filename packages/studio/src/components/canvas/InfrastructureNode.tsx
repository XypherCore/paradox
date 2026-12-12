import { memo } from "react";
import { Handle, Position, type Node, type NodeProps } from "@xyflow/react";
import type { NodeTelemetrySnapshot } from "@paradox/components";
import type { ExperimentNode } from "@paradox/schema";
import type { ConsensusNodeDetailSnapshot } from "../../types/worker-protocol.js";

export interface InfraNodeData extends Record<string, unknown> {
  readonly nodeDef: ExperimentNode;
  readonly telemetry: NodeTelemetrySnapshot | undefined;
  readonly hasErrorIssue: boolean;
  readonly isMutated?: boolean;
  readonly replicaLagEntries?: number;
  readonly hasConsistencyViolation?: boolean;
  readonly consensusDetail?: ConsensusNodeDetailSnapshot;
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
    case "raft_node":
      return "RAFT NODE";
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

function boolExtra(extra: Readonly<Record<string, unknown>> | undefined, key: string): boolean {
  return extra?.[key] === true;
}

export const InfrastructureNode = memo(function InfrastructureNode({ data, selected }: NodeProps<InfraFlowNode>) {
  const { nodeDef, telemetry, hasErrorIssue, isMutated, replicaLagEntries, hasConsistencyViolation, consensusDetail } =
    data;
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

  const mqDlqDepth = numExtra(extra, "dlqDepth") ?? 0;
  const mqBackpressure = boolExtra(extra, "backpressureActive");
  const mqGuarantee =
    strExtra(extra, "deliveryGuarantee") ??
    (nodeDef.kind === "message_queue" ? nodeDef.config.deliveryGuarantee : null);
  const mqDurability =
    strExtra(extra, "durabilityMode") ??
    (nodeDef.kind === "message_queue" ? nodeDef.config.durabilityMode : null);

  const raftRole =
    consensusDetail?.role ??
    strExtra(extra, "role") ??
    (nodeDef.kind === "raft_node" ? "FOLLOWER" : null);
  const raftTerm = consensusDetail?.currentTerm ?? numExtra(extra, "currentTerm") ?? 0;
  const raftVotedFor =
    consensusDetail !== undefined ? consensusDetail.votedFor : strExtra(extra, "votedFor");
  const raftCommitIndex = consensusDetail?.commitIndex ?? numExtra(extra, "commitIndex") ?? 0;
  const raftLastApplied = consensusDetail?.lastApplied ?? numExtra(extra, "lastApplied") ?? 0;
  const raftLogLen = consensusDetail?.durableLogLength ?? numExtra(extra, "durableLogLength") ?? 0;
  const raftHalted = consensusDetail?.haltedByDiskFailure ?? false;

  const breakerState = strExtra(extra, "circuitBreakerState");
  const rateLimiterRejected = numExtra(extra, "rateLimiterRejected");
  const clockOffsetMs = numExtra(extra, "clockOffsetMs");
  const diskFailureMode = strExtra(extra, "diskFailureMode");
  const diskSlowActive = boolExtra(extra, "diskSlowActive");
  const hasDiskFailure = diskFailureMode !== null && diskFailureMode !== "NONE";
  const hasClockSkew = clockOffsetMs !== null && Math.abs(clockOffsetMs) >= 0.01;
  const hasResilienceAlert =
    breakerState === "OPEN" || hasDiskFailure || mqBackpressure || raftHalted;
  if (!isCrashed && !hasConsistencyViolation && hasResilienceAlert) {
    cardClass += " rf-infra-node-repl-alert";
  }
  const hasAnyResiliencePill =
    breakerState !== null ||
    (rateLimiterRejected !== null && rateLimiterRejected > 0) ||
    hasClockSkew ||
    hasDiskFailure ||
    diskSlowActive ||
    mqBackpressure ||
    raftHalted ||
    (nodeDef.kind === "raft_node" && consensusDetail !== undefined);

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
        {nodeDef.kind === "message_queue" && mqGuarantee ? ` · ${mqGuarantee}` : ""}
        {nodeDef.kind === "raft_node" && raftRole ? ` · ${raftRole} · T${String(raftTerm)}` : ""}
      </div>

      <div className="rf-infra-node-metrics mono">
        <span>
          {nodeDef.kind === "message_queue"
            ? "InFlight"
            : nodeDef.kind === "raft_node"
              ? "Persist"
              : "Slots"}
          : {activeSlots}/{maxSlots > 0 ? maxSlots : "-"}
        </span>
        <span>
          {nodeDef.kind === "message_queue" ? "Depth" : "Queue"}: {queueDepth}/
          {maxQueueDepth > 0 ? maxQueueDepth : "-"}
        </span>
      </div>

      {nodeDef.kind === "message_queue" && (
        <div className="rf-infra-node-repl mono">
          <span>{mqDurability ?? "IN_MEMORY"}</span>
          <span className={mqDlqDepth > 0 || mqBackpressure ? "text-warn-soft" : undefined}>
            DLQ:{mqDlqDepth}
          </span>
        </div>
      )}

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

      {nodeDef.kind === "raft_node" && (
        <div className="rf-infra-node-repl mono">
          <span>vote:{raftVotedFor ?? "-"}</span>
          <span>
            C:{raftCommitIndex}/A:{raftLastApplied}/L:{raftLogLen}
          </span>
        </div>
      )}

      {hasAnyResiliencePill && (
        <div className="rf-infra-node-pills mono">
          {nodeDef.kind === "raft_node" && consensusDetail && (
            <span
              className={
                raftRole === "LEADER"
                  ? "badge badge-running badge-pill-sm"
                  : raftRole === "CANDIDATE"
                    ? "badge badge-warn badge-pill-sm"
                    : "badge badge-pill-sm"
              }
            >
              Links:{consensusDetail.reachablePeerIds.length + 1}/{consensusDetail.clusterNodeIds.length} (Q:
              {consensusDetail.quorumSize})
            </span>
          )}
          {raftHalted && <span className="badge badge-error badge-pill-sm">HALTED</span>}
          {breakerState !== null && (
            <span
              className={
                breakerState === "OPEN"
                  ? "badge badge-error badge-pill-sm"
                  : breakerState === "HALF_OPEN"
                    ? "badge badge-warn badge-pill-sm"
                    : "badge badge-pill-sm"
              }
            >
              CB:{breakerState === "HALF_OPEN" ? "HALF" : breakerState}
            </span>
          )}
          {rateLimiterRejected !== null && rateLimiterRejected > 0 && (
            <span className="badge badge-warn badge-pill-sm">RL:-{rateLimiterRejected}</span>
          )}
          {hasClockSkew && clockOffsetMs !== null && (
            <span className="badge badge-warn badge-pill-sm">
              SKEW:{clockOffsetMs > 0 ? `+${String(Math.round(clockOffsetMs))}` : String(Math.round(clockOffsetMs))}ms
            </span>
          )}
          {hasDiskFailure && (
            <span className="badge badge-error badge-pill-sm">
              DISK:{diskFailureMode === "FAIL_ALL_IO" ? "FAIL_ALL" : "FAIL_WR"}
            </span>
          )}
          {diskSlowActive && <span className="badge badge-warn badge-pill-sm">DISK:SLOW</span>}
          {mqBackpressure && <span className="badge badge-warn badge-pill-sm">BACKPRESSURE</span>}
        </div>
      )}

      <div className="util-track" aria-hidden="true">
        <div className={fillClass} style={{ width: `${String(Math.round(utilizationRatio * 100))}%` }} />
      </div>
      <Handle type="source" position={Position.Right} />
    </div>
  );
});
