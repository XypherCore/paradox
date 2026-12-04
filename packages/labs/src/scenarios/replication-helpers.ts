import type { ExperimentLink, LinkDirectionConfig } from "@paradox/schema";

export function createLinkDirection(
  baseLatencyMs: number,
  jitterMs = 0,
  packetLossRate = 0,
  preserveFifoOrder = true
): LinkDirectionConfig {
  return {
    baseLatencyMs,
    jitterMs,
    packetLossRate,
    connectivity: "CONNECTED",
    preserveFifoOrder
  };
}

export function createBidirectionalLink(
  id: string,
  sourceId: string,
  targetId: string,
  forwardLatencyMs: number,
  reverseLatencyMs = forwardLatencyMs,
  jitterMs = 0
): ExperimentLink {
  return {
    id,
    sourceId,
    targetId,
    forward: createLinkDirection(forwardLatencyMs, jitterMs),
    reverse: createLinkDirection(reverseLatencyMs, jitterMs)
  };
}
