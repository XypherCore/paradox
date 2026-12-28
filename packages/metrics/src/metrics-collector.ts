import {
  ParadoxError,
  asSimTimeUs,
  assertSafeJsonStructure,
  deepCloneJson,
  MIN_VIRTUAL_TIME_US,
  type MetricsHook,
  type SimTimeUs
} from "@paradox/core";
import type {
  ComponentMetricSummary,
  ConsensusSummaryView,
  FailureReason,
  LatencySummary,
  MetricsSnapshot,
  ResilienceSummaryView,
  TimeSeriesPoint
} from "./types.js";

interface ComponentIntegrationState {
  availability: "HEALTHY" | "CRASHED";
  startedAtUs: SimTimeUs;
  removedAtUs: SimTimeUs | null;
  activeSlots: number;
  maxConcurrency: number;
  queueDepth: number;
  maxQueueDepth: number;
  lastUpdateUs: SimTimeUs;
  busySlotUs: number;
  capacitySlotUs: number;
  downtimeUs: number;
}

export interface CollectorSerializedState {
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
  timeSeriesTruncated?: boolean;
  timeSeriesDecimatedCount?: number;
}

export interface MetricsCollectorOptions {
  readonly windowUs?: SimTimeUs;
  readonly maxTrackedRequestLatencies?: number;
  readonly maxTimeSeriesPoints?: number;
  readonly resilienceProvider?: (() => ResilienceSummaryView) | undefined;
  readonly consensusProvider?: (() => ConsensusSummaryView) | undefined;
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
  private timeSeriesTruncated = false;
  private timeSeriesDecimatedCount = 0;
  private resilienceProvider: (() => ResilienceSummaryView) | undefined;
  private consensusProvider: (() => ConsensusSummaryView) | undefined;

  public constructor(options: MetricsCollectorOptions = {}) {
    this.windowUs = options.windowUs ?? (1_000_000 as SimTimeUs);
    this.maxTrackedRequestLatencies = options.maxTrackedRequestLatencies ?? 50_000;
    this.maxTimeSeriesPoints = options.maxTimeSeriesPoints ?? 2_000;
    this.resilienceProvider = options.resilienceProvider;
    this.consensusProvider = options.consensusProvider;
    if (this.windowUs < 1) {
      throw new ParadoxError("INVALID_EXPERIMENT_SCHEMA", `windowUs must be >= 1, got ${String(this.windowUs)}`);
    }
  }

  public setResilienceProvider(provider?: () => ResilienceSummaryView): void {
    this.resilienceProvider = provider;
  }

  public setConsensusProvider(provider?: () => ConsensusSummaryView): void {
    this.consensusProvider = provider;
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
    if (completedAtUs < sentAtUs) {
      throw new ParadoxError(
        "CAUSAL_TIME_VIOLATION",
        `Request "${requestId}" completed at ${String(completedAtUs)}us before sentAtUs=${String(sentAtUs)}us`
      );
    }
    this.inFlightStartUs.delete(requestId);
    this.completedRequests += 1;

    const latencyUs = completedAtUs - sentAtUs;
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
        availability: "HEALTHY",
        startedAtUs: atTimeUs,
        removedAtUs: null,
        activeSlots,
        maxConcurrency,
        queueDepth,
        maxQueueDepth: queueDepth,
        lastUpdateUs: atTimeUs,
        busySlotUs: 0,
        capacitySlotUs: 0,
        downtimeUs: 0
      });
      return;
    }
    if (existing.removedAtUs !== null) {
      return;
    }

    this.advanceComponentTo(existing, atTimeUs);
    existing.activeSlots = activeSlots;
    existing.maxConcurrency = maxConcurrency;
    existing.queueDepth = queueDepth;
    existing.maxQueueDepth = Math.max(existing.maxQueueDepth, queueDepth);
  }

  public recordComponentAvailability(
    componentId: string,
    atTimeUs: SimTimeUs,
    availability: "HEALTHY" | "CRASHED"
  ): void {
    this.advanceClock(atTimeUs);
    const existing = this.components.get(componentId);
    if (!existing) {
      this.components.set(componentId, {
        availability,
        startedAtUs: atTimeUs,
        removedAtUs: null,
        activeSlots: 0,
        maxConcurrency: 0,
        queueDepth: 0,
        maxQueueDepth: 0,
        lastUpdateUs: atTimeUs,
        busySlotUs: 0,
        capacitySlotUs: 0,
        downtimeUs: 0
      });
      return;
    }
    if (existing.removedAtUs !== null) {
      return;
    }
    this.advanceComponentTo(existing, atTimeUs);
    existing.availability = availability;
  }

  public markComponentRemoved(componentId: string, atTimeUs: SimTimeUs): void {
    this.advanceClock(atTimeUs);
    const existing = this.components.get(componentId);
    if (!existing || existing.removedAtUs !== null) {
      return;
    }
    this.advanceComponentTo(existing, atTimeUs);
    existing.activeSlots = 0;
    existing.queueDepth = 0;
    existing.removedAtUs = atTimeUs;
  }

  private advanceComponentTo(st: ComponentIntegrationState, atTimeUs: SimTimeUs): void {
    const endUs: SimTimeUs =
      st.removedAtUs !== null && st.removedAtUs < atTimeUs ? st.removedAtUs : atTimeUs;
    const deltaUs = Math.max(0, endUs - st.lastUpdateUs);
    if (deltaUs > 0) {
      if (st.maxConcurrency > 0) {
        st.busySlotUs += st.activeSlots * deltaUs;
        st.capacitySlotUs += st.maxConcurrency * deltaUs;
      }
      if (st.availability === "CRASHED") {
        st.downtimeUs += deltaUs;
      }
      st.lastUpdateUs = endUs;
    }
  }

  public reset(): void {
    this.currentTimeUs = MIN_VIRTUAL_TIME_US;
    this.generatedRequests = 0;
    this.completedRequests = 0;
    this.failedRequests = 0;
    this.inFlightStartUs.clear();
    this.failedByReason.clear();
    this.completedLatenciesUs = [];
    this.latencySampleTruncated = false;
    this.minLatencyUs = null;
    this.maxLatencyUs = null;
    this.sumLatencyUs = 0;
    this.recentCompletedUs = [];
    this.recentCompletedHead = 0;
    this.recentFailedUs = [];
    this.recentFailedHead = 0;
    this.components.clear();
    this.timeSeries = [];
    this.timeSeriesTruncated = false;
    this.timeSeriesDecimatedCount = 0;
  }

  public sample(atTimeUs: SimTimeUs): void {
    this.advanceClock(atTimeUs);
    this.trimWindowQueues(atTimeUs);
    const snap = this.buildSummary(atTimeUs, false);
    const compList = Object.values(snap.components);
    let totalQueueDepth = 0;
    let utilSum = 0;
    let utilCount = 0;
    for (const comp of compList) {
      totalQueueDepth += comp.queueDepth;
      if (comp.availability !== "REMOVED" && comp.maxConcurrency > 0) {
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
      // Deterministic stride decimation retaining chronological anchors with explicit disclosure (D-11c).
      const beforeLen = this.timeSeries.length;
      this.timeSeries = this.timeSeries.filter((_, idx) => idx % 2 === 0);
      this.timeSeriesTruncated = true;
      this.timeSeriesDecimatedCount += beforeLen - this.timeSeries.length;
    }
    this.timeSeries.push(point);
  }

  public getSummary(atTimeUs: SimTimeUs = this.currentTimeUs): MetricsSnapshot {
    if (atTimeUs < this.currentTimeUs) {
      throw new ParadoxError(
        "INVALID_STATE",
        `MetricsCollector cannot rewind historical summary to atTimeUs=${String(atTimeUs)}us (< currentTimeUs=${String(this.currentTimeUs)}us)`
      );
    }
    return this.buildSummary(atTimeUs, true);
  }

  private buildSummary(atTimeUs: SimTimeUs, includeTimeSeries: boolean): MetricsSnapshot {
    const effectiveWindowUs = Math.min(atTimeUs, this.windowUs);
    const windowSeconds = effectiveWindowUs / 1_000_000;
    const totalSeconds = atTimeUs / 1_000_000;
    const cutoffUs = atTimeUs - this.windowUs;

    let completedHead = this.recentCompletedHead;
    while (
      completedHead < this.recentCompletedUs.length &&
      this.recentCompletedUs[completedHead]! <= cutoffUs
    ) {
      completedHead += 1;
    }
    let failedHead = this.recentFailedHead;
    while (failedHead < this.recentFailedUs.length && this.recentFailedUs[failedHead]! <= cutoffUs) {
      failedHead += 1;
    }

    const completedInWindow = this.recentCompletedUs.length - completedHead;
    const failedInWindow = this.recentFailedUs.length - failedHead;

    // D-11a: Never emit biased prefix quantiles as full-run percentiles when truncated (no approximate histograms).
    const percentilesValid = !this.latencySampleTruncated && this.completedRequests > 0;
    const sortedLatencies = percentilesValid ? [...this.completedLatenciesUs].sort((a, b) => a - b) : [];
    const completedLatency: LatencySummary = {
      count: this.completedRequests,
      minMs: this.minLatencyUs !== null ? this.minLatencyUs / 1000 : null,
      meanMs: this.completedRequests > 0 ? this.sumLatencyUs / this.completedRequests / 1000 : null,
      p50Ms: percentilesValid ? nearestRankPercentile(sortedLatencies, 50) : null,
      p95Ms: percentilesValid ? nearestRankPercentile(sortedLatencies, 95) : null,
      p99Ms: percentilesValid ? nearestRankPercentile(sortedLatencies, 99) : null,
      maxMs: this.maxLatencyUs !== null ? this.maxLatencyUs / 1000 : null,
      sampleTruncated: this.latencySampleTruncated,
      percentilesValid
    };

    const componentsOut: Record<string, ComponentMetricSummary> = {};
    for (const id of [...this.components.keys()].sort()) {
      const st = this.components.get(id)!;
      const effectiveEnd = st.removedAtUs !== null ? Math.min(atTimeUs, st.removedAtUs) : atTimeUs;
      const deltaUs = Math.max(0, effectiveEnd - st.lastUpdateUs);
      const totalBusy = st.busySlotUs + (st.maxConcurrency > 0 ? st.activeSlots * deltaUs : 0);
      const totalCap = st.capacitySlotUs + (st.maxConcurrency > 0 ? st.maxConcurrency * deltaUs : 0);
      const totalDowntimeUs = st.downtimeUs + (st.availability === "CRASHED" ? deltaUs : 0);
      const activeSpanUs = Math.max(0, effectiveEnd - st.startedAtUs);
      const availabilityPct =
        activeSpanUs > 0
          ? Math.max(0, Math.min(1, (activeSpanUs - totalDowntimeUs) / activeSpanUs))
          : 1;
      componentsOut[id] = {
        componentId: id,
        availability: st.removedAtUs !== null ? "REMOVED" : st.availability,
        activeSlots: st.activeSlots,
        maxConcurrency: st.maxConcurrency,
        queueDepth: st.queueDepth,
        maxQueueDepth: st.maxQueueDepth,
        utilization: totalCap > 0 ? totalBusy / totalCap : 0,
        downtimeMs: totalDowntimeUs / 1000,
        availabilityPct
      };
    }

    const failedByReasonOut: Record<string, number> = {};
    for (const key of [...this.failedByReason.keys()].sort()) {
      failedByReasonOut[key] = this.failedByReason.get(key)!;
    }

    const resilience = this.resilienceProvider ? this.resilienceProvider() : undefined;
    const consensus = this.consensusProvider ? this.consensusProvider() : undefined;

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
      timeSeries: includeTimeSeries ? this.timeSeries.map((pt) => deepCloneJson(pt)) : [],
      timeSeriesTruncated: this.timeSeriesTruncated,
      timeSeriesDecimatedCount: this.timeSeriesDecimatedCount,
      ...(resilience !== undefined ? { resilience: deepCloneJson(resilience) } : {}),
      ...(consensus !== undefined ? { consensus: deepCloneJson(consensus) } : {})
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
        .map(([k, v]) => [k, deepCloneJson(v)]),
      timeSeries: this.timeSeries.map((pt) => deepCloneJson(pt)),
      timeSeriesTruncated: this.timeSeriesTruncated,
      timeSeriesDecimatedCount: this.timeSeriesDecimatedCount
    };
  }

  public restore(state: unknown): void {
    assertSafeJsonStructure(state);
    if (!state || typeof state !== "object" || Array.isArray(state)) {
      throw new ParadoxError("INVALID_STATE", "Invalid MetricsCollector snapshot");
    }
    const s = state as Partial<CollectorSerializedState>;
    if (
      typeof s.currentTimeUs !== "number" ||
      !Number.isSafeInteger(s.generatedRequests) ||
      (s.generatedRequests as number) < 0 ||
      !Number.isSafeInteger(s.completedRequests) ||
      (s.completedRequests as number) < 0 ||
      !Number.isSafeInteger(s.failedRequests) ||
      (s.failedRequests as number) < 0 ||
      typeof s.latencySampleTruncated !== "boolean" ||
      typeof s.sumLatencyUs !== "number" ||
      !Number.isFinite(s.sumLatencyUs) ||
      s.sumLatencyUs < 0 ||
      !Array.isArray(s.inFlightStartEntries) ||
      !s.failedByReason ||
      typeof s.failedByReason !== "object" ||
      !Array.isArray(s.completedLatenciesUs) ||
      !Array.isArray(s.recentCompletedUs) ||
      !Array.isArray(s.recentFailedUs) ||
      !Array.isArray(s.components) ||
      !Array.isArray(s.timeSeries)
    ) {
      throw new ParadoxError("INVALID_STATE", "Malformed MetricsCollector snapshot");
    }

    const nextTimeUs = asSimTimeUs(s.currentTimeUs);
    if (s.windowUs !== undefined && (!Number.isSafeInteger(s.windowUs) || s.windowUs < 1)) {
      throw new ParadoxError("INVALID_STATE", "Invalid windowUs in MetricsCollector snapshot");
    }
    if (
      s.maxTrackedRequestLatencies !== undefined &&
      (!Number.isSafeInteger(s.maxTrackedRequestLatencies) || s.maxTrackedRequestLatencies < 1)
    ) {
      throw new ParadoxError("INVALID_STATE", "Invalid maxTrackedRequestLatencies in MetricsCollector snapshot");
    }
    if (
      s.maxTimeSeriesPoints !== undefined &&
      (!Number.isSafeInteger(s.maxTimeSeriesPoints) || s.maxTimeSeriesPoints < 1)
    ) {
      throw new ParadoxError("INVALID_STATE", "Invalid maxTimeSeriesPoints in MetricsCollector snapshot");
    }
    if (s.completedLatenciesUs.length > this.maxTrackedRequestLatencies) {
      throw new ParadoxError(
        "INVALID_STATE",
        `MetricsCollector snapshot completedLatenciesUs (${String(s.completedLatenciesUs.length)}) exceeds maxTrackedRequestLatencies (${String(this.maxTrackedRequestLatencies)})`
      );
    }
    if (s.minLatencyUs !== null && s.minLatencyUs !== undefined && (typeof s.minLatencyUs !== "number" || !Number.isFinite(s.minLatencyUs) || s.minLatencyUs < 0)) {
      throw new ParadoxError("INVALID_STATE", "Invalid minLatencyUs in MetricsCollector snapshot");
    }
    if (s.maxLatencyUs !== null && s.maxLatencyUs !== undefined && (typeof s.maxLatencyUs !== "number" || !Number.isFinite(s.maxLatencyUs) || s.maxLatencyUs < 0)) {
      throw new ParadoxError("INVALID_STATE", "Invalid maxLatencyUs in MetricsCollector snapshot");
    }
    if (
      typeof s.minLatencyUs === "number" &&
      typeof s.maxLatencyUs === "number" &&
      s.minLatencyUs > s.maxLatencyUs
    ) {
      throw new ParadoxError("INVALID_STATE", "MetricsCollector snapshot minLatencyUs exceeds maxLatencyUs");
    }
    if (s.timeSeriesTruncated !== undefined && typeof s.timeSeriesTruncated !== "boolean") {
      throw new ParadoxError("INVALID_STATE", "Invalid timeSeriesTruncated in MetricsCollector snapshot");
    }
    if (
      s.timeSeriesDecimatedCount !== undefined &&
      (!Number.isSafeInteger(s.timeSeriesDecimatedCount) || s.timeSeriesDecimatedCount < 0)
    ) {
      throw new ParadoxError("INVALID_STATE", "Invalid timeSeriesDecimatedCount in MetricsCollector snapshot");
    }
    for (const rawPt of s.timeSeries as readonly unknown[]) {
      if (!rawPt || typeof rawPt !== "object" || Array.isArray(rawPt)) {
        throw new ParadoxError("INVALID_STATE", "Malformed timeSeries point in MetricsCollector snapshot");
      }
      const pt = rawPt as Partial<TimeSeriesPoint>;
      if (
        typeof pt.timestampUs !== "number" ||
        !Number.isSafeInteger(pt.timestampUs) ||
        pt.timestampUs < 0 ||
        typeof pt.generatedRequests !== "number" ||
        typeof pt.completedRequests !== "number" ||
        typeof pt.failedRequests !== "number" ||
        typeof pt.pendingRequests !== "number"
      ) {
        throw new ParadoxError("INVALID_STATE", "Malformed timeSeries point fields in MetricsCollector snapshot");
      }
    }
    const nextInFlight = new Map<string, SimTimeUs>();
    for (const rawEntry of s.inFlightStartEntries as readonly unknown[]) {
      if (!Array.isArray(rawEntry) || rawEntry.length !== 2) {
        throw new ParadoxError("INVALID_STATE", "Malformed inFlightStartEntries in MetricsCollector snapshot");
      }
      const pair = rawEntry as readonly unknown[];
      if (typeof pair[0] !== "string" || typeof pair[1] !== "number") {
        throw new ParadoxError("INVALID_STATE", "Malformed inFlightStartEntries tuple in MetricsCollector snapshot");
      }
      nextInFlight.set(pair[0], asSimTimeUs(pair[1]));
    }

    const nextFailedByReason = new Map<string, number>();
    for (const [k, v] of Object.entries(s.failedByReason)) {
      if (!Number.isSafeInteger(v) || v < 0) {
        throw new ParadoxError("INVALID_STATE", `Invalid failure reason count for ${k}`);
      }
      nextFailedByReason.set(k, v);
    }

    const nextComponents = new Map<string, ComponentIntegrationState>();
    for (const entry of s.components) {
      if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== "string" || !entry[1] || typeof entry[1] !== "object") {
        throw new ParadoxError("INVALID_STATE", "Malformed component metric state in snapshot");
      }
      const st = deepCloneJson(entry[1]) as Partial<ComponentIntegrationState>;
      if (
        (st.availability !== "HEALTHY" && st.availability !== "CRASHED") ||
        !Number.isSafeInteger(st.startedAtUs) ||
        (st.startedAtUs as number) < 0 ||
        (st.removedAtUs !== null && (!Number.isSafeInteger(st.removedAtUs) || (st.removedAtUs as number) < 0)) ||
        !Number.isSafeInteger(st.activeSlots) ||
        (st.activeSlots as number) < 0 ||
        !Number.isSafeInteger(st.maxConcurrency) ||
        (st.maxConcurrency as number) < 0 ||
        !Number.isSafeInteger(st.queueDepth) ||
        (st.queueDepth as number) < 0 ||
        !Number.isSafeInteger(st.maxQueueDepth) ||
        (st.maxQueueDepth as number) < 0 ||
        !Number.isSafeInteger(st.lastUpdateUs) ||
        (st.lastUpdateUs as number) < 0 ||
        typeof st.busySlotUs !== "number" ||
        !Number.isFinite(st.busySlotUs) ||
        st.busySlotUs < 0 ||
        typeof st.capacitySlotUs !== "number" ||
        !Number.isFinite(st.capacitySlotUs) ||
        st.capacitySlotUs < 0 ||
        typeof st.downtimeUs !== "number" ||
        !Number.isFinite(st.downtimeUs) ||
        st.downtimeUs < 0
      ) {
        throw new ParadoxError("INVALID_STATE", `Malformed metrics fields for component ${entry[0]}`);
      }
      nextComponents.set(entry[0], st as ComponentIntegrationState);
    }

    this.currentTimeUs = nextTimeUs;
    this.generatedRequests = s.generatedRequests as number;
    this.completedRequests = s.completedRequests as number;
    this.failedRequests = s.failedRequests as number;
    this.inFlightStartUs.clear();
    for (const [k, v] of nextInFlight) {
      this.inFlightStartUs.set(k, v);
    }
    this.failedByReason.clear();
    for (const [k, v] of nextFailedByReason) {
      this.failedByReason.set(k, v);
    }
    this.completedLatenciesUs = s.completedLatenciesUs.map((v) => {
      if (typeof v !== "number" || !Number.isFinite(v) || v < 0) {
        throw new ParadoxError("INVALID_STATE", "Invalid latency sample in MetricsCollector snapshot");
      }
      return v;
    });
    this.latencySampleTruncated = s.latencySampleTruncated;
    this.minLatencyUs = s.minLatencyUs ?? null;
    this.maxLatencyUs = s.maxLatencyUs ?? null;
    this.sumLatencyUs = s.sumLatencyUs;
    this.recentCompletedUs = (s.recentCompletedUs as readonly number[]).map((t) => asSimTimeUs(t));
    this.recentCompletedHead = 0;
    this.recentFailedUs = (s.recentFailedUs as readonly number[]).map((t) => asSimTimeUs(t));
    this.recentFailedHead = 0;
    this.components.clear();
    for (const [k, v] of nextComponents) {
      this.components.set(k, v);
    }
    this.timeSeries = (s.timeSeries as readonly TimeSeriesPoint[]).map((pt) => deepCloneJson(pt));
    this.timeSeriesTruncated = s.timeSeriesTruncated ?? false;
    this.timeSeriesDecimatedCount = s.timeSeriesDecimatedCount ?? 0;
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
