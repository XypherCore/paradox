import { LAB_HEALTHY_THREE_TIER } from "./scenarios/01-healthy-three-tier.js";
import { LAB_DB_SATURATION_CASCADE } from "./scenarios/02-db-saturation-cascade.js";
import { LAB_NODE_CRASH_FAILOVER } from "./scenarios/03-node-crash-failover.js";
import { LAB_DIRECTIONAL_PARTITION } from "./scenarios/04-network-partition-directional.js";
import type { ReferenceLab } from "./types.js";

export {
  LAB_DB_SATURATION_CASCADE,
  LAB_DIRECTIONAL_PARTITION,
  LAB_HEALTHY_THREE_TIER,
  LAB_NODE_CRASH_FAILOVER
};
export type { LabDifficulty, ReferenceLab } from "./types.js";

export const REFERENCE_LABS: readonly ReferenceLab[] = [
  LAB_HEALTHY_THREE_TIER,
  LAB_DB_SATURATION_CASCADE,
  LAB_NODE_CRASH_FAILOVER,
  LAB_DIRECTIONAL_PARTITION
] as const;

export function getReferenceLabById(id: string): ReferenceLab | undefined {
  return REFERENCE_LABS.find((lab) => lab.id === id || lab.slug === id);
}

export const LABS_PACKAGE_INFO = {
  packageName: "@paradox/labs",
  version: "0.3.0",
  count: REFERENCE_LABS.length
} as const;
