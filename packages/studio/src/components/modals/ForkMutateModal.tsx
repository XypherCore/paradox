import { useEffect, useMemo, useRef, useState } from "react";
import type { BranchMutation } from "@paradox/branching";
import type { FaultDirection } from "@paradox/faults";
import {
  MAX_CLOCK_DRIFT_PPM,
  MAX_CLOCK_OFFSET_MS,
  MIN_CLOCK_DRIFT_PPM,
  MIN_CLOCK_OFFSET_MS,
  RESILIENCE_LIMIT_CEILINGS,
  type CircuitBreakerConfig,
  type DiskIoScope,
  type IdempotencyCacheConfig,
  type RetryPolicyConfig,
  type TokenBucketConfig
} from "@paradox/resilience";
import { selectEffectiveExperiment, studioStore, useStudioStore } from "../../state/studio-store.js";
import { createDefaultLink, createDefaultNode, formatSimTimeMs } from "../../state/topology-templates.js";
import type { CheckpointSummary } from "../../types/worker-protocol.js";
import {
  CircuitBreakerEditor,
  IdempotencyEditor,
  RetryPolicyEditor,
  TokenBucketEditor
} from "../inspector/ResilienceConfigEditors.js";
import {
  createDefaultCircuitBreaker,
  createDefaultIdempotencyCache,
  createDefaultRetryPolicy,
  createDefaultTokenBucket
} from "../inspector/resilience-defaults.js";

type MutationComposerCategory =
  | "node_capacity"
  | "node_processing"
  | "workload"
  | "link_params"
  | "lb_targets"
  | "replication_policy"
  | "read_consistency"
  | "retry_policy"
  | "circuit_breaker"
  | "rate_limiter"
  | "queue_config"
  | "idempotency_policy"
  | "consensus_config"
  | "future_fault_add"
  | "future_fault_remove"
  | "topology_add_remove";

type FutureFaultComposerType =
  | "LINK_LATENCY_SPIKE"
  | "LINK_DISCONNECT"
  | "NODE_CRASH"
  | "CLOCK_SKEW"
  | "DISK_SLOW_IO"
  | "DISK_FAILURE";

type QueueOverflowPolicy = "REJECT_NEW" | "DROP_OLDEST" | "DEAD_LETTER_NEW";

export function ForkMutateModal() {
  const forkModalCheckpointId = useStudioStore((s) => s.forkModalCheckpointId);
  const checkpoints = useStudioStore((s) => s.checkpoints);
  const closeForkModal = useStudioStore((s) => s.closeForkModal);
  const dialogRef = useRef<HTMLDialogElement>(null);

  const ckpt = useMemo(
    () => checkpoints.find((c) => c.checkpointId === forkModalCheckpointId) ?? null,
    [checkpoints, forkModalCheckpointId]
  );

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    dialog.setAttribute("closedby", "any");

    if (forkModalCheckpointId !== null && !dialog.open) {
      dialog.showModal();
    } else if (forkModalCheckpointId === null && dialog.open) {
      dialog.close();
    }
  }, [forkModalCheckpointId]);

  const handleClose = () => {
    if (dialogRef.current) dialogRef.current.returnValue = "";
    closeForkModal();
  };

  return (
    <dialog
      ref={dialogRef}
      className="paradox-dialog fork-dialog"
      aria-labelledby="fork-modal-title"
      onClose={handleClose}
    >
      {ckpt && <ForkMutateDialogForm key={ckpt.checkpointId} ckpt={ckpt} onClose={handleClose} />}
    </dialog>
  );
}

function ForkMutateDialogForm({
  ckpt,
  onClose
}: {
  readonly ckpt: CheckpointSummary;
  readonly onClose: () => void;
}) {
  const effectiveExperiment = useStudioStore(selectEffectiveExperiment);
  const workerBusy = useStudioStore((s) => s.workerBusy);
  const workerError = useStudioStore((s) => s.workerError);
  const forkAndMutateBranch = useStudioStore((s) => s.forkAndMutateBranch);

  const capacityNodes = effectiveExperiment.nodes.filter(
    (n) => n.kind === "app_server" || n.kind === "database"
  );
  const clientNodes = effectiveExperiment.nodes.filter((n) => n.kind === "client");
  const lbNodes = effectiveExperiment.nodes.filter((n) => n.kind === "load_balancer");
  const primaryNodes = effectiveExperiment.nodes.filter((n) => n.kind === "replicated_primary");
  const consistencyTargetNodes = effectiveExperiment.nodes.filter(
    (n) => n.kind === "replicated_replica" || n.kind === "client" || n.kind === "app_server"
  );
  const retryBreakerNodes = effectiveExperiment.nodes.filter(
    (n) => n.kind === "client" || n.kind === "app_server"
  );
  const rateLimiterNodes = effectiveExperiment.nodes.filter(
    (n) =>
      n.kind === "app_server" ||
      n.kind === "database" ||
      n.kind === "replicated_primary" ||
      n.kind === "message_queue"
  );
  const queueNodes = effectiveExperiment.nodes.filter((n) => n.kind === "message_queue");
  const raftNodes = effectiveExperiment.nodes.filter((n) => n.kind === "raft_node");
  const idempotencyNodes = effectiveExperiment.nodes.filter(
    (n) => n.kind === "database" || n.kind === "replicated_primary" || n.kind === "message_queue"
  );
  const clockSkewNodes = effectiveExperiment.nodes.filter(
    (n) => n.kind !== "client" && n.kind !== "load_balancer"
  );
  const storageNodes = effectiveExperiment.nodes.filter(
    (n) =>
      n.kind === "database" ||
      n.kind === "replicated_primary" ||
      n.kind === "replicated_replica" ||
      n.kind === "message_queue" ||
      n.kind === "raft_node"
  );
  const faultableNodeCandidates = effectiveExperiment.nodes.filter((n) => n.kind !== "client");

  const firstCap = capacityNodes[0];
  const firstLink = effectiveExperiment.links[0];
  const firstLb = lbNodes[0];
  const firstPrimary = primaryNodes[0];
  const firstConsistencyTarget = consistencyTargetNodes[0];
  const forkTimeMs = Math.ceil(ckpt.virtualTimeUs / 1000);
  const futureFaultCandidates = effectiveExperiment.faults.filter((f) => f.atTimeMs >= forkTimeMs);

  const [branchName, setBranchName] = useState(`branch-${String(ckpt.eventsProcessed)}`);
  const [category, setCategory] = useState<MutationComposerCategory>("node_capacity");
  const [runImmediately, setRunImmediately] = useState(true);
  const [queuedMutations, setQueuedMutations] = useState<BranchMutation[]>([]);
  const [localError, setLocalError] = useState<string | null>(null);

  const [selectedNodeId, setSelectedNodeId] = useState<string>(
    firstCap?.id ?? effectiveExperiment.nodes[0]?.id ?? ""
  );
  const [capConcurrency, setCapConcurrency] = useState<string>(
    firstCap?.kind === "app_server"
      ? String(firstCap.config.maxConcurrency)
      : firstCap?.kind === "database"
        ? String(firstCap.config.maxConnections)
        : "8"
  );
  const [capQueueDepth, setCapQueueDepth] = useState<string>(
    firstCap ? String(firstCap.config.maxQueueDepth) : "16"
  );

  const [procPrimaryMs, setProcPrimaryMs] = useState<string>(
    firstCap?.kind === "app_server"
      ? String(firstCap.config.serviceTimeMs)
      : firstCap?.kind === "database"
        ? String(firstCap.config.readLatencyMs)
        : "8"
  );
  const [procSecondaryMs, setProcSecondaryMs] = useState<string>(
    firstCap?.kind === "database" ? String(firstCap.config.writeLatencyMs) : "16"
  );

  const [workRateRps, setWorkRateRps] = useState<string>("60");
  const [workTimeoutMs, setWorkTimeoutMs] = useState<string>("400");
  const [workReadRatio, setWorkReadRatio] = useState<string>("0.8");

  const [selectedLinkId, setSelectedLinkId] = useState<string>(firstLink?.id ?? "");
  const [linkDirection, setLinkDirection] = useState<FaultDirection>("BOTH");
  const [linkLatencyMs, setLinkLatencyMs] = useState<string>(
    String(firstLink?.forward.baseLatencyMs ?? 2)
  );
  const [linkLossRate, setLinkLossRate] = useState<string>(
    String(firstLink?.forward.packetLossRate ?? 0)
  );
  const [linkConn, setLinkConn] = useState<"CONNECTED" | "DISCONNECTED">(
    firstLink?.forward.connectivity ?? "CONNECTED"
  );

  const [lbTargetNodeId, setLbTargetNodeId] = useState<string>(firstLb?.id ?? "");
  const [lbSelectedTargets, setLbSelectedTargets] = useState<string[]>(
    firstLb?.kind === "load_balancer" ? [...firstLb.config.targets] : []
  );

  const [faultTargetId, setFaultTargetId] = useState<string>(firstLink?.id ?? firstCap?.id ?? "");
  const [faultType, setFaultType] = useState<FutureFaultComposerType>("LINK_LATENCY_SPIKE");
  const [faultAtMs, setFaultAtMs] = useState<string>(String(forkTimeMs + 250));
  const [faultAddedMs, setFaultAddedMs] = useState<string>("30");
  const [faultClockOffsetMs, setFaultClockOffsetMs] = useState<string>("500");
  const [faultClockDriftPpm, setFaultClockDriftPpm] = useState<string>("0");
  const [faultDiskScope, setFaultDiskScope] = useState<DiskIoScope>("WRITES_ONLY");
  const [faultDiskMode, setFaultDiskMode] = useState<"FAIL_WRITES" | "FAIL_ALL_IO">("FAIL_WRITES");
  const [faultToRemoveId, setFaultToRemoveId] = useState<string>(futureFaultCandidates[0]?.id ?? "");

  const [retryTargetId, setRetryTargetId] = useState<string>(retryBreakerNodes[0]?.id ?? "");
  const [retryConfigDraft, setRetryConfigDraft] = useState<RetryPolicyConfig>(() => {
    const first = retryBreakerNodes[0];
    if (first?.kind === "client" && first.config.retryPolicy) return structuredClone(first.config.retryPolicy);
    if (first?.kind === "app_server" && first.config.downstreamRetryPolicy) {
      return structuredClone(first.config.downstreamRetryPolicy);
    }
    return createDefaultRetryPolicy();
  });
  const [retryAttachIdemKey, setRetryAttachIdemKey] = useState<boolean>(false);

  const [breakerTargetId, setBreakerTargetId] = useState<string>(retryBreakerNodes[0]?.id ?? "");
  const [breakerConfigDraft, setBreakerConfigDraft] = useState<CircuitBreakerConfig>(() => {
    const first = retryBreakerNodes[0];
    if (first?.kind === "client" && first.config.circuitBreaker) {
      return structuredClone(first.config.circuitBreaker);
    }
    if (first?.kind === "app_server" && first.config.downstreamCircuitBreaker) {
      return structuredClone(first.config.downstreamCircuitBreaker);
    }
    return createDefaultCircuitBreaker();
  });
  const [breakerForceReset, setBreakerForceReset] = useState<boolean>(false);

  const [rlTargetId, setRlTargetId] = useState<string>(rateLimiterNodes[0]?.id ?? "");
  const [rlConfigDraft, setRlConfigDraft] = useState<TokenBucketConfig>(() => {
    const first = rateLimiterNodes[0];
    if (
      first &&
      (first.kind === "app_server" ||
        first.kind === "database" ||
        first.kind === "replicated_primary" ||
        first.kind === "message_queue") &&
      first.config.rateLimiter
    ) {
      return structuredClone(first.config.rateLimiter);
    }
    return createDefaultTokenBucket();
  });

  const [mqTargetId, setMqTargetId] = useState<string>(queueNodes[0]?.id ?? "");
  const [mqMaxDepth, setMqMaxDepth] = useState<string>(
    queueNodes[0]?.kind === "message_queue" ? String(queueNodes[0].config.maxQueueDepth) : "128"
  );
  const [mqMaxInFlight, setMqMaxInFlight] = useState<string>(
    queueNodes[0]?.kind === "message_queue" ? String(queueNodes[0].config.maxInFlightDeliveries) : "16"
  );
  const [mqMaxDeliveries, setMqMaxDeliveries] = useState<string>(
    queueNodes[0]?.kind === "message_queue" ? String(queueNodes[0].config.maxDeliveries) : "3"
  );
  const [mqAckTimeoutMs, setMqAckTimeoutMs] = useState<string>(
    queueNodes[0]?.kind === "message_queue" ? String(queueNodes[0].config.ackTimeoutMs) : "500"
  );
  const [mqOverflowPolicy, setMqOverflowPolicy] = useState<QueueOverflowPolicy>(
    queueNodes[0]?.kind === "message_queue" ? queueNodes[0].config.overflowPolicy : "REJECT_NEW"
  );

  const [idemTargetId, setIdemTargetId] = useState<string>(idempotencyNodes[0]?.id ?? "");
  const [idemConfigDraft, setIdemConfigDraft] = useState<IdempotencyCacheConfig>(() => {
    const first = idempotencyNodes[0];
    if (
      first &&
      (first.kind === "database" || first.kind === "replicated_primary" || first.kind === "message_queue") &&
      first.config.idempotency
    ) {
      return structuredClone(first.config.idempotency);
    }
    return createDefaultIdempotencyCache();
  });

  const firstRaft = raftNodes[0];
  const [raftMutTargetId, setRaftMutTargetId] = useState<string>(firstRaft?.id ?? "");
  const [consApplyToCluster, setConsApplyToCluster] = useState<boolean>(true);
  const [consReadConsistency, setConsReadConsistency] = useState<"READ_AS_LOG_ENTRY" | "STALE_LOCAL_READ">(
    firstRaft?.kind === "raft_node" && firstRaft.config.readConsistency === "STALE_LOCAL_READ"
      ? "STALE_LOCAL_READ"
      : "READ_AS_LOG_ENTRY"
  );
  const [consHeartbeatMs, setConsHeartbeatMs] = useState<string>(
    firstRaft?.kind === "raft_node" ? String(firstRaft.config.heartbeatIntervalMs) : "25"
  );
  const [consElectionMinMs, setConsElectionMinMs] = useState<string>(
    firstRaft?.kind === "raft_node" ? String(firstRaft.config.electionTimeoutMinMs) : "120"
  );
  const [consElectionMaxMs, setConsElectionMaxMs] = useState<string>(
    firstRaft?.kind === "raft_node" ? String(firstRaft.config.electionTimeoutMaxMs) : "220"
  );
  const [consDiskFlushMs, setConsDiskFlushMs] = useState<string>(
    firstRaft?.kind === "raft_node" ? String(firstRaft.config.diskFlushLatencyMs) : "1"
  );

  const [topoAction, setTopoAction] = useState<
    "ADD_APP_SERVER" | "ADD_REPLICA" | "ADD_MESSAGE_QUEUE" | "ADD_LINK" | "REMOVE_NODE" | "REMOVE_LINK"
  >("ADD_APP_SERVER");
  const futureFaultTargetCandidates =
    faultType === "NODE_CRASH"
      ? faultableNodeCandidates
      : faultType === "CLOCK_SKEW"
        ? clockSkewNodes
        : faultType === "DISK_SLOW_IO" || faultType === "DISK_FAILURE"
          ? storageNodes
          : effectiveExperiment.links;
  const resolvedFutureFaultTargetId = futureFaultTargetCandidates.some((c) => c.id === faultTargetId)
    ? faultTargetId
    : (futureFaultTargetCandidates[0]?.id ?? "");
  const [topoTargetId, setTopoTargetId] = useState<string>(effectiveExperiment.nodes.at(-1)?.id ?? "");
  const [newLinkSourceId, setNewLinkSourceId] = useState<string>(firstPrimary?.id ?? effectiveExperiment.nodes[0]?.id ?? "");
  const [newLinkTargetId, setNewLinkTargetId] = useState<string>(effectiveExperiment.nodes.at(-1)?.id ?? "");

  const [replTargetPrimaryId, setReplTargetPrimaryId] = useState<string>(firstPrimary?.id ?? "");
  const [replMode, setReplMode] = useState<"ASYNC" | "SEMI_SYNC" | "SYNC_ALL">(
    firstPrimary?.kind === "replicated_primary" ? firstPrimary.config.replicationMode : "ASYNC"
  );
  const [replWriteAckPolicy, setReplWriteAckPolicy] = useState<"LEADER_ONLY" | "SYNC_QUORUM" | "SYNC_ALL">(
    firstPrimary?.kind === "replicated_primary" ? firstPrimary.config.writeAckPolicy : "LEADER_ONLY"
  );
  const [replSyncQuorum, setReplSyncQuorum] = useState<string>(
    firstPrimary?.kind === "replicated_primary" && firstPrimary.config.requiredSyncReplicas !== undefined
      ? String(firstPrimary.config.requiredSyncReplicas)
      : "1"
  );
  const [replAckStage, setReplAckStage] = useState<"LOG_RECEIVED" | "APPLIED">(
    firstPrimary?.kind === "replicated_primary" ? firstPrimary.config.standbyAckStage : "APPLIED"
  );
  const [replAckTimeoutMs, setReplAckTimeoutMs] = useState<string>(
    firstPrimary?.kind === "replicated_primary" && firstPrimary.config.writeAckTimeoutMs !== undefined
      ? String(firstPrimary.config.writeAckTimeoutMs)
      : "250"
  );
  const [replDelayMs, setReplDelayMs] = useState<string>(
    firstPrimary?.kind === "replicated_primary" && firstPrimary.config.replicationDelayMs !== undefined
      ? String(firstPrimary.config.replicationDelayMs)
      : "5"
  );

  const [consTargetId, setConsTargetId] = useState<string>(firstConsistencyTarget?.id ?? "");
  const [consReadMode, setConsReadMode] = useState<
    "EVENTUAL" | "MONOTONIC_READS" | "READ_YOUR_WRITES" | "PRIMARY_LOCAL_READ"
  >(
    firstConsistencyTarget?.kind === "replicated_replica"
      ? firstConsistencyTarget.config.defaultReadConsistency
      : firstConsistencyTarget?.kind === "client" && firstConsistencyTarget.config.operationConsistency
        ? firstConsistencyTarget.config.operationConsistency
        : "READ_YOUR_WRITES"
  );
  const [consViolationBehavior, setConsViolationBehavior] = useState<
    "SERVE_ANYWAY" | "FAIL_UNMET_503" | "WAIT_FOR_LSN" | "FORWARD_TO_PRIMARY"
  >(
    firstConsistencyTarget?.kind === "replicated_replica"
      ? firstConsistencyTarget.config.consistencyViolationBehavior
      : "WAIT_FOR_LSN"
  );
  const [consRoutingPolicy, setConsRoutingPolicy] = useState<
    "PRIMARY_ONLY" | "REPLICAS_ROUND_ROBIN" | "PRIMARY_AND_REPLICAS_RR" | "SESSION_STICKY_REPLICA"
  >(
    firstConsistencyTarget?.kind === "app_server" && firstConsistencyTarget.config.readRoutingPolicy
      ? firstConsistencyTarget.config.readRoutingPolicy
      : "REPLICAS_ROUND_ROBIN"
  );

  const handleSelectCapacityNode = (nodeId: string) => {
    setSelectedNodeId(nodeId);
    const node = capacityNodes.find((n) => n.id === nodeId);
    if (!node) return;
    setCapQueueDepth(String(node.config.maxQueueDepth));
    if (node.kind === "app_server") {
      setCapConcurrency(String(node.config.maxConcurrency));
      setProcPrimaryMs(String(node.config.serviceTimeMs));
    } else if (node.kind === "database") {
      setCapConcurrency(String(node.config.maxConnections));
      setProcPrimaryMs(String(node.config.readLatencyMs));
      setProcSecondaryMs(String(node.config.writeLatencyMs));
    }
  };

  const handleSelectLink = (linkId: string) => {
    setSelectedLinkId(linkId);
    const link = effectiveExperiment.links.find((l) => l.id === linkId);
    if (!link) return;
    setLinkLatencyMs(String(link.forward.baseLatencyMs));
    setLinkLossRate(String(link.forward.packetLossRate));
    setLinkConn(link.forward.connectivity);
  };

  const handleSelectPrimaryTarget = (primaryId: string) => {
    setReplTargetPrimaryId(primaryId);
    const p = primaryNodes.find((n) => n.id === primaryId);
    if (!p || p.kind !== "replicated_primary") return;
    setReplMode(p.config.replicationMode);
    setReplWriteAckPolicy(p.config.writeAckPolicy);
    setReplSyncQuorum(
      p.config.requiredSyncReplicas !== undefined ? String(p.config.requiredSyncReplicas) : "1"
    );
    setReplAckStage(p.config.standbyAckStage);
    setReplAckTimeoutMs(
      p.config.writeAckTimeoutMs !== undefined ? String(p.config.writeAckTimeoutMs) : "250"
    );
    setReplDelayMs(
      p.config.replicationDelayMs !== undefined ? String(p.config.replicationDelayMs) : "5"
    );
  };

  const handleSelectRetryTarget = (nodeId: string) => {
    setRetryTargetId(nodeId);
    const n = retryBreakerNodes.find((c) => c.id === nodeId);
    if (!n) return;
    setRetryAttachIdemKey(
      (n.kind === "client" || n.kind === "app_server") && Boolean(n.config.attachIdempotencyKey)
    );
    if (n.kind === "client" && n.config.retryPolicy) {
      setRetryConfigDraft(structuredClone(n.config.retryPolicy));
    } else if (n.kind === "app_server" && n.config.downstreamRetryPolicy) {
      setRetryConfigDraft(structuredClone(n.config.downstreamRetryPolicy));
    } else {
      setRetryConfigDraft(createDefaultRetryPolicy());
    }
  };

  const handleSelectBreakerTarget = (nodeId: string) => {
    setBreakerTargetId(nodeId);
    const n = retryBreakerNodes.find((c) => c.id === nodeId);
    if (!n) return;
    if (n.kind === "client" && n.config.circuitBreaker) {
      setBreakerConfigDraft(structuredClone(n.config.circuitBreaker));
    } else if (n.kind === "app_server" && n.config.downstreamCircuitBreaker) {
      setBreakerConfigDraft(structuredClone(n.config.downstreamCircuitBreaker));
    } else {
      setBreakerConfigDraft(createDefaultCircuitBreaker());
    }
  };

  const handleSelectRateLimiterTarget = (nodeId: string) => {
    setRlTargetId(nodeId);
    const n = rateLimiterNodes.find((c) => c.id === nodeId);
    if (
      n &&
      (n.kind === "app_server" ||
        n.kind === "database" ||
        n.kind === "replicated_primary" ||
        n.kind === "message_queue") &&
      n.config.rateLimiter
    ) {
      setRlConfigDraft(structuredClone(n.config.rateLimiter));
    } else {
      setRlConfigDraft(createDefaultTokenBucket());
    }
  };

  const handleSelectQueueTarget = (nodeId: string) => {
    setMqTargetId(nodeId);
    const n = queueNodes.find((c) => c.id === nodeId);
    if (!n || n.kind !== "message_queue") return;
    setMqMaxDepth(String(n.config.maxQueueDepth));
    setMqMaxInFlight(String(n.config.maxInFlightDeliveries));
    setMqMaxDeliveries(String(n.config.maxDeliveries));
    setMqAckTimeoutMs(String(n.config.ackTimeoutMs));
    setMqOverflowPolicy(n.config.overflowPolicy);
  };

  const handleSelectIdemTarget = (nodeId: string) => {
    setIdemTargetId(nodeId);
    const n = idempotencyNodes.find((c) => c.id === nodeId);
    if (
      n &&
      (n.kind === "database" || n.kind === "replicated_primary" || n.kind === "message_queue") &&
      n.config.idempotency
    ) {
      setIdemConfigDraft(structuredClone(n.config.idempotency));
    } else {
      setIdemConfigDraft(createDefaultIdempotencyCache());
    }
  };

  const handleSelectConsensusTarget = (nodeId: string) => {
    setRaftMutTargetId(nodeId);
    const n = raftNodes.find((c) => c.id === nodeId);
    if (!n || n.kind !== "raft_node") return;
    setConsReadConsistency(
      n.config.readConsistency === "STALE_LOCAL_READ" ? "STALE_LOCAL_READ" : "READ_AS_LOG_ENTRY"
    );
    setConsHeartbeatMs(String(n.config.heartbeatIntervalMs));
    setConsElectionMinMs(String(n.config.electionTimeoutMinMs));
    setConsElectionMaxMs(String(n.config.electionTimeoutMaxMs));
    setConsDiskFlushMs(String(n.config.diskFlushLatencyMs));
  };

  const handleClose = onClose;

  const handleAddMutationToBatch = () => {
    setLocalError(null);
    let mut: BranchMutation | null = null;

    switch (category) {
      case "node_capacity": {
        const target = effectiveExperiment.nodes.find((n) => n.id === selectedNodeId);
        if (
          !target ||
          (target.kind !== "app_server" &&
            target.kind !== "database" &&
            target.kind !== "replicated_primary" &&
            target.kind !== "replicated_replica")
        ) {
          setLocalError("Select an App Server, Database, Primary DB, or Read Replica node.");
          return;
        }
        const capNum = Math.trunc(Number(capConcurrency));
        const qNum = Math.trunc(Number(capQueueDepth));
        if (!Number.isFinite(capNum) || capNum < 1 || !Number.isFinite(qNum) || qNum < 0) {
          setLocalError("Capacity must be >= 1 and queue depth >= 0.");
          return;
        }
        mut =
          target.kind === "app_server"
            ? { kind: "UPDATE_NODE_CAPACITY", targetId: target.id, maxConcurrency: capNum, maxQueueDepth: qNum }
            : { kind: "UPDATE_NODE_CAPACITY", targetId: target.id, maxConnections: capNum, maxQueueDepth: qNum };
        break;
      }

      case "node_processing": {
        const target = effectiveExperiment.nodes.find((n) => n.id === selectedNodeId);
        if (
          !target ||
          (target.kind !== "app_server" &&
            target.kind !== "database" &&
            target.kind !== "replicated_primary" &&
            target.kind !== "replicated_replica")
        ) {
          setLocalError("Select an App Server, Database, Primary DB, or Read Replica node.");
          return;
        }
        const p1 = Number(procPrimaryMs);
        const p2 = Number(procSecondaryMs);
        if (!Number.isFinite(p1) || p1 < 0 || !Number.isFinite(p2) || p2 < 0) {
          setLocalError("Latency values must be finite non-negative numbers.");
          return;
        }
        mut =
          target.kind === "app_server"
            ? { kind: "UPDATE_NODE_PROCESSING", targetId: target.id, serviceTimeMs: p1 }
            : target.kind === "replicated_replica"
              ? { kind: "UPDATE_NODE_PROCESSING", targetId: target.id, readLatencyMs: p1 }
              : { kind: "UPDATE_NODE_PROCESSING", targetId: target.id, readLatencyMs: p1, writeLatencyMs: p2 };
        break;
      }

      case "workload": {
        const target = clientNodes.find((n) => n.id === selectedNodeId) ?? clientNodes[0];
        if (!target) {
          setLocalError("No client node found in topology.");
          return;
        }
        const rate = Number(workRateRps);
        const tmo = Number(workTimeoutMs);
        const ratio = Number(workReadRatio);
        if (!(rate > 0) || !(tmo > 0) || ratio < 0 || ratio > 1) {
          setLocalError("Enter valid rateRps > 0, timeoutMs > 0, and readRatio in [0, 1].");
          return;
        }
        mut = {
          kind: "UPDATE_WORKLOAD_CONFIG",
          targetId: target.id,
          rateRps: rate,
          requestTimeoutMs: tmo,
          readRatio: ratio
        };
        break;
      }

      case "link_params": {
        if (!selectedLinkId) {
          setLocalError("Select a network link.");
          return;
        }
        const lat = Number(linkLatencyMs);
        const loss = Number(linkLossRate);
        if (lat < 0 || loss < 0 || loss > 1) {
          setLocalError("Base latency must be >= 0 and loss rate in [0, 1].");
          return;
        }
        mut = {
          kind: "UPDATE_LINK_PARAMS",
          targetId: selectedLinkId,
          direction: linkDirection,
          baseLatencyMs: lat,
          packetLossRate: loss,
          connectivity: linkConn
        };
        break;
      }

      case "lb_targets": {
        if (!lbTargetNodeId || lbSelectedTargets.length === 0) {
          setLocalError("Select a load balancer and at least one backend target.");
          return;
        }
        mut = {
          kind: "UPDATE_LB_CONFIG",
          targetId: lbTargetNodeId,
          targets: lbSelectedTargets
        };
        break;
      }

      case "replication_policy": {
        const target = primaryNodes.find((n) => n.id === replTargetPrimaryId) ?? primaryNodes[0];
        if (!target) {
          setLocalError("No Replicated Primary DB found in experiment.");
          return;
        }
        const quorum = Math.trunc(Number(replSyncQuorum));
        const ackTimeout = Number(replAckTimeoutMs);
        const delayMs = Number(replDelayMs);
        if (!Number.isFinite(delayMs) || delayMs < 0) {
          setLocalError("Replication delay must be finite and >= 0 ms.");
          return;
        }
        if (replAckTimeoutMs.trim() !== "" && (!Number.isFinite(ackTimeout) || ackTimeout <= 0)) {
          setLocalError("Write ack timeout must be > 0 ms.");
          return;
        }
        mut = {
          kind: "UPDATE_REPLICATION_POLICY",
          targetId: target.id,
          replicationMode: replMode,
          writeAckPolicy: replWriteAckPolicy,
          ...(replMode !== "ASYNC" && Number.isFinite(quorum) ? { requiredSyncReplicas: quorum } : {}),
          standbyAckStage: replAckStage,
          ...(replAckTimeoutMs.trim() !== "" ? { writeAckTimeoutMs: ackTimeout } : {}),
          replicationDelayMs: delayMs
        };
        break;
      }

      case "read_consistency": {
        const target =
          consistencyTargetNodes.find((n) => n.id === consTargetId) ?? consistencyTargetNodes[0];
        if (!target) {
          setLocalError("No replica, client, or app_server consistency target found.");
          return;
        }
        if (target.kind === "replicated_replica") {
          mut = {
            kind: "UPDATE_READ_CONSISTENCY",
            targetId: target.id,
            defaultReadConsistency: consReadMode,
            consistencyViolationBehavior: consViolationBehavior
          };
        } else if (target.kind === "client") {
          mut = {
            kind: "UPDATE_READ_CONSISTENCY",
            targetId: target.id,
            operationConsistency: consReadMode
          };
        } else {
          mut = {
            kind: "UPDATE_READ_CONSISTENCY",
            targetId: target.id,
            readRoutingPolicy: consRoutingPolicy
          };
        }
        break;
      }

      case "retry_policy": {
        const target = retryBreakerNodes.find((n) => n.id === retryTargetId) ?? retryBreakerNodes[0];
        if (!target) {
          setLocalError("No Client or App Server target found for retry mutation.");
          return;
        }
        mut =
          target.kind === "client"
            ? {
                kind: "UPDATE_RETRY_POLICY",
                targetId: target.id,
                retryPolicy: structuredClone(retryConfigDraft),
                attachIdempotencyKey: retryAttachIdemKey
              }
            : {
                kind: "UPDATE_RETRY_POLICY",
                targetId: target.id,
                downstreamRetryPolicy: structuredClone(retryConfigDraft),
                attachIdempotencyKey: retryAttachIdemKey
              };
        break;
      }

      case "circuit_breaker": {
        const target = retryBreakerNodes.find((n) => n.id === breakerTargetId) ?? retryBreakerNodes[0];
        if (!target) {
          setLocalError("No Client or App Server target found for circuit breaker mutation.");
          return;
        }
        mut =
          target.kind === "client"
            ? {
                kind: "UPDATE_CIRCUIT_BREAKER",
                targetId: target.id,
                circuitBreaker: structuredClone(breakerConfigDraft),
                ...(breakerForceReset ? { forceResetCircuitBreaker: true } : {})
              }
            : {
                kind: "UPDATE_CIRCUIT_BREAKER",
                targetId: target.id,
                downstreamCircuitBreaker: structuredClone(breakerConfigDraft),
                ...(breakerForceReset ? { forceResetCircuitBreaker: true } : {})
              };
        break;
      }

      case "rate_limiter": {
        const target = rateLimiterNodes.find((n) => n.id === rlTargetId) ?? rateLimiterNodes[0];
        if (!target) {
          setLocalError("No rate-limiter-compatible node found.");
          return;
        }
        mut = {
          kind: "UPDATE_RATE_LIMITER",
          targetId: target.id,
          rateLimiter: structuredClone(rlConfigDraft)
        };
        break;
      }

      case "queue_config": {
        const target = queueNodes.find((n) => n.id === mqTargetId) ?? queueNodes[0];
        if (!target) {
          setLocalError("No Message Queue node found in experiment.");
          return;
        }
        const maxQueueDepth = Math.trunc(Number(mqMaxDepth));
        const maxInFlightDeliveries = Math.trunc(Number(mqMaxInFlight));
        const maxDeliveries = Math.trunc(Number(mqMaxDeliveries));
        const ackTimeoutMs = Number(mqAckTimeoutMs);
        if (
          !(maxQueueDepth >= 1 && maxQueueDepth <= RESILIENCE_LIMIT_CEILINGS.maxQueueDepthPerNode) ||
          !(maxInFlightDeliveries >= 1 && maxInFlightDeliveries <= RESILIENCE_LIMIT_CEILINGS.maxInFlightDeliveriesPerQueue) ||
          !(maxDeliveries >= 1 && maxDeliveries <= 32) ||
          !(ackTimeoutMs > 0)
        ) {
          setLocalError("Enter valid queue depth, in-flight limit, max deliveries, and ack timeout.");
          return;
        }
        mut = {
          kind: "UPDATE_QUEUE_CONFIG",
          targetId: target.id,
          maxQueueDepth,
          maxInFlightDeliveries,
          maxDeliveries,
          ackTimeoutMs,
          overflowPolicy: mqOverflowPolicy
        };
        break;
      }

      case "idempotency_policy": {
        const target = idempotencyNodes.find((n) => n.id === idemTargetId) ?? idempotencyNodes[0];
        if (!target) {
          setLocalError("No Database, Primary DB, or Message Queue node found for idempotency.");
          return;
        }
        mut = {
          kind: "UPDATE_IDEMPOTENCY_POLICY",
          targetId: target.id,
          idempotency: structuredClone(idemConfigDraft)
        };
        break;
      }

      case "consensus_config": {
        const target = raftNodes.find((n) => n.id === raftMutTargetId) ?? raftNodes[0];
        if (!target) {
          setLocalError("No Raft consensus node found in experiment.");
          return;
        }
        const hb = Number(consHeartbeatMs);
        const eMin = Number(consElectionMinMs);
        const eMax = Number(consElectionMaxMs);
        const disk = Number(consDiskFlushMs);
        if (
          !Number.isFinite(hb) ||
          hb <= 0 ||
          !Number.isFinite(eMin) ||
          eMin <= hb ||
          !Number.isFinite(eMax) ||
          eMax <= eMin ||
          !Number.isFinite(disk) ||
          disk < 0
        ) {
          setLocalError(
            "Consensus timings must satisfy 0 < heartbeat < electionMin < electionMax and diskFlush >= 0."
          );
          return;
        }
        mut = {
          kind: "UPDATE_CONSENSUS_CONFIG",
          targetId: target.id,
          applyToCluster: consApplyToCluster,
          readConsistency: consReadConsistency,
          heartbeatIntervalMs: hb,
          electionTimeoutMinMs: eMin,
          electionTimeoutMaxMs: eMax,
          diskFlushLatencyMs: disk
        };
        break;
      }

      case "future_fault_add": {
        const atMs = Number(faultAtMs);
        const resolvedTargetId = resolvedFutureFaultTargetId;

        if (!resolvedTargetId || !Number.isFinite(atMs) || atMs < forkTimeMs) {
          setLocalError(
            `Choose a valid target and future fault time (${String(atMs)}ms) >= fork time (${String(forkTimeMs)}ms).`
          );
          return;
        }
        const newId = `branch-fault-${String(queuedMutations.length + 1)}-${String(Math.round(atMs))}`;
        switch (faultType) {
          case "NODE_CRASH":
            mut = {
              kind: "ADD_FUTURE_FAULT",
              fault: { id: newId, atTimeMs: atMs, type: "NODE_CRASH", targetId: resolvedTargetId }
            };
            break;
          case "LINK_DISCONNECT":
            mut = {
              kind: "ADD_FUTURE_FAULT",
              fault: {
                id: newId,
                atTimeMs: atMs,
                type: "LINK_DISCONNECT",
                targetId: resolvedTargetId,
                direction: "BOTH"
              }
            };
            break;
          case "LINK_LATENCY_SPIKE":
            mut = {
              kind: "ADD_FUTURE_FAULT",
              fault: {
                id: newId,
                atTimeMs: atMs,
                type: "LINK_LATENCY_SPIKE",
                targetId: resolvedTargetId,
                direction: "BOTH",
                addedLatencyMs: Math.max(1, Number(faultAddedMs) || 25),
                durationMs: 1000
              }
            };
            break;
          case "CLOCK_SKEW": {
            const offsetMs = Number(faultClockOffsetMs);
            const driftPpm = Math.trunc(Number(faultClockDriftPpm) || 0);
            if (
              !Number.isFinite(offsetMs) ||
              offsetMs < MIN_CLOCK_OFFSET_MS ||
              offsetMs > MAX_CLOCK_OFFSET_MS ||
              driftPpm < MIN_CLOCK_DRIFT_PPM ||
              driftPpm > MAX_CLOCK_DRIFT_PPM
            ) {
              setLocalError("Clock offset or drift ppm exceeds allowed schema range.");
              return;
            }
            mut = {
              kind: "ADD_FUTURE_FAULT",
              fault: {
                id: newId,
                atTimeMs: atMs,
                type: "CLOCK_SKEW",
                targetId: resolvedTargetId,
                offsetMs,
                ...(driftPpm !== 0 ? { driftPpm } : {})
              }
            };
            break;
          }
          case "DISK_SLOW_IO":
            mut = {
              kind: "ADD_FUTURE_FAULT",
              fault: {
                id: newId,
                atTimeMs: atMs,
                type: "DISK_SLOW_IO",
                targetId: resolvedTargetId,
                addedLatencyMs: Math.max(0, Number(faultAddedMs) || 50),
                ioScope: faultDiskScope,
                durationMs: 1000
              }
            };
            break;
          case "DISK_FAILURE":
            mut = {
              kind: "ADD_FUTURE_FAULT",
              fault: {
                id: newId,
                atTimeMs: atMs,
                type: "DISK_FAILURE",
                targetId: resolvedTargetId,
                mode: faultDiskMode,
                durationMs: 1000
              }
            };
            break;
        }
        break;
      }

      case "future_fault_remove": {
        if (!faultToRemoveId) {
          setLocalError("No removable future scheduled fault selected.");
          return;
        }
        mut = { kind: "REMOVE_FUTURE_FAULT", faultId: faultToRemoveId };
        break;
      }

      case "topology_add_remove": {
        const queuedAddedNodes = queuedMutations
          .filter((m): m is Extract<BranchMutation, { readonly kind: "ADD_NODE" }> => m.kind === "ADD_NODE")
          .map((m) => m.node);
        const projectedNodes = [...effectiveExperiment.nodes, ...queuedAddedNodes];
        const queuedAddedLinks = queuedMutations
          .filter((m): m is Extract<BranchMutation, { readonly kind: "ADD_LINK" }> => m.kind === "ADD_LINK")
          .map((m) => m.link);
        const projectedLinks = [...effectiveExperiment.links, ...queuedAddedLinks];

        if (topoAction === "ADD_APP_SERVER") {
          const newNode = createDefaultNode("app_server", projectedNodes);
          mut = { kind: "ADD_NODE", node: newNode };
        } else if (topoAction === "ADD_REPLICA") {
          const newReplica = createDefaultNode("replicated_replica", projectedNodes);
          mut = { kind: "ADD_NODE", node: newReplica };
          setNewLinkTargetId(newReplica.id);
        } else if (topoAction === "ADD_MESSAGE_QUEUE") {
          const newQueue = createDefaultNode("message_queue", projectedNodes);
          mut = { kind: "ADD_NODE", node: newQueue };
        } else if (topoAction === "ADD_LINK") {
          const created = createDefaultLink(newLinkSourceId, newLinkTargetId, projectedLinks);
          if (!created) {
            setLocalError("Pick two distinct nodes that do not already share a link.");
            return;
          }
          mut = { kind: "ADD_LINK", link: created };
        } else if (topoAction === "REMOVE_NODE") {
          if (!topoTargetId) return;
          const targetNode = effectiveExperiment.nodes.find((n) => n.id === topoTargetId);
          if (targetNode?.kind === "raft_node") {
            setLocalError(
              "DYNAMIC_MEMBERSHIP_OUT_OF_SCOPE: Fixed-membership Raft nodes cannot be dynamically removed; use fault injection instead."
            );
            return;
          }
          mut = { kind: "REMOVE_NODE", targetId: topoTargetId };
        } else {
          if (!selectedLinkId) return;
          const targetLink = effectiveExperiment.links.find((l) => l.id === selectedLinkId);
          if (targetLink) {
            const srcNode = effectiveExperiment.nodes.find((n) => n.id === targetLink.sourceId);
            const tgtNode = effectiveExperiment.nodes.find((n) => n.id === targetLink.targetId);
            if (srcNode?.kind === "raft_node" && tgtNode?.kind === "raft_node") {
              setLocalError(
                "DYNAMIC_MEMBERSHIP_OUT_OF_SCOPE: Consensus peer links cannot be removed; use LINK_DISCONNECT faults instead."
              );
              return;
            }
          }
          mut = { kind: "REMOVE_LINK", targetId: selectedLinkId };
        }
        break;
      }
    }

    if (mut) {
      setQueuedMutations((prev) => [...prev, mut]);
    }
  };

  const handleSubmitFork = async () => {
    if (!ckpt) return;
    setLocalError(null);
    const trimmed = branchName.trim();
    if (!trimmed) {
      setLocalError("Branch name is required.");
      return;
    }
    const created = await forkAndMutateBranch({
      parentCheckpointId: ckpt.checkpointId,
      name: trimmed,
      mutations: queuedMutations,
      runImmediately
    });
    if (!created && !studioStore.getState().workerError) {
      setLocalError("Fork rejected — check validation errors above.");
    }
  };

  return (
    <>
      <div className="dialog-header">
        <h1 id="fork-modal-title" className="dialog-title">
          Fork & Mutate Experiment Branch
        </h1>
      </div>

      <div className="dialog-body">
        <div className="notice-box">
          <strong>Parent Checkpoint:</strong> <span className="mono">{ckpt.label}</span> ({ckpt.branchId} @{" "}
          <span className="mono">{formatSimTimeMs(ckpt.virtualTimeUs)}</span> · ev:{ckpt.eventsProcessed})
        </div>

        <div className="form-row">
          <label htmlFor="fork-branch-name-input" className="form-label">
            New Branch Name
          </label>
          <input
            id="fork-branch-name-input"
            type="text"
            className="input-field"
            value={branchName}
            onChange={(e) => setBranchName(e.target.value)}
          />
        </div>

        <section className="item-card">
          <h2 className="item-card-title">Compose Explicit Branch Mutation</h2>

          <div className="form-row">
            <label htmlFor="mutation-category-select" className="form-label">
              Mutation Type
            </label>
            <select
              id="mutation-category-select"
              className="select-field"
              value={category}
              onChange={(e) => setCategory(e.target.value as MutationComposerCategory)}
            >
              <option value="node_capacity">Scale Node Capacity / Queue Depth</option>
              <option value="node_processing">Modify Node Processing / DB Latency</option>
              <option value="workload">Modify Client Traffic Rate / Timeout</option>
              <option value="link_params">Modify Link Latency / Loss / Connectivity</option>
              <option value="lb_targets">Reconfigure Load Balancer Targets</option>
              {primaryNodes.length > 0 && (
                <option value="replication_policy">Update Primary Replication Policy</option>
              )}
              {primaryNodes.length > 0 && (
                <option value="read_consistency">Update Read Consistency / Routing</option>
              )}
              {retryBreakerNodes.length > 0 && (
                <option value="retry_policy">Update Retry Policy &amp; Budget</option>
              )}
              {retryBreakerNodes.length > 0 && (
                <option value="circuit_breaker">Update Circuit Breaker Policy</option>
              )}
              {rateLimiterNodes.length > 0 && (
                <option value="rate_limiter">Update Rate Limiter Bucket</option>
              )}
              {queueNodes.length > 0 && (
                <option value="queue_config">Update Message Queue Config</option>
              )}
              {idempotencyNodes.length > 0 && (
                <option value="idempotency_policy">Update Write Idempotency Cache</option>
              )}
              {raftNodes.length > 0 && (
                <option value="consensus_config">Update Raft Consensus Config</option>
              )}
              <option value="future_fault_add">Add Future Fault (t &gt;= fork)</option>
              <option value="future_fault_remove">Remove Un-fired Future Fault</option>
              <option value="topology_add_remove">Add Node / Remove Entity</option>
            </select>
          </div>

          {(category === "node_capacity" || category === "node_processing") && (
            <>
              <div className="form-row">
                <label htmlFor="mut-cap-node" className="form-label">
                  Target Node
                </label>
                <select
                  id="mut-cap-node"
                  className="select-field mono"
                  value={selectedNodeId}
                  onChange={(e) => handleSelectCapacityNode(e.target.value)}
                >
                  {capacityNodes.map((n) => (
                    <option key={n.id} value={n.id}>
                      {n.id} ({n.kind})
                    </option>
                  ))}
                </select>
              </div>
              {category === "node_capacity" ? (
                <div className="divergence-grid">
                  <div className="form-row">
                    <label htmlFor="mut-cap-concurrency" className="form-label">
                      Concurrency / Connections
                    </label>
                    <input
                      id="mut-cap-concurrency"
                      type="number"
                      min={1}
                      className="input-field mono"
                      value={capConcurrency}
                      onChange={(e) => setCapConcurrency(e.target.value)}
                    />
                  </div>
                  <div className="form-row">
                    <label htmlFor="mut-cap-queue" className="form-label">
                      Max Queue Depth
                    </label>
                    <input
                      id="mut-cap-queue"
                      type="number"
                      min={0}
                      className="input-field mono"
                      value={capQueueDepth}
                      onChange={(e) => setCapQueueDepth(e.target.value)}
                    />
                  </div>
                </div>
              ) : (
                <div className="divergence-grid">
                  <div className="form-row">
                    <label htmlFor="mut-proc-primary" className="form-label">
                      Service / Read Latency (ms)
                    </label>
                    <input
                      id="mut-proc-primary"
                      type="number"
                      min={0}
                      className="input-field mono"
                      value={procPrimaryMs}
                      onChange={(e) => setProcPrimaryMs(e.target.value)}
                    />
                  </div>
                  <div className="form-row">
                    <label htmlFor="mut-proc-secondary" className="form-label">
                      Write Latency (DB ms)
                    </label>
                    <input
                      id="mut-proc-secondary"
                      type="number"
                      min={0}
                      className="input-field mono"
                      value={procSecondaryMs}
                      onChange={(e) => setProcSecondaryMs(e.target.value)}
                    />
                  </div>
                </div>
              )}
            </>
          )}

          {category === "workload" && (
            <div className="divergence-grid">
              <div className="form-row">
                <label htmlFor="mut-work-rps" className="form-label">
                  Rate (req/s)
                </label>
                <input
                  id="mut-work-rps"
                  type="number"
                  min={1}
                  className="input-field mono"
                  value={workRateRps}
                  onChange={(e) => setWorkRateRps(e.target.value)}
                />
              </div>
              <div className="form-row">
                <label htmlFor="mut-work-timeout" className="form-label">
                  Timeout (ms)
                </label>
                <input
                  id="mut-work-timeout"
                  type="number"
                  min={1}
                  className="input-field mono"
                  value={workTimeoutMs}
                  onChange={(e) => setWorkTimeoutMs(e.target.value)}
                />
              </div>
              <div className="form-row">
                <label htmlFor="mut-work-read" className="form-label">
                  Read Ratio (0–1)
                </label>
                <input
                  id="mut-work-read"
                  type="number"
                  step={0.05}
                  min={0}
                  max={1}
                  className="input-field mono"
                  value={workReadRatio}
                  onChange={(e) => setWorkReadRatio(e.target.value)}
                />
              </div>
            </div>
          )}

          {category === "link_params" && (
            <div className="divergence-grid">
              <div className="form-row">
                <label htmlFor="mut-link-select" className="form-label">
                  Link
                </label>
                <select
                  id="mut-link-select"
                  className="select-field mono"
                  value={selectedLinkId}
                  onChange={(e) => handleSelectLink(e.target.value)}
                >
                  {effectiveExperiment.links.map((l) => (
                    <option key={l.id} value={l.id}>
                      {l.id}
                    </option>
                  ))}
                </select>
              </div>
              <div className="form-row">
                <label htmlFor="mut-link-dir" className="form-label">
                  Direction
                </label>
                <select
                  id="mut-link-dir"
                  className="select-field mono"
                  value={linkDirection}
                  onChange={(e) => setLinkDirection(e.target.value as FaultDirection)}
                >
                  <option value="BOTH">BOTH</option>
                  <option value="FORWARD">FORWARD</option>
                  <option value="REVERSE">REVERSE</option>
                </select>
              </div>
              <div className="form-row">
                <label htmlFor="mut-link-lat" className="form-label">
                  Latency (ms)
                </label>
                <input
                  id="mut-link-lat"
                  type="number"
                  min={0}
                  className="input-field mono"
                  value={linkLatencyMs}
                  onChange={(e) => setLinkLatencyMs(e.target.value)}
                />
              </div>
              <div className="form-row">
                <label htmlFor="mut-link-loss" className="form-label">
                  Loss (0–1)
                </label>
                <input
                  id="mut-link-loss"
                  type="number"
                  step={0.05}
                  min={0}
                  max={1}
                  className="input-field mono"
                  value={linkLossRate}
                  onChange={(e) => setLinkLossRate(e.target.value)}
                />
              </div>
              <div className="form-row">
                <label htmlFor="mut-link-conn" className="form-label">
                  Connectivity
                </label>
                <select
                  id="mut-link-conn"
                  className="select-field mono"
                  value={linkConn}
                  onChange={(e) => setLinkConn(e.target.value as "CONNECTED" | "DISCONNECTED")}
                >
                  <option value="CONNECTED">CONNECTED</option>
                  <option value="DISCONNECTED">DISCONNECTED</option>
                </select>
              </div>
            </div>
          )}

          {category === "lb_targets" && (
            <div className="form-row">
              {lbNodes.length > 1 && (
                <select
                  aria-label="Load Balancer"
                  className="select-field mono mb-6"
                  value={lbTargetNodeId}
                  onChange={(e) => {
                    const nextId = e.target.value;
                    setLbTargetNodeId(nextId);
                    const nextLb = lbNodes.find((n) => n.id === nextId);
                    if (nextLb?.kind === "load_balancer") {
                      setLbSelectedTargets([...nextLb.config.targets]);
                    }
                  }}
                >
                  {lbNodes.map((lb) => (
                    <option key={lb.id} value={lb.id}>
                      {lb.id}
                    </option>
                  ))}
                </select>
              )}
              <span className="form-label">Backends routed by {lbTargetNodeId || "LB"}</span>
              <div className="topbar-group">
                {effectiveExperiment.nodes
                  .filter((n) => n.kind === "app_server")
                  .map((app) => {
                    const checked = lbSelectedTargets.includes(app.id);
                    return (
                      <label key={app.id} className="checkbox-row">
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={(e) => {
                            setLbSelectedTargets((prev) =>
                              e.target.checked ? [...prev, app.id] : prev.filter((id) => id !== app.id)
                            );
                          }}
                        />
                        {app.id}
                      </label>
                    );
                  })}
              </div>
            </div>
          )}

          {category === "replication_policy" && (
            <div className="divergence-grid">
              <div className="form-row">
                <label htmlFor="mut-repl-primary" className="form-label">
                  Primary Node
                </label>
                <select
                  id="mut-repl-primary"
                  className="select-field mono"
                  value={replTargetPrimaryId}
                  onChange={(e) => handleSelectPrimaryTarget(e.target.value)}
                >
                  {primaryNodes.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.id}
                    </option>
                  ))}
                </select>
              </div>
              <div className="form-row">
                <label htmlFor="mut-repl-mode" className="form-label">
                  Replication Mode
                </label>
                <select
                  id="mut-repl-mode"
                  className="select-field mono"
                  value={replMode}
                  onChange={(e) => setReplMode(e.target.value as typeof replMode)}
                >
                  <option value="ASYNC">ASYNC</option>
                  <option value="SEMI_SYNC">SEMI_SYNC</option>
                  <option value="SYNC_ALL">SYNC_ALL</option>
                </select>
              </div>
              <div className="form-row">
                <label htmlFor="mut-repl-ack-policy" className="form-label">
                  Write Ack Policy
                </label>
                <select
                  id="mut-repl-ack-policy"
                  className="select-field mono"
                  value={replWriteAckPolicy}
                  onChange={(e) => setReplWriteAckPolicy(e.target.value as typeof replWriteAckPolicy)}
                >
                  <option value="LEADER_ONLY">LEADER_ONLY</option>
                  <option value="SYNC_QUORUM">SYNC_QUORUM</option>
                  <option value="SYNC_ALL">SYNC_ALL</option>
                </select>
              </div>
              <div className="form-row">
                <label htmlFor="mut-repl-quorum" className="form-label">
                  Required Sync Replicas
                </label>
                <input
                  id="mut-repl-quorum"
                  type="number"
                  min={0}
                  disabled={replMode === "ASYNC"}
                  className="input-field mono"
                  value={replSyncQuorum}
                  onChange={(e) => setReplSyncQuorum(e.target.value)}
                />
              </div>
              <div className="form-row">
                <label htmlFor="mut-repl-stage" className="form-label">
                  Standby Ack Stage
                </label>
                <select
                  id="mut-repl-stage"
                  className="select-field mono"
                  value={replAckStage}
                  onChange={(e) => setReplAckStage(e.target.value as typeof replAckStage)}
                >
                  <option value="APPLIED">APPLIED</option>
                  <option value="LOG_RECEIVED">LOG_RECEIVED</option>
                </select>
              </div>
              <div className="form-row">
                <label htmlFor="mut-repl-timeout" className="form-label">
                  Ack Timeout (ms)
                </label>
                <input
                  id="mut-repl-timeout"
                  type="number"
                  min={1}
                  className="input-field mono"
                  value={replAckTimeoutMs}
                  onChange={(e) => setReplAckTimeoutMs(e.target.value)}
                />
              </div>
              <div className="form-row">
                <label htmlFor="mut-repl-delay" className="form-label">
                  Replication Delay (ms)
                </label>
                <input
                  id="mut-repl-delay"
                  type="number"
                  min={0}
                  className="input-field mono"
                  value={replDelayMs}
                  onChange={(e) => setReplDelayMs(e.target.value)}
                />
              </div>
            </div>
          )}

          {category === "read_consistency" && (
            <div className="divergence-grid">
              <div className="form-row">
                <label htmlFor="mut-cons-target" className="form-label">
                  Target Node
                </label>
                <select
                  id="mut-cons-target"
                  className="select-field mono"
                  value={consTargetId}
                  onChange={(e) => setConsTargetId(e.target.value)}
                >
                  {consistencyTargetNodes.map((n) => (
                    <option key={n.id} value={n.id}>
                      {n.id} ({n.kind})
                    </option>
                  ))}
                </select>
              </div>

              {(consistencyTargetNodes.find((n) => n.id === consTargetId)?.kind ?? firstConsistencyTarget?.kind) ===
              "app_server" ? (
                <div className="form-row">
                  <label htmlFor="mut-cons-routing" className="form-label">
                    App Read Routing Policy
                  </label>
                  <select
                    id="mut-cons-routing"
                    className="select-field mono"
                    value={consRoutingPolicy}
                    onChange={(e) => setConsRoutingPolicy(e.target.value as typeof consRoutingPolicy)}
                  >
                    <option value="PRIMARY_ONLY">PRIMARY_ONLY</option>
                    <option value="REPLICAS_ROUND_ROBIN">REPLICAS_ROUND_ROBIN</option>
                    <option value="PRIMARY_AND_REPLICAS_RR">PRIMARY_AND_REPLICAS_RR</option>
                    <option value="SESSION_STICKY_REPLICA">SESSION_STICKY_REPLICA</option>
                  </select>
                </div>
              ) : (
                <>
                  <div className="form-row">
                    <label htmlFor="mut-cons-mode" className="form-label">
                      Read Consistency
                    </label>
                    <select
                      id="mut-cons-mode"
                      className="select-field mono"
                      value={consReadMode}
                      onChange={(e) => setConsReadMode(e.target.value as typeof consReadMode)}
                    >
                      <option value="EVENTUAL">EVENTUAL</option>
                      <option value="MONOTONIC_READS">MONOTONIC_READS</option>
                      <option value="READ_YOUR_WRITES">READ_YOUR_WRITES</option>
                      <option value="PRIMARY_LOCAL_READ">PRIMARY_LOCAL_READ</option>
                    </select>
                  </div>
                  {(consistencyTargetNodes.find((n) => n.id === consTargetId)?.kind ??
                    firstConsistencyTarget?.kind) === "replicated_replica" && (
                    <div className="form-row">
                      <label htmlFor="mut-cons-behavior" className="form-label">
                        Violation Behavior
                      </label>
                      <select
                        id="mut-cons-behavior"
                        className="select-field mono"
                        value={consViolationBehavior}
                        onChange={(e) => setConsViolationBehavior(e.target.value as typeof consViolationBehavior)}
                      >
                        <option value="SERVE_ANYWAY">SERVE_ANYWAY</option>
                        <option value="FAIL_UNMET_503">FAIL_UNMET_503</option>
                        <option value="WAIT_FOR_LSN">WAIT_FOR_LSN</option>
                        <option value="FORWARD_TO_PRIMARY">FORWARD_TO_PRIMARY</option>
                      </select>
                    </div>
                  )}
                </>
              )}
            </div>
          )}

          {category === "retry_policy" && (
            <div className="form-grid">
              <div className="form-row">
                <label htmlFor="mut-retry-target" className="form-label">
                  Target Node
                </label>
                <select
                  id="mut-retry-target"
                  className="select-field mono"
                  value={retryTargetId}
                  onChange={(e) => handleSelectRetryTarget(e.target.value)}
                >
                  {retryBreakerNodes.map((n) => (
                    <option key={n.id} value={n.id}>
                      {n.id} ({n.kind})
                    </option>
                  ))}
                </select>
              </div>
              <RetryPolicyEditor
                idPrefix="fork-retry"
                legend="Branch Retry Policy"
                value={retryConfigDraft}
                allowDisable={false}
                attachIdempotencyKey={retryAttachIdemKey}
                onChangeAttachIdempotencyKey={setRetryAttachIdemKey}
                disabled={workerBusy}
                onChange={(next) => {
                  if (next) setRetryConfigDraft(next);
                }}
              />
            </div>
          )}

          {category === "circuit_breaker" && (
            <div className="form-grid">
              <div className="form-row">
                <label htmlFor="mut-cb-target" className="form-label">
                  Target Node
                </label>
                <select
                  id="mut-cb-target"
                  className="select-field mono"
                  value={breakerTargetId}
                  onChange={(e) => handleSelectBreakerTarget(e.target.value)}
                >
                  {retryBreakerNodes.map((n) => (
                    <option key={n.id} value={n.id}>
                      {n.id} ({n.kind})
                    </option>
                  ))}
                </select>
              </div>
              <label className="checkbox-row">
                <input
                  type="checkbox"
                  checked={breakerForceReset}
                  onChange={(e) => setBreakerForceReset(e.target.checked)}
                />
                Force-reset breaker to CLOSED at fork boundary
              </label>
              <CircuitBreakerEditor
                idPrefix="fork-cb"
                legend="Branch Circuit Breaker"
                value={breakerConfigDraft}
                allowDisable={false}
                disabled={workerBusy}
                onChange={(next) => {
                  if (next) setBreakerConfigDraft(next);
                }}
              />
            </div>
          )}

          {category === "rate_limiter" && (
            <div className="form-grid">
              <div className="form-row">
                <label htmlFor="mut-rl-target" className="form-label">
                  Target Node
                </label>
                <select
                  id="mut-rl-target"
                  className="select-field mono"
                  value={rlTargetId}
                  onChange={(e) => handleSelectRateLimiterTarget(e.target.value)}
                >
                  {rateLimiterNodes.map((n) => (
                    <option key={n.id} value={n.id}>
                      {n.id} ({n.kind})
                    </option>
                  ))}
                </select>
              </div>
              <TokenBucketEditor
                idPrefix="fork-rl"
                legend="Branch Rate Limiter"
                value={rlConfigDraft}
                allowDisable={false}
                disabled={workerBusy}
                onChange={(next) => {
                  if (next) setRlConfigDraft(next);
                }}
              />
            </div>
          )}

          {category === "queue_config" && (
            <div className="divergence-grid">
              <div className="form-row">
                <label htmlFor="mut-mq-target" className="form-label">
                  Message Queue Node
                </label>
                <select
                  id="mut-mq-target"
                  className="select-field mono"
                  value={mqTargetId}
                  onChange={(e) => handleSelectQueueTarget(e.target.value)}
                >
                  {queueNodes.map((n) => (
                    <option key={n.id} value={n.id}>
                      {n.id}
                    </option>
                  ))}
                </select>
              </div>
              <div className="form-row">
                <label htmlFor="mut-mq-overflow" className="form-label">
                  Overflow Policy
                </label>
                <select
                  id="mut-mq-overflow"
                  className="select-field mono"
                  value={mqOverflowPolicy}
                  onChange={(e) => setMqOverflowPolicy(e.target.value as QueueOverflowPolicy)}
                >
                  <option value="REJECT_NEW">REJECT_NEW</option>
                  <option value="DROP_OLDEST">DROP_OLDEST</option>
                  <option value="DEAD_LETTER_NEW">DEAD_LETTER_NEW</option>
                </select>
              </div>
              <div className="form-row">
                <label htmlFor="mut-mq-depth" className="form-label">
                  Max Queue Depth
                </label>
                <input
                  id="mut-mq-depth"
                  type="number"
                  min={1}
                  max={RESILIENCE_LIMIT_CEILINGS.maxQueueDepthPerNode}
                  className="input-field mono"
                  value={mqMaxDepth}
                  onChange={(e) => setMqMaxDepth(e.target.value)}
                />
              </div>
              <div className="form-row">
                <label htmlFor="mut-mq-inflight" className="form-label">
                  Max In-Flight Deliveries
                </label>
                <input
                  id="mut-mq-inflight"
                  type="number"
                  min={1}
                  max={RESILIENCE_LIMIT_CEILINGS.maxInFlightDeliveriesPerQueue}
                  className="input-field mono"
                  value={mqMaxInFlight}
                  onChange={(e) => setMqMaxInFlight(e.target.value)}
                />
              </div>
              <div className="form-row">
                <label htmlFor="mut-mq-deliveries" className="form-label">
                  Max Deliveries
                </label>
                <input
                  id="mut-mq-deliveries"
                  type="number"
                  min={1}
                  max={32}
                  className="input-field mono"
                  value={mqMaxDeliveries}
                  onChange={(e) => setMqMaxDeliveries(e.target.value)}
                />
              </div>
              <div className="form-row">
                <label htmlFor="mut-mq-ack" className="form-label">
                  Ack Timeout (ms)
                </label>
                <input
                  id="mut-mq-ack"
                  type="number"
                  min={1}
                  className="input-field mono"
                  value={mqAckTimeoutMs}
                  onChange={(e) => setMqAckTimeoutMs(e.target.value)}
                />
              </div>
            </div>
          )}

          {category === "idempotency_policy" && (
            <div className="form-grid">
              <div className="form-row">
                <label htmlFor="mut-idem-target" className="form-label">
                  Target Node
                </label>
                <select
                  id="mut-idem-target"
                  className="select-field mono"
                  value={idemTargetId}
                  onChange={(e) => handleSelectIdemTarget(e.target.value)}
                >
                  {idempotencyNodes.map((n) => (
                    <option key={n.id} value={n.id}>
                      {n.id} ({n.kind})
                    </option>
                  ))}
                </select>
              </div>
              <IdempotencyEditor
                idPrefix="fork-idem"
                legend="Branch Idempotency Cache"
                value={idemConfigDraft}
                allowDisable={false}
                disabled={workerBusy}
                onChange={(next) => {
                  if (next) setIdemConfigDraft(next);
                }}
              />
            </div>
          )}

          {category === "consensus_config" && (
            <div className="divergence-grid">
              <div className="form-row">
                <label htmlFor="mut-cons-target" className="form-label">
                  Raft Node Target
                </label>
                <select
                  id="mut-cons-target"
                  className="select-field mono"
                  value={raftMutTargetId}
                  onChange={(e) => handleSelectConsensusTarget(e.target.value)}
                >
                  {raftNodes.map((n) => (
                    <option key={n.id} value={n.id}>
                      {n.id} ({n.kind === "raft_node" ? n.config.clusterId : ""})
                    </option>
                  ))}
                </select>
              </div>
              <div className="form-row">
                <label htmlFor="mut-cons-read" className="form-label">
                  Read Consistency Policy
                </label>
                <select
                  id="mut-cons-read"
                  className="select-field mono"
                  value={consReadConsistency}
                  onChange={(e) =>
                    setConsReadConsistency(e.target.value as "READ_AS_LOG_ENTRY" | "STALE_LOCAL_READ")
                  }
                >
                  <option value="READ_AS_LOG_ENTRY">READ_AS_LOG_ENTRY</option>
                  <option value="STALE_LOCAL_READ">STALE_LOCAL_READ</option>
                </select>
              </div>
              <div className="form-row">
                <label htmlFor="mut-cons-hb" className="form-label">
                  Heartbeat Interval (ms)
                </label>
                <input
                  id="mut-cons-hb"
                  type="number"
                  min={1}
                  step="any"
                  className="input-field mono"
                  value={consHeartbeatMs}
                  onChange={(e) => setConsHeartbeatMs(e.target.value)}
                />
              </div>
              <div className="form-row">
                <label htmlFor="mut-cons-emin" className="form-label">
                  Election Min (ms)
                </label>
                <input
                  id="mut-cons-emin"
                  type="number"
                  min={1}
                  step="any"
                  className="input-field mono"
                  value={consElectionMinMs}
                  onChange={(e) => setConsElectionMinMs(e.target.value)}
                />
              </div>
              <div className="form-row">
                <label htmlFor="mut-cons-emax" className="form-label">
                  Election Max (ms)
                </label>
                <input
                  id="mut-cons-emax"
                  type="number"
                  min={1}
                  step="any"
                  className="input-field mono"
                  value={consElectionMaxMs}
                  onChange={(e) => setConsElectionMaxMs(e.target.value)}
                />
              </div>
              <div className="form-row">
                <label htmlFor="mut-cons-disk" className="form-label">
                  Disk Flush Latency (ms)
                </label>
                <input
                  id="mut-cons-disk"
                  type="number"
                  min={0}
                  step="any"
                  className="input-field mono"
                  value={consDiskFlushMs}
                  onChange={(e) => setConsDiskFlushMs(e.target.value)}
                />
              </div>
              <div className="form-row">
                <label className="checkbox-row">
                  <input
                    type="checkbox"
                    checked={consApplyToCluster}
                    onChange={(e) => setConsApplyToCluster(e.target.checked)}
                  />
                  Apply to all cluster members cleanly
                </label>
              </div>
            </div>
          )}

          {category === "future_fault_add" && (
            <div className="divergence-grid">
              <div className="form-row">
                <label htmlFor="mut-fault-type" className="form-label">
                  Fault Type
                </label>
                <select
                  id="mut-fault-type"
                  className="select-field mono"
                  value={faultType}
                  onChange={(e) => setFaultType(e.target.value as FutureFaultComposerType)}
                >
                  <option value="LINK_LATENCY_SPIKE">LINK_LATENCY_SPIKE</option>
                  <option value="LINK_DISCONNECT">LINK_DISCONNECT</option>
                  <option value="NODE_CRASH">NODE_CRASH</option>
                  {clockSkewNodes.length > 0 && <option value="CLOCK_SKEW">CLOCK_SKEW</option>}
                  {storageNodes.length > 0 && <option value="DISK_SLOW_IO">DISK_SLOW_IO</option>}
                  {storageNodes.length > 0 && <option value="DISK_FAILURE">DISK_FAILURE</option>}
                </select>
              </div>
              <div className="form-row">
                <label htmlFor="mut-fault-target" className="form-label">
                  Target ID
                </label>
                <select
                  id="mut-fault-target"
                  className="select-field mono"
                  value={resolvedFutureFaultTargetId}
                  onChange={(e) => setFaultTargetId(e.target.value)}
                >
                  {futureFaultTargetCandidates.map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.id}
                    </option>
                  ))}
                </select>
              </div>
              <div className="form-row">
                <label htmlFor="mut-fault-at" className="form-label">
                  At Time (&gt;= {String(forkTimeMs)} ms)
                </label>
                <input
                  id="mut-fault-at"
                  type="number"
                  min={forkTimeMs}
                  className="input-field mono"
                  value={faultAtMs}
                  onChange={(e) => setFaultAtMs(e.target.value)}
                />
              </div>
              {(faultType === "LINK_LATENCY_SPIKE" || faultType === "DISK_SLOW_IO") && (
                <div className="form-row">
                  <label htmlFor="mut-fault-spike" className="form-label">
                    Added Latency (ms)
                  </label>
                  <input
                    id="mut-fault-spike"
                    type="number"
                    min={1}
                    className="input-field mono"
                    value={faultAddedMs}
                    onChange={(e) => setFaultAddedMs(e.target.value)}
                  />
                </div>
              )}
              {faultType === "CLOCK_SKEW" && (
                <>
                  <div className="form-row">
                    <label htmlFor="mut-clock-offset" className="form-label">
                      Clock Offset (ms)
                    </label>
                    <input
                      id="mut-clock-offset"
                      type="number"
                      min={MIN_CLOCK_OFFSET_MS}
                      max={MAX_CLOCK_OFFSET_MS}
                      className="input-field mono"
                      value={faultClockOffsetMs}
                      onChange={(e) => setFaultClockOffsetMs(e.target.value)}
                    />
                  </div>
                  <div className="form-row">
                    <label htmlFor="mut-clock-drift" className="form-label">
                      Drift (ppm)
                    </label>
                    <input
                      id="mut-clock-drift"
                      type="number"
                      min={MIN_CLOCK_DRIFT_PPM}
                      max={MAX_CLOCK_DRIFT_PPM}
                      className="input-field mono"
                      value={faultClockDriftPpm}
                      onChange={(e) => setFaultClockDriftPpm(e.target.value)}
                    />
                  </div>
                </>
              )}
              {faultType === "DISK_SLOW_IO" && (
                <div className="form-row">
                  <label htmlFor="mut-disk-scope" className="form-label">
                    Disk I/O Scope
                  </label>
                  <select
                    id="mut-disk-scope"
                    className="select-field mono"
                    value={faultDiskScope}
                    onChange={(e) => setFaultDiskScope(e.target.value as DiskIoScope)}
                  >
                    <option value="WRITES_ONLY">WRITES_ONLY</option>
                    <option value="ALL_IO">ALL_IO</option>
                  </select>
                </div>
              )}
              {faultType === "DISK_FAILURE" && (
                <div className="form-row">
                  <label htmlFor="mut-disk-mode" className="form-label">
                    Disk Failure Mode
                  </label>
                  <select
                    id="mut-disk-mode"
                    className="select-field mono"
                    value={faultDiskMode}
                    onChange={(e) => setFaultDiskMode(e.target.value as "FAIL_WRITES" | "FAIL_ALL_IO")}
                  >
                    <option value="FAIL_WRITES">FAIL_WRITES</option>
                    <option value="FAIL_ALL_IO">FAIL_ALL_IO</option>
                  </select>
                </div>
              )}
            </div>
          )}

          {category === "future_fault_remove" && (
            <div className="form-row">
              <label htmlFor="mut-fault-remove" className="form-label">
                Un-fired Future Scheduled Fault
              </label>
              <select
                id="mut-fault-remove"
                className="select-field mono"
                value={faultToRemoveId}
                onChange={(e) => setFaultToRemoveId(e.target.value)}
              >
                {futureFaultCandidates.length === 0 ? (
                  <option value="">(None remaining at/after {String(forkTimeMs)}ms)</option>
                ) : (
                  futureFaultCandidates.map((f) => (
                    <option key={f.id} value={f.id}>
                      {f.id} ({f.type} @ {f.atTimeMs}ms)
                    </option>
                  ))
                )}
              </select>
            </div>
          )}

          {category === "topology_add_remove" && (
            <div className="divergence-grid">
              <div className="form-row">
                <label htmlFor="mut-topo-action" className="form-label">
                  Structural Op
                </label>
                <select
                  id="mut-topo-action"
                  className="select-field"
                  value={topoAction}
                  onChange={(e) => setTopoAction(e.target.value as typeof topoAction)}
                >
                  <option value="ADD_APP_SERVER">Add App Server</option>
                  {primaryNodes.length > 0 && <option value="ADD_REPLICA">Add Read Replica</option>}
                  <option value="ADD_MESSAGE_QUEUE">Add Message Queue</option>
                  <option value="ADD_LINK">Add Bidirectional Link</option>
                  <option value="REMOVE_NODE">Remove Node</option>
                  <option value="REMOVE_LINK">Remove Link</option>
                </select>
              </div>
              {topoAction === "ADD_LINK" ? (
                <>
                  <div className="form-row">
                    <label htmlFor="mut-link-src" className="form-label">
                      Source Node
                    </label>
                    <select
                      id="mut-link-src"
                      className="select-field mono"
                      value={newLinkSourceId}
                      onChange={(e) => setNewLinkSourceId(e.target.value)}
                    >
                      {[
                        ...effectiveExperiment.nodes,
                        ...queuedMutations
                          .filter(
                            (m): m is Extract<BranchMutation, { readonly kind: "ADD_NODE" }> =>
                              m.kind === "ADD_NODE"
                          )
                          .map((m) => m.node)
                      ].map((n) => (
                        <option key={n.id} value={n.id}>
                          {n.id} ({n.kind})
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="form-row">
                    <label htmlFor="mut-link-tgt" className="form-label">
                      Target Node
                    </label>
                    <select
                      id="mut-link-tgt"
                      className="select-field mono"
                      value={newLinkTargetId}
                      onChange={(e) => setNewLinkTargetId(e.target.value)}
                    >
                      {[
                        ...effectiveExperiment.nodes,
                        ...queuedMutations
                          .filter(
                            (m): m is Extract<BranchMutation, { readonly kind: "ADD_NODE" }> =>
                              m.kind === "ADD_NODE"
                          )
                          .map((m) => m.node)
                      ].map((n) => (
                        <option key={n.id} value={n.id}>
                          {n.id} ({n.kind})
                        </option>
                      ))}
                    </select>
                  </div>
                </>
              ) : (
                topoAction !== "ADD_APP_SERVER" &&
                topoAction !== "ADD_REPLICA" &&
                topoAction !== "ADD_MESSAGE_QUEUE" && (
                <div className="form-row">
                  <label htmlFor="mut-topo-target" className="form-label">
                    Entity ID
                  </label>
                  <select
                    id="mut-topo-target"
                    className="select-field mono"
                    value={topoAction === "REMOVE_LINK" ? selectedLinkId : topoTargetId}
                    onChange={(e) =>
                      topoAction === "REMOVE_LINK"
                        ? handleSelectLink(e.target.value)
                        : setTopoTargetId(e.target.value)
                    }
                  >
                    {(topoAction === "REMOVE_LINK" ? effectiveExperiment.links : effectiveExperiment.nodes).map(
                      (item) => (
                        <option key={item.id} value={item.id}>
                          {item.id}
                        </option>
                      )
                    )}
                  </select>
                </div>
                )
              )}
            </div>
          )}

          <div className="item-actions mt-8">
            <button type="button" className="btn btn-sm" onClick={handleAddMutationToBatch}>
              + Queue Mutation
            </button>
          </div>
        </section>

        <section className="item-card">
          <h2 className="item-card-title">Queued Mutation Batch ({queuedMutations.length})</h2>
          {queuedMutations.length === 0 ? (
            <p className="item-card-meta">
              Empty batch creates an identical unmutated verification clone from this checkpoint.
            </p>
          ) : (
            <ul className="list-stack">
              {queuedMutations.map((mut, idx) => (
                <li key={`${mut.kind}-${String(idx)}`} className="item-card mutation-preview-item">
                  <span className="mono">{JSON.stringify(mut)}</span>
                  <button
                    type="button"
                    className="btn btn-sm btn-danger"
                    onClick={() => setQueuedMutations((prev) => prev.filter((_, i) => i !== idx))}
                  >
                    Remove
                  </button>
                </li>
              ))}
            </ul>
          )}

          <label className="checkbox-row mt-8">
            <input
              type="checkbox"
              checked={runImmediately}
              onChange={(e) => setRunImmediately(e.target.checked)}
            />
            Run forked branch to completion immediately
          </label>
        </section>

        {(localError || workerError) && (
          <div className="notice-box notice-box-error" role="alert">
            {localError ?? `${workerError?.code ?? "ERROR"}: ${workerError?.message ?? ""}`}
          </div>
        )}
      </div>

      <div className="dialog-footer">
        <button type="button" className="btn" onClick={handleClose}>
          Cancel
        </button>
        <button
          type="button"
          className="btn btn-primary"
          disabled={workerBusy}
          onClick={() => {
            void handleSubmitFork();
          }}
        >
          Fork & Apply Batch
        </button>
      </div>
    </>
  );
}
