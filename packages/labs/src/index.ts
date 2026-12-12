import { LAB_HEALTHY_THREE_TIER } from "./scenarios/01-healthy-three-tier.js";
import { LAB_DB_SATURATION_CASCADE } from "./scenarios/02-db-saturation-cascade.js";
import { LAB_NODE_CRASH_FAILOVER } from "./scenarios/03-node-crash-failover.js";
import { LAB_DIRECTIONAL_PARTITION } from "./scenarios/04-network-partition-directional.js";
import { LAB_REPL_HEALTHY_BASELINE } from "./scenarios/05-repl-healthy-baseline.js";
import { LAB_REPL_ASYNC_STALE_READS } from "./scenarios/06-repl-async-stale-reads.js";
import { LAB_REPL_WORKLOAD_LAG_SPIKE } from "./scenarios/07-repl-workload-lag-spike.js";
import { LAB_REPL_PARTITION_CATCHUP } from "./scenarios/08-repl-partition-catchup.js";
import { LAB_REPL_PRIMARY_CRASH_ACK_LOSS } from "./scenarios/09-repl-primary-crash-ack-loss.js";
import { LAB_REPL_SYNC_VS_ASYNC_TRADEOFFS } from "./scenarios/10-repl-sync-vs-async-tradeoffs.js";
import { LAB_REPL_COUNTERFACTUAL_DIVERGENCE } from "./scenarios/11-repl-counterfactual-divergence.js";
import { LAB_RESIL_QUEUE_BACKPRESSURE } from "./scenarios/12-resil-queue-backpressure.js";
import { LAB_RESIL_RETRY_STORM_BACKOFF } from "./scenarios/13-resil-retry-storm-backoff.js";
import { LAB_RESIL_CIRCUIT_BREAKER_RECOVERY } from "./scenarios/14-resil-circuit-breaker-recovery.js";
import { LAB_RESIL_RATE_LIMITER_SHAPING } from "./scenarios/15-resil-rate-limiter-shaping.js";
import { LAB_RESIL_CLOCK_SKEW_ANOMALIES } from "./scenarios/16-resil-clock-skew-anomalies.js";
import { LAB_RESIL_DISK_FAILURE_DURABILITY } from "./scenarios/17-resil-disk-failure-durability.js";
import { LAB_RESIL_CASCADING_OVERLOAD } from "./scenarios/18-resil-cascading-overload.js";
import { LAB_RESIL_COUNTERFACTUAL_COMPARISON } from "./scenarios/19-resil-counterfactual-comparison.js";
import { LAB_CONS_HEALTHY_CONSENSUS } from "./scenarios/20-cons-healthy-consensus.js";
import { LAB_CONS_SPLIT_VOTE } from "./scenarios/21-cons-split-vote.js";
import { LAB_CONS_LEADER_CRASH } from "./scenarios/22-cons-leader-crash.js";
import { LAB_CONS_MINORITY_PARTITION } from "./scenarios/23-cons-minority-partition.js";
import { LAB_CONS_MAJORITY_RECOVERY } from "./scenarios/24-cons-majority-recovery.js";
import { LAB_CONS_CONFLICTING_LOGS } from "./scenarios/25-cons-conflicting-logs.js";
import { LAB_CONS_STALE_LEADER } from "./scenarios/26-cons-stale-leader.js";
import { LAB_CONS_PRIOR_TERM_COMMIT_TRAP } from "./scenarios/27-cons-prior-term-commit-trap.js";
import { LAB_CONS_PERSISTENCE_AND_CRASH } from "./scenarios/28-cons-persistence-and-crash.js";
import { LAB_CONS_COUNTERFACTUAL_COMPARISON } from "./scenarios/29-cons-counterfactual-comparison.js";
import type { ReferenceLab } from "./types.js";

export {
  LAB_DB_SATURATION_CASCADE,
  LAB_DIRECTIONAL_PARTITION,
  LAB_HEALTHY_THREE_TIER,
  LAB_NODE_CRASH_FAILOVER,
  LAB_REPL_ASYNC_STALE_READS,
  LAB_REPL_COUNTERFACTUAL_DIVERGENCE,
  LAB_REPL_HEALTHY_BASELINE,
  LAB_REPL_PARTITION_CATCHUP,
  LAB_REPL_PRIMARY_CRASH_ACK_LOSS,
  LAB_REPL_SYNC_VS_ASYNC_TRADEOFFS,
  LAB_REPL_WORKLOAD_LAG_SPIKE,
  LAB_RESIL_CASCADING_OVERLOAD,
  LAB_RESIL_CIRCUIT_BREAKER_RECOVERY,
  LAB_RESIL_CLOCK_SKEW_ANOMALIES,
  LAB_RESIL_COUNTERFACTUAL_COMPARISON,
  LAB_RESIL_DISK_FAILURE_DURABILITY,
  LAB_RESIL_QUEUE_BACKPRESSURE,
  LAB_RESIL_RATE_LIMITER_SHAPING,
  LAB_RESIL_RETRY_STORM_BACKOFF,
  LAB_CONS_HEALTHY_CONSENSUS,
  LAB_CONS_SPLIT_VOTE,
  LAB_CONS_LEADER_CRASH,
  LAB_CONS_MINORITY_PARTITION,
  LAB_CONS_MAJORITY_RECOVERY,
  LAB_CONS_CONFLICTING_LOGS,
  LAB_CONS_STALE_LEADER,
  LAB_CONS_PRIOR_TERM_COMMIT_TRAP,
  LAB_CONS_PERSISTENCE_AND_CRASH,
  LAB_CONS_COUNTERFACTUAL_COMPARISON
};
export type { LabDifficulty, ReferenceLab } from "./types.js";

export const REFERENCE_LABS: readonly ReferenceLab[] = [
  LAB_HEALTHY_THREE_TIER,
  LAB_DB_SATURATION_CASCADE,
  LAB_NODE_CRASH_FAILOVER,
  LAB_DIRECTIONAL_PARTITION,
  LAB_REPL_HEALTHY_BASELINE,
  LAB_REPL_ASYNC_STALE_READS,
  LAB_REPL_WORKLOAD_LAG_SPIKE,
  LAB_REPL_PARTITION_CATCHUP,
  LAB_REPL_PRIMARY_CRASH_ACK_LOSS,
  LAB_REPL_SYNC_VS_ASYNC_TRADEOFFS,
  LAB_REPL_COUNTERFACTUAL_DIVERGENCE,
  LAB_RESIL_QUEUE_BACKPRESSURE,
  LAB_RESIL_RETRY_STORM_BACKOFF,
  LAB_RESIL_CIRCUIT_BREAKER_RECOVERY,
  LAB_RESIL_RATE_LIMITER_SHAPING,
  LAB_RESIL_CLOCK_SKEW_ANOMALIES,
  LAB_RESIL_DISK_FAILURE_DURABILITY,
  LAB_RESIL_CASCADING_OVERLOAD,
  LAB_RESIL_COUNTERFACTUAL_COMPARISON,
  LAB_CONS_HEALTHY_CONSENSUS,
  LAB_CONS_SPLIT_VOTE,
  LAB_CONS_LEADER_CRASH,
  LAB_CONS_MINORITY_PARTITION,
  LAB_CONS_MAJORITY_RECOVERY,
  LAB_CONS_CONFLICTING_LOGS,
  LAB_CONS_STALE_LEADER,
  LAB_CONS_PRIOR_TERM_COMMIT_TRAP,
  LAB_CONS_PERSISTENCE_AND_CRASH,
  LAB_CONS_COUNTERFACTUAL_COMPARISON
] as const;

export function getReferenceLabById(id: string): ReferenceLab | undefined {
  return REFERENCE_LABS.find((lab) => lab.id === id || lab.slug === id);
}

export const LABS_PACKAGE_INFO = {
  packageName: "@paradox/labs",
  version: "0.5.0"
} as const;
