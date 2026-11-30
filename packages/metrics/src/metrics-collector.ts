import {
  ParadoxError,
  asSimTimeUs,
  MIN_VIRTUAL_TIME_US,
  type MetricsHook,
  type SimTimeUs
} from "@paradox/core";
import type {
  ComponentMetricSummary,
  FailureReason,
  LatencySummary,
  MetricsSnapshot,
  TimeSeriesPoint
} from "./types.js";

interface ComponentIntegrationState {
  activeSlots: number;
  maxConcurrency: number;
  queueDepth: number;
  maxQueueDepth: number;
  lastUpdateUs: SimTimeUs;
  busySlotUs: number;
  capacitySlotUs: number;
}

interface CollectorSerializedState {
  windowUs: SimTimeUs;
  maxTrackedRequestLatencies: number;
  maxTimeSeriesPoints: number;
  currentTimeUs: SimTimeUs;
  generatedRequests: number;
  completedRequests: number;
  failedRequests: number;
  inFlightStartEntries: readonly (readonly [string, SimTimeUs])[];
  failedByReason: Readonly<Record<string, number>>;
  completedLatenciesUs: readonly number[];
  latencySampleTruncated: boolean;
  minLatencyUs: number | null;
  maxLatencyUs: number | null;
  sumLatencyUs: number;
  recentCompletedUs: readonly SimTimeUs[];
  recentFailedUs: readonly SimTimeUs[];
  components: readonly (readonly [string, ComponentIntegrationState])[];
  timeSeries: readonly TimeSeriesPoint[];
}

export interface MetricsCollectorOptions {
  readonly windowUs?: SimTimeUs;
  readonly maxTrackedRequestLatencies?: number;
  readonly maxTimeSeriesPoints?: number;
}

function nearestRankPercentile(sorted: readonly number[], p: number): number | null {
  if (sorted.length === 0) {
    return null;
  }
  const rank = Math.ceil((p / 100) * sorted.length);
  const idx = Math.min(sorted.length - 1, Math.max(0, rank - 1));
  return sorted[idx]! / 1000;
}

/**
 * Deterministic simulation statistics collector implementing @paradox/core's MetricsHook.
 */
export class MetricsCollector implements MetricsHook {
  public readonly windowUs: SimTimeUs;
  public readonly maxTrackedRequestLatencies: number;
  public readonly maxTimeSeriesPoints: number;

  private currentTimeUs: SimTimeUs = MIN_VIRTUAL_TIME_US;
  private generatedRequests = 0;
  private completedRequests = 0;
  private failedRequests = 0;

  private readonly inFlightStartUs = new Map<string, SimTimeUs>();
  private readonly failedByReason = new Map<string, number>();

  private completedLatenciesUs: number[] = [];
  private latencySampleTruncated = false;
  private minLatencyUs: number | null = null;
  private maxLatencyUs: number | null = null;
  private sumLatencyUs = 0;

  private recentCompletedUs: SimTimeUs[] = [];
  private recentCompletedHead = 0;
  private recentFailedUs: SimTimeUs[] = [];
  private recentFailedHead = 0;

  private readonly components = new Map<string, ComponentIntegrationState>();
  private timeSeries: TimeSeriesPoint[] = [];

  public constructor(options: MetricsCollectorOptions = {}) {
    this.windowUs = options.windowUs ?? (1_000_000 as SimTimeUs);
    this.maxTrackedRequestLatencies = options.maxTrackedRequestLatencies ?? 50_000;
    this.maxTimeSeriesPoints = options.maxTimeSeriesPoints ?? 2_000;
    if (this.windowUs < 1) {
      throw new ParadoxError("INVALID_EXPERIMENT_SCHEMA", `windowUs must be >= 1, got ${String(this.windowUs)}`);
    }
  }

  public advanceClock(atTimeUs: SimTimeUs): void {
    if (atTimeUs > this.currentTimeUs) {
      this.currentTimeUs = atTimeUs;
    }
  }

  public recordRequestGenerated(requestId: string, sentAtUs: SimTimeUs): void {
    this.advanceClock(sentAtUs);
    if (this.inFlightStartUs.has(requestId)) {
      return;
    }
    this.inFlightStartUs.set(requestId, sentAtUs);
    this.generatedRequests += 1;
  }

  public recordRequestCompleted(requestId: string, completedAtUs: SimTimeUs): boolean {
    this.advanceClock(completedAtUs);
    const sentAtUs = this.inFlightStartUs.get(requestId);
    if (sentAtUs === undefined) {
      return false;
    }
    this.inFlightStartUs.delete(requestId);
    this.completedRequests += 1;

    const latencyUs = Math.max(0, completedAtUs - sentAtUs);
    this.sumLatencyUs += latencyUs;
    this.minLatencyUs = this.minLatencyUs === null ? latencyUs : Math.min(this.minLatencyUs, latencyUs);
    this.maxLatencyUs = this.maxLatencyUs === null ? latencyUs : Math.max(this.maxLatencyUs, latencyUs);
    if (this.completedLatenciesUs.length < this.maxTrackedRequestLatencies) {
      this.completedLatenciesUs.push(latencyUs);
    } else {
      this.latencySampleTruncated = true;
    }

    this.recentCompletedUs.push(completedAtUs);
    this.trimWindowQueues(completedAtUs);
    return true;
  }

  public recordRequestFailed(requestId: string, failedAtUs: SimTimeUs, reason: FailureReason): boolean {
    this.advanceClock(failedAtUs);
    const sentAtUs = this.inFlightStartUs.get(requestId);
    if (sentAtUs === undefined) {
      return false;
    }
    this.inFlightStartUs.delete(requestId);
    this.failedRequests += 1;
    this.failedByReason.set(reason, (this.failedByReason.get(reason) ?? 0) + 1);
    this.recentFailedUs.push(failedAtUs);
    this.trimWindowQueues(failedAtUs);
    return true;
  }

  public recordComponentState(
    componentId: string,
    atTimeUs: SimTimeUs,
    activeSlots: number,
    maxConcurrency: number,
    queueDepth: number
  ): void {
    this.advanceClock(atTimeUs);
    const existing = this.components.get(componentId);
    if (!existing) {
      this.components.set(componentId, {
        activeSlots,
        maxConcurrency,
        queueDepth,
        maxQueueDepth: queueDepth,
        lastUpdateUs: atTimeUs,
        busySlotUs: 0,
        capacitySlotUs: 0
      });
      return;
    }

    const deltaUs = Math.max(0, atTimeUs - existing.lastUpdateUs);
    if (deltaUs > 0 && existing.maxConcurrency > 0) {
      existing.busySlotUs += existing.activeSlots * deltaUs;
      existing.capacitySlotUs += existing.maxConcurrency * deltaUs;
    }
    existing.activeSlots = activeSlots;
    existing.maxConcurrency = maxConcurrency;
    existing.queueDepth = queueDepth;
    existing.maxQueueDepth = Math.max(existing.maxQueueDepth, queueDepth);
    existing.lastUpdateUs = atTimeUs;
  }

  public sample(atTimeUs: SimTimeUs): void {
    this.advanceClock(atTimeUs);
    const snap = this.getSummary(atTimeUs);
    const compList = Object.values(snap.components);
    let totalQueueDepth = 0;
    let utilSum = 0;
    let utilCount = 0;
    for (const comp of compList) {
      totalQueueDepth += comp.queueDepth;
      if (comp.maxConcurrency > 0) {
        utilSum += comp.utilization;
        utilCount += 1;
      }
    }

    const point: TimeSeriesPoint = {
      timestampUs: atTimeUs,
      generatedRequests: snap.generatedRequests,
      completedRequests: snap.completedRequests,
      failedRequests: snap.failedRequests,
      pendingRequests: snap.pendingRequests,
      completedRps: snap.windowCompletedRps,
      failedRps: snap.windowFailedRps,
      p50Ms: snap.completedLatency.p50Ms,
      p95Ms: snap.completedLatency.p95Ms,
      totalQueueDepth,
      avgUtilization: utilCount > 0 ? utilSum / utilCount : 0
    };

    const last = this.timeSeries[this.timeSeries.length - 1];
    if (last && last.timestampUs === atTimeUs) {
      this.timeSeries[this.timeSeries.length - 1] = point;
      return;
    }

    if (this.timeSeries.length >= this.maxTimeSeriesPoints) {
      // Deterministic stride decimation retaining chronological anchors
      this.timeSeries = this.timeSeries.filter((_, idx) => idx % 2 === 0);
    }
    this.timeSeries.push(point);
  }

  public getSummary(atTimeUs: SimTimeUs = this.currentTimeUs): MetricsSnapshot {
    this.advanceClock(atTimeUs);
    this.trimWindowQueues(atTimeUs);

    const effectiveWindowUs = Math.min(atTimeUs, this.windowUs);
    const windowSeconds = effectiveWindowUs / 1_000_000;
    const totalSeconds = atTimeUs / 1_000_000;

    const completedInWindow = this.recentCompletedUs.length - this.recentCompletedHead;
    const failedInWindow = this.recentFailedUs.length - this.recentFailedHead;

    const sortedLatencies = [...this.completedLatenciesUs].sort((a, b) => a - b);
    const completedLatency: LatencySummary = {
      count: this.completedRequests,
      minMs: this.minLatencyUs !== null ? this.minLatencyUs / 1000 : null,
      meanMs: this.completedRequests > 0 ? this.sumLatencyUs / this.completedRequests / 1000 : null,
      p50Ms: nearestRankPercentile(sortedLatencies, 50),
      p95Ms: nearestRankPercentile(sortedLatencies, 95),
      p99Ms: nearestRankPercentile(sortedLatencies, 99),
      maxMs: this.maxLatencyUs !== null ? this.maxLatencyUs / 1000 : null,
      sampleTruncated: this.latencySampleTruncated
    };

    const componentsOut: Record<string, ComponentMetricSummary> = {};
    for (const id of [...this.components.keys()].sort()) {
      const st = this.components.get(id)!;
      const deltaUs = Math.max(0, atTimeUs - st.lastUpdateUs);
      const totalBusy = st.busySlotUs + (st.maxConcurrency > 0 ? st.activeSlots * deltaUs : 0);
      const totalCap = st.capacitySlotUs + (st.maxConcurrency > 0 ? st.maxConcurrency * deltaUs : 0);
      componentsOut[id] = {
        componentId: id,
        activeSlots: st.activeSlots,
        maxConcurrency: st.maxConcurrency,
        queueDepth: st.queueDepth,
        maxQueueDepth: st.maxQueueDepth,
        utilization: totalCap > 0 ? totalBusy / totalCap : 0
      };
    }

    const failedByReasonOut: Record<string, number> = {};
    for (const key of [...this.failedByReason.keys()].sort()) {
      failedByReasonOut[key] = this.failedByReason.get(key)!;
    }

    return {
      atTimeUs,
      windowUs: this.windowUs,
      generatedRequests: this.generatedRequests,
      completedRequests: this.completedRequests,
      failedRequests: this.failedRequests,
      pendingRequests: this.inFlightStartUs.size,
      failedByReason: failedByReasonOut,
      cumulativeThroughputRps: totalSeconds > 0 ? this.completedRequests / totalSeconds : 0,
      windowCompletedRps: windowSeconds > 0 ? completedInWindow / windowSeconds : 0,
      windowFailedRps: windowSeconds > 0 ? failedInWindow / windowSeconds : 0,
      completedLatency,
      components: componentsOut,
      timeSeries: [...this.timeSeries]
    };
  }

  public snapshot(): CollectorSerializedState {
    this.trimWindowQueues(this.currentTimeUs);
    return {
      windowUs: this.windowUs,
      maxTrackedRequestLatencies: this.maxTrackedRequestLatencies,
      maxTimeSeriesPoints: this.maxTimeSeriesPoints,
      currentTimeUs: this.currentTimeUs,
      generatedRequests: this.generatedRequests,
      completedRequests: this.completedRequests,
      failedRequests: this.failedRequests,
      inFlightStartEntries: [...this.inFlightStartUs.entries()].sort((a, b) => a[0].localeCompare(b[0])),
      failedByReason: Object.fromEntries([...this.failedByReason.entries()].sort((a, b) => a[0].localeCompare(b[0]))),
      completedLatenciesUs: [...this.completedLatenciesUs],
      latencySampleTruncated: this.latencySampleTruncated,
      minLatencyUs: this.minLatencyUs,
      maxLatencyUs: this.maxLatencyUs,
      sumLatencyUs: this.sumLatencyUs,
      recentCompletedUs: this.recentCompletedUs.slice(this.recentCompletedHead),
      recentFailedUs: this.recentFailedUs.slice(this.recentFailedHead),
      components: [...this.components.entries()]
        .sort((a, b) => a[0].localeCompare(b[0]))
        .map(([k, v]) => [k, { ...v }]),
      timeSeries: [...this.timeSeries]
    };
  }

  public restore(state: unknown): void {
    const s = state as CollectorSerializedState;
    if (!s || typeof s.generatedRequests !== "number") {
      throw new ParadoxError("INVALID_STATE", "Invalid MetricsCollector snapshot");
    }
    this.currentTimeUs = asSimTimeUs(s.currentTimeUs);
    this.generatedRequests = s.generatedRequests;
    this.completedRequests = s.completedRequests;
    this.failedRequests = s.failedRequests;
    this.inFlightStartUs.clear();
    for (const [k, v] of s.inFlightStartEntries) {
      this.inFlightStartUs.set(k, asSimTimeUs(v));
    }
    this.failedByReason.clear();
    for (const [k, v] of Object.entries(s.failedByReason)) {
      this.failedByReason.set(k, v);
    }
    this.completedLatenciesUs = [...s.completedLatenciesUs];
    this.latencySampleTruncated = s.latencySampleTruncated;
    this.minLatencyUs = s.minLatencyUs;
    this.maxLatencyUs = s.maxLatencyUs;
    this.sumLatencyUs = s.sumLatencyUs;
    this.recentCompletedUs = [...s.recentCompletedUs];
    this.recentCompletedHead = 0;
    this.recentFailedUs = [...s.recentFailedUs];
    this.recentFailedHead = 0;
    this.components.clear();
    for (const [k, v] of s.components) {
      this.components.set(k, { ...v });
    }
    this.timeSeries = [...s.timeSeries];
  }

  private trimWindowQueues(nowUs: SimTimeUs): void {
    const cutoffUs = nowUs - this.windowUs;
    while (this.recentCompletedHead < this.recentCompletedUs.length) {
      if (this.recentCompletedUs[this.recentCompletedHead]! > cutoffUs) {
        break;
      }
      this.recentCompletedHead += 1;
    }
    if (this.recentCompletedHead > 1024 && this.recentCompletedHead * 2 >= this.recentCompletedUs.length) {
      this.recentCompletedUs = this.recentCompletedUs.slice(this.recentCompletedHead);
      this.recentCompletedHead = 0;
    }

    while (this.recentFailedHead < this.recentFailedUs.length) {
      if (this.recentFailedUs[this.recentFailedHead]! > cutoffUs) {
        break;
      }
      this.recentFailedHead += 1;
    }
    if (this.recentFailedHead > 1024 && this.recentFailedHead * 2 >= this.recentFailedUs.length) {
      this.recentFailedUs = this.recentFailedUs.slice(this.recentFailedHead);
      this.recentFailedHead = 0;
    }
  }
}
