import type {
  BranchComparisonReport,
  ComparisonObservationWindow,
  ComparisonTimeSeriesPoint,
  ExperimentBranch,
  TraceDivergenceSummary
} from "@paradox/branching";
import { useEffect, useMemo } from "react";
import { useStudioStore } from "../../state/studio-store.js";

function formatDelta(value: number | null, digits = 2, suffix = ""): string {
  if (value === null || !Number.isFinite(value)) {
    return "n/a";
  }
  const sign = value > 0 ? "+" : "";
  return `${sign}${value.toFixed(digits)}${suffix}`;
}

function formatNullableMs(value: number | null): string {
  if (value === null || !Number.isFinite(value)) {
    return "n/a";
  }
  return value.toFixed(2);
}

function formatPct(fraction: number): string {
  return `${(fraction * 100).toFixed(2)}%`;
}

function deltaToneClass(delta: number | null, lowerIsBetter: boolean): string {
  if (delta === null || !Number.isFinite(delta) || Math.abs(delta) < 1e-9) {
    return "delta-neutral";
  }
  const improved = lowerIsBetter ? delta < 0 : delta > 0;
  return improved ? "delta-positive" : "delta-negative";
}

interface OverlayChartProps {
  readonly title: string;
  readonly unit: string;
  readonly points: readonly ComparisonTimeSeriesPoint[];
  readonly labelA: string;
  readonly labelB: string;
  readonly getA: (point: ComparisonTimeSeriesPoint) => number | null;
  readonly getB: (point: ComparisonTimeSeriesPoint) => number | null;
  readonly testId: string;
}

function ComparisonOverlaySvgChart({
  title,
  unit,
  points,
  labelA,
  labelB,
  getA,
  getB,
  testId
}: OverlayChartProps) {
  const width = 340;
  const height = 112;
  const padLeft = 36;
  const padRight = 10;
  const padTop = 10;
  const padBottom = 20;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;

  const { maxVal, minTime, maxTime, pathA, pathB, latestA, latestB } = useMemo(() => {
    if (points.length === 0) {
      return {
        maxVal: 1,
        minTime: 0,
        maxTime: 1000,
        pathA: "",
        pathB: "",
        latestA: null as number | null,
        latestB: null as number | null
      };
    }
    let highest = 0;
    const firstTime = points[0]?.timeMs ?? 0;
    let lastTime = firstTime;
    let lastValA: number | null = null;
    let lastValB: number | null = null;

    for (const pt of points) {
      const a = getA(pt);
      const b = getB(pt);
      if (a !== null && Number.isFinite(a)) {
        highest = Math.max(highest, a);
        lastValA = a;
      }
      if (b !== null && Number.isFinite(b)) {
        highest = Math.max(highest, b);
        lastValB = b;
      }
      if (pt.timeMs > lastTime) lastTime = pt.timeMs;
    }

    const safeMaxVal = highest > 0 ? highest * 1.15 : 1;
    const spanT = Math.max(1, lastTime - firstTime);

    const buildPath = (getter: (pt: ComparisonTimeSeriesPoint) => number | null): string => {
      const cmds: string[] = [];
      let started = false;
      for (const pt of points) {
        const val = getter(pt);
        if (val === null || !Number.isFinite(val)) {
          started = false;
          continue;
        }
        const x = padLeft + ((pt.timeMs - firstTime) / spanT) * plotW;
        const y = padTop + plotH - Math.min(1, Math.max(0, val / safeMaxVal)) * plotH;
        cmds.push(`${started ? "L" : "M"}${x.toFixed(1)},${y.toFixed(1)}`);
        started = true;
      }
      return cmds.join(" ");
    };

    return {
      maxVal: safeMaxVal,
      minTime: firstTime,
      maxTime: lastTime,
      pathA: buildPath(getA),
      pathB: buildPath(getB),
      latestA: lastValA,
      latestB: lastValB
    };
  }, [points, getA, getB, plotW, plotH]);

  return (
    <div className="chart-card" data-testid={testId}>
      <div className="panel-heading">
        <span>{title}</span>
        <span className="compare-chart-legend mono">
          <span className="legend-chip" style={{ color: "#38bdf8" }}>
            <span className="legend-swatch" style={{ background: "#38bdf8" }} />
            A: {latestA !== null ? `${latestA.toFixed(1)}${unit}` : "-"}
          </span>
          <span className="legend-chip" style={{ color: "#34d399" }}>
            <span className="legend-swatch" style={{ background: "#34d399" }} />
            B: {latestB !== null ? `${latestB.toFixed(1)}${unit}` : "-"}
          </span>
        </span>
      </div>
      <svg
        viewBox={`0 0 ${String(width)} ${String(height)}`}
        className="chart-svg"
        role="img"
        aria-label={`${title} comparing ${labelA} and ${labelB}`}
      >
        <line x1={padLeft} y1={padTop} x2={padLeft} y2={padTop + plotH} stroke="#334155" strokeWidth="1" />
        <line
          x1={padLeft}
          y1={padTop + plotH}
          x2={width - padRight}
          y2={padTop + plotH}
          stroke="#334155"
          strokeWidth="1"
        />
        <text x={padLeft - 4} y={padTop + 6} textAnchor="end" fill="#64748b" fontSize="8">
          {maxVal >= 10 ? Math.round(maxVal) : maxVal.toFixed(1)}
        </text>
        <text x={padLeft - 4} y={padTop + plotH} textAnchor="end" fill="#64748b" fontSize="8">
          0
        </text>
        <text x={padLeft} y={height - 4} textAnchor="start" fill="#64748b" fontSize="8">
          {Math.round(minTime)}ms
        </text>
        <text x={width - padRight} y={height - 4} textAnchor="end" fill="#64748b" fontSize="8">
          {Math.round(maxTime)}ms
        </text>
        {pathA && <path d={pathA} fill="none" stroke="#38bdf8" strokeWidth="1.7" strokeLinejoin="round" />}
        {pathB && (
          <path
            d={pathB}
            fill="none"
            stroke="#34d399"
            strokeWidth="1.7"
            strokeDasharray="4,2"
            strokeLinejoin="round"
          />
        )}
      </svg>
    </div>
  );
}

function DivergenceCard({
  title,
  divergence,
  testId
}: {
  readonly title: string;
  readonly divergence: TraceDivergenceSummary | null;
  readonly testId: string;
}) {
  return (
    <div className="chart-card" data-testid={testId}>
      <div className="panel-heading">
        <span>{title}</span>
        {divergence ? (
          <span className="badge badge-warn">
            @ rel #{divergence.relativeSeq} ({(divergence.virtualTimeUs / 1000).toFixed(2)} ms, +
            {divergence.relativeTimeMs.toFixed(2)} ms)
          </span>
        ) : (
          <span className="badge badge-idle">No Divergence Detected</span>
        )}
      </div>
      {divergence ? (
        <div className="compare-divergence-body">
          <div className="item-card-meta">{divergence.reason}</div>
          <div className="compare-divergence-pair mono">
            <div>
              <strong>Branch A:</strong>{" "}
              {divergence.eventA
                ? `#${String(divergence.eventA.traceSeq)} ${divergence.eventA.type} (${divergence.eventA.componentId})`
                : "No event (timeline ended)"}
              {divergence.eventA?.failureReason ? ` [${divergence.eventA.failureReason}]` : ""}
            </div>
            <div>
              <strong>Branch B:</strong>{" "}
              {divergence.eventB
                ? `#${String(divergence.eventB.traceSeq)} ${divergence.eventB.type} (${divergence.eventB.componentId})`
                : "No event (timeline ended)"}
              {divergence.eventB?.failureReason ? ` [${divergence.eventB.failureReason}]` : ""}
            </div>
          </div>
        </div>
      ) : (
        <div className="item-card-meta">
          Both branches produced matching post-fork events within the inspected segment window.
        </div>
      )}
    </div>
  );
}

function ComparisonReportView({
  report,
  branches
}: {
  readonly report: BranchComparisonReport;
  readonly branches: readonly ExperimentBranch[];
}) {
  const branchNameA =
    branches.find((b) => b.branchId === report.branchA.branchId)?.name ?? report.branchA.name;
  const branchNameB =
    branches.find((b) => b.branchId === report.branchB.branchId)?.name ?? report.branchB.name;
  const mA = report.branchA.metrics;
  const mB = report.branchB.metrics;
  const d = report.deltas;

  return (
    <div className="compare-scroll" data-testid="branch-comparison-report">
      <div className="compare-disclosures">
        <div className="compare-disclosure-banner" data-testid="compare-methodology-banner">
          Deterministic Discrete-Event Simulation Model — comparative deltas reflect configured simulation parameters
          and are not production telemetry. Denominators are reported explicitly as Resolved Failure Rate (failed /
          resolved) and Generated Failure Rate (failed / generated).
        </div>
        {report.warnings.map((w, idx) => (
          <div
            key={`${w.code}-${String(idx)}`}
            className={`compare-warning-pill compare-warning-${w.severity}`}
            data-testid={`compare-warning-${w.code}`}
          >
            <strong>{w.code}:</strong> {w.message}
          </div>
        ))}
      </div>

      <div className="compare-meta-strip">
        <span>
          <strong>Mode:</strong> {report.windowMode}
        </span>
        <span>
          <strong>LCA Checkpoint:</strong> {report.lcaCheckpointId ?? "None (shared root)"}
        </span>
        <span>
          <strong>Fork Time:</strong> {(report.windowBounds.forkTimeUs / 1000).toFixed(2)} ms
        </span>
        <span>
          <strong>End Times:</strong> A {(report.windowBounds.endTimeAUs / 1000).toFixed(2)} ms vs B{" "}
          {(report.windowBounds.endTimeBUs / 1000).toFixed(2)} ms
        </span>
        <span>
          <strong>Durations Match:</strong> {report.windowBounds.durationsMatch ? "Yes" : "No"}
        </span>
      </div>

      <div className="compare-summary-grid">
        <div className="chart-card">
          <div className="panel-heading">
            <span>Branch A: {branchNameA}</span>
            <span className="badge badge-idle">{report.branchA.status}</span>
          </div>
          <div className="item-card-meta">
            Hash: <code>{report.branchA.canonicalStateHash.slice(0, 14)}…</code> · Post-fork events:{" "}
            {report.branchA.postForkEvents} · Mutations: {report.branchA.appliedMutations.length}
          </div>
        </div>
        <div className="chart-card">
          <div className="panel-heading">
            <span>Branch B: {branchNameB}</span>
            <span className="badge badge-idle">{report.branchB.status}</span>
          </div>
          <div className="item-card-meta">
            Hash: <code>{report.branchB.canonicalStateHash.slice(0, 14)}…</code> · Post-fork events:{" "}
            {report.branchB.postForkEvents} · Mutations: {report.branchB.appliedMutations.length}
          </div>
        </div>
      </div>

      <table className="kv-table compare-table" data-testid="compare-deltas-table">
        <thead>
          <tr>
            <th>Metric (B vs A)</th>
            <th>{branchNameA} (A)</th>
            <th>{branchNameB} (B)</th>
            <th>Delta (B - A)</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td>Generated Requests</td>
            <td>{mA.generatedRequests}</td>
            <td>{mB.generatedRequests}</td>
            <td className="delta-neutral">{formatDelta(d.generatedRequestsDelta, 0)}</td>
          </tr>
          <tr>
            <td>Completed Requests</td>
            <td>{mA.completedRequests}</td>
            <td>{mB.completedRequests}</td>
            <td className={deltaToneClass(d.completedRequestsDelta, false)}>
              {formatDelta(d.completedRequestsDelta, 0)}
            </td>
          </tr>
          <tr>
            <td>Failed Requests</td>
            <td>{mA.failedRequests}</td>
            <td>{mB.failedRequests}</td>
            <td className={deltaToneClass(d.failedRequestsDelta, true)}>
              {formatDelta(d.failedRequestsDelta, 0)}
            </td>
          </tr>
          <tr>
            <td>Pending Requests</td>
            <td>{mA.pendingRequests}</td>
            <td>{mB.pendingRequests}</td>
            <td className={deltaToneClass(d.pendingRequestsDelta, true)}>
              {formatDelta(d.pendingRequestsDelta, 0)}
            </td>
          </tr>
          <tr>
            <td>Post-Fork Throughput (rps)</td>
            <td>{mA.postForkThroughputRps.toFixed(2)}</td>
            <td>{mB.postForkThroughputRps.toFixed(2)}</td>
            <td className={deltaToneClass(d.postForkThroughputRpsDelta, false)}>
              {formatDelta(d.postForkThroughputRpsDelta, 2, " rps")}
            </td>
          </tr>
          <tr>
            <td>Resolved Failure Rate (failed / resolved)</td>
            <td>{formatPct(mA.resolvedFailureRate)}</td>
            <td>{formatPct(mB.resolvedFailureRate)}</td>
            <td className={deltaToneClass(d.resolvedFailureRateDelta, true)}>
              {formatDelta(d.resolvedFailureRateDelta * 100, 2, " pp")}
            </td>
          </tr>
          <tr>
            <td>Generated Failure Rate (failed / generated)</td>
            <td>{formatPct(mA.generatedFailureRate)}</td>
            <td>{formatPct(mB.generatedFailureRate)}</td>
            <td className={deltaToneClass(d.generatedFailureRateDelta, true)}>
              {formatDelta(d.generatedFailureRateDelta * 100, 2, " pp")}
            </td>
          </tr>
          <tr>
            <td>Mean Latency (ms)</td>
            <td>{formatNullableMs(mA.completedLatency.meanMs)}</td>
            <td>{formatNullableMs(mB.completedLatency.meanMs)}</td>
            <td className={deltaToneClass(d.meanLatencyMsDelta, true)}>
              {formatDelta(d.meanLatencyMsDelta, 2, " ms")}
            </td>
          </tr>
          <tr>
            <td>p50 Latency (ms)</td>
            <td>{formatNullableMs(mA.completedLatency.p50Ms)}</td>
            <td>{formatNullableMs(mB.completedLatency.p50Ms)}</td>
            <td className={deltaToneClass(d.p50LatencyMsDelta, true)}>
              {formatDelta(d.p50LatencyMsDelta, 2, " ms")}
            </td>
          </tr>
          <tr>
            <td>p95 Latency (ms)</td>
            <td>{formatNullableMs(mA.completedLatency.p95Ms)}</td>
            <td>{formatNullableMs(mB.completedLatency.p95Ms)}</td>
            <td className={deltaToneClass(d.p95LatencyMsDelta, true)}>
              {formatDelta(d.p95LatencyMsDelta, 2, " ms")}
            </td>
          </tr>
          <tr>
            <td>p99 Latency (ms)</td>
            <td>{formatNullableMs(mA.completedLatency.p99Ms)}</td>
            <td>{formatNullableMs(mB.completedLatency.p99Ms)}</td>
            <td className={deltaToneClass(d.p99LatencyMsDelta, true)}>
              {formatDelta(d.p99LatencyMsDelta, 2, " ms")}
            </td>
          </tr>
        </tbody>
      </table>

      <div className="charts-grid">
        <ComparisonOverlaySvgChart
          title="Throughput Overlay"
          unit=" rps"
          points={report.timeSeriesOverlay}
          labelA={branchNameA}
          labelB={branchNameB}
          getA={(p) => p.completedRpsA}
          getB={(p) => p.completedRpsB}
          testId="compare-chart-throughput"
        />
        <ComparisonOverlaySvgChart
          title="Failed RPS Overlay"
          unit=" rps"
          points={report.timeSeriesOverlay}
          labelA={branchNameA}
          labelB={branchNameB}
          getA={(p) => p.failedRpsA}
          getB={(p) => p.failedRpsB}
          testId="compare-chart-failures"
        />
        <ComparisonOverlaySvgChart
          title="p95 Latency Overlay"
          unit=" ms"
          points={report.timeSeriesOverlay}
          labelA={branchNameA}
          labelB={branchNameB}
          getA={(p) => p.p95MsA}
          getB={(p) => p.p95MsB}
          testId="compare-chart-p95"
        />
        <ComparisonOverlaySvgChart
          title="Queue Depth Overlay"
          unit=""
          points={report.timeSeriesOverlay}
          labelA={branchNameA}
          labelB={branchNameB}
          getA={(p) => p.totalQueueDepthA}
          getB={(p) => p.totalQueueDepthB}
          testId="compare-chart-queue"
        />
      </div>

      <div className="divergence-grid">
        <DivergenceCard
          title="First Trace Divergence"
          divergence={report.firstDivergence}
          testId="compare-first-divergence"
        />
        <DivergenceCard
          title="First Operational Divergence"
          divergence={report.firstOperationalDivergence}
          testId="compare-first-operational-divergence"
        />
      </div>

      {report.replication && (
        <section className="item-card" data-testid="compare-replication-section">
          <h3 className="item-card-title">Replication &amp; Consistency Comparison (B vs A)</h3>
          <div
            tabIndex={0}
            role="region"
            aria-label="Replication and consistency comparison deltas"
            className="table-wrapper"
          >
            <table className="kv-table compare-table" data-testid="compare-replication-table">
              <thead>
                <tr>
                  <th scope="col">Replication Metric</th>
                  <th scope="col">{branchNameA} (A)</th>
                  <th scope="col">{branchNameB} (B)</th>
                  <th scope="col">Delta (B - A)</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <th scope="row">Writes Committed</th>
                  <td>{report.replication.branchA?.summary.writesCommitted ?? "-"}</td>
                  <td>{report.replication.branchB?.summary.writesCommitted ?? "-"}</td>
                  <td className="delta-neutral">{formatDelta(report.replication.deltas.writesCommittedDelta, 0)}</td>
                </tr>
                <tr>
                  <th scope="row">Writes Acknowledged</th>
                  <td>{report.replication.branchA?.summary.writesAcknowledged ?? "-"}</td>
                  <td>{report.replication.branchB?.summary.writesAcknowledged ?? "-"}</td>
                  <td className={deltaToneClass(report.replication.deltas.writesAcknowledgedDelta, false)}>
                    {formatDelta(report.replication.deltas.writesAcknowledgedDelta, 0)}
                  </td>
                </tr>
                <tr>
                  <th scope="row">Uncertain Write Timeouts</th>
                  <td>{report.replication.branchA?.summary.uncertainTimeoutsTotal ?? "-"}</td>
                  <td>{report.replication.branchB?.summary.uncertainTimeoutsTotal ?? "-"}</td>
                  <td className={deltaToneClass(report.replication.deltas.uncertainTimeoutsDelta, true)}>
                    {formatDelta(report.replication.deltas.uncertainTimeoutsDelta, 0)}
                  </td>
                </tr>
                <tr>
                  <th scope="row">Expected Stale Reads</th>
                  <td>{report.replication.branchA?.summary.expectedStaleReads ?? "-"}</td>
                  <td>{report.replication.branchB?.summary.expectedStaleReads ?? "-"}</td>
                  <td className={deltaToneClass(report.replication.deltas.expectedStaleReadsDelta, true)}>
                    {formatDelta(report.replication.deltas.expectedStaleReadsDelta, 0)}
                  </td>
                </tr>
                <tr>
                  <th scope="row">Observed RYW Anomalies</th>
                  <td>{report.replication.branchA?.summary.observedSessionAnomalies.readYourWrites ?? "-"}</td>
                  <td>{report.replication.branchB?.summary.observedSessionAnomalies.readYourWrites ?? "-"}</td>
                  <td className={deltaToneClass(report.replication.deltas.observedRywAnomaliesDelta, true)}>
                    {formatDelta(report.replication.deltas.observedRywAnomaliesDelta, 0)}
                  </td>
                </tr>
                <tr>
                  <th scope="row">Observed Monotonic Anomalies</th>
                  <td>{report.replication.branchA?.summary.observedSessionAnomalies.monotonicReads ?? "-"}</td>
                  <td>{report.replication.branchB?.summary.observedSessionAnomalies.monotonicReads ?? "-"}</td>
                  <td className={deltaToneClass(report.replication.deltas.observedMonotonicAnomaliesDelta, true)}>
                    {formatDelta(report.replication.deltas.observedMonotonicAnomaliesDelta, 0)}
                  </td>
                </tr>
                <tr>
                  <th scope="row">Enforced RYW Violations</th>
                  <td>{report.replication.branchA?.summary.enforcedViolations.readYourWrites ?? "-"}</td>
                  <td>{report.replication.branchB?.summary.enforcedViolations.readYourWrites ?? "-"}</td>
                  <td className={deltaToneClass(report.replication.deltas.enforcedRywViolationsDelta, true)}>
                    {formatDelta(report.replication.deltas.enforcedRywViolationsDelta, 0)}
                  </td>
                </tr>
                <tr>
                  <th scope="row">Enforced Monotonic Violations</th>
                  <td>{report.replication.branchA?.summary.enforcedViolations.monotonicReads ?? "-"}</td>
                  <td>{report.replication.branchB?.summary.enforcedViolations.monotonicReads ?? "-"}</td>
                  <td className={deltaToneClass(report.replication.deltas.enforcedMonotonicViolationsDelta, true)}>
                    {formatDelta(report.replication.deltas.enforcedMonotonicViolationsDelta, 0)}
                  </td>
                </tr>
                <tr>
                  <th scope="row">Enforced Primary-Local Violations</th>
                  <td>{report.replication.branchA?.summary.enforcedViolations.primaryLocalRead ?? "-"}</td>
                  <td>{report.replication.branchB?.summary.enforcedViolations.primaryLocalRead ?? "-"}</td>
                  <td className={deltaToneClass(report.replication.deltas.enforcedPrimaryLocalReadViolationsDelta, true)}>
                    {formatDelta(report.replication.deltas.enforcedPrimaryLocalReadViolationsDelta, 0)}
                  </td>
                </tr>
                <tr>
                  <th scope="row">Acked Writes Lost (Crash)</th>
                  <td>{report.replication.branchA?.summary.ackedWritesLost ?? "-"}</td>
                  <td>{report.replication.branchB?.summary.ackedWritesLost ?? "-"}</td>
                  <td className={deltaToneClass(report.replication.deltas.ackedWritesLostDelta, true)}>
                    {formatDelta(report.replication.deltas.ackedWritesLostDelta, 0)}
                  </td>
                </tr>
                <tr>
                  <th scope="row">Peak Replica Lag (entries)</th>
                  <td>{report.replication.branchA?.maxReplicaLagEntries ?? "-"}</td>
                  <td>{report.replication.branchB?.maxReplicaLagEntries ?? "-"}</td>
                  <td className={deltaToneClass(report.replication.deltas.maxReplicaLagEntriesDelta, true)}>
                    {formatDelta(report.replication.deltas.maxReplicaLagEntriesDelta, 0)}
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </section>
      )}

      {report.resilience && (
        <section className="item-card" data-testid="compare-resilience-section">
          <h3 className="item-card-title">Resilience &amp; Fault Tolerance Comparison</h3>
          <div
            tabIndex={0}
            role="region"
            aria-label="Resilience counterfactual comparison"
            className="table-wrapper"
          >
            <table className="kv-table compare-table">
              <thead>
                <tr>
                  <th scope="col">Metric</th>
                  <th scope="col">{branchNameA} (A)</th>
                  <th scope="col">{branchNameB} (B)</th>
                  <th scope="col">Delta (B - A)</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <th scope="row">Logical Requests Succeeded</th>
                  <td>{report.resilience.branchA?.logicalRequestsSucceeded ?? "-"}</td>
                  <td>{report.resilience.branchB?.logicalRequestsSucceeded ?? "-"}</td>
                  <td className={deltaToneClass(report.resilience.deltas.logicalRequestsSucceededDelta, false)}>
                    {formatDelta(report.resilience.deltas.logicalRequestsSucceededDelta, 0)}
                  </td>
                </tr>
                <tr>
                  <th scope="row">Logical Requests Failed</th>
                  <td>{report.resilience.branchA?.logicalRequestsFailed ?? "-"}</td>
                  <td>{report.resilience.branchB?.logicalRequestsFailed ?? "-"}</td>
                  <td className={deltaToneClass(report.resilience.deltas.logicalRequestsFailedDelta, true)}>
                    {formatDelta(report.resilience.deltas.logicalRequestsFailedDelta, 0)}
                  </td>
                </tr>
                <tr>
                  <th scope="row">Total Transport Attempts</th>
                  <td>{report.resilience.branchA?.totalTransportAttempts ?? "-"}</td>
                  <td>{report.resilience.branchB?.totalTransportAttempts ?? "-"}</td>
                  <td className={deltaToneClass(report.resilience.deltas.totalTransportAttemptsDelta, true)}>
                    {formatDelta(report.resilience.deltas.totalTransportAttemptsDelta, 0)}
                  </td>
                </tr>
                <tr>
                  <th scope="row">Retry Attempts Sent</th>
                  <td>{report.resilience.branchA?.retryAttemptsSent ?? "-"}</td>
                  <td>{report.resilience.branchB?.retryAttemptsSent ?? "-"}</td>
                  <td className={deltaToneClass(report.resilience.deltas.retryAttemptsSentDelta, true)}>
                    {formatDelta(report.resilience.deltas.retryAttemptsSentDelta, 0)}
                  </td>
                </tr>
                <tr>
                  <th scope="row">Attempt Amplification (x)</th>
                  <td>
                    {report.resilience.deltas.attemptAmplificationA !== null
                      ? `${report.resilience.deltas.attemptAmplificationA.toFixed(2)}x`
                      : "-"}
                  </td>
                  <td>
                    {report.resilience.deltas.attemptAmplificationB !== null
                      ? `${report.resilience.deltas.attemptAmplificationB.toFixed(2)}x`
                      : "-"}
                  </td>
                  <td className={deltaToneClass(report.resilience.deltas.attemptAmplificationDelta, true)}>
                    {formatDelta(report.resilience.deltas.attemptAmplificationDelta, 2)}
                  </td>
                </tr>
                <tr>
                  <th scope="row">Retries Suppressed by Budget</th>
                  <td>{report.resilience.branchA?.retriesSuppressedByBudget ?? "-"}</td>
                  <td>{report.resilience.branchB?.retriesSuppressedByBudget ?? "-"}</td>
                  <td>{formatDelta(report.resilience.deltas.retriesSuppressedByBudgetDelta, 0)}</td>
                </tr>
                <tr>
                  <th scope="row">Broker Accepted / Full Rejected</th>
                  <td>
                    {report.resilience.branchA
                      ? `${String(report.resilience.branchA.brokerAccepted)} / ${String(report.resilience.branchA.brokerRejectedFull)}`
                      : "-"}
                  </td>
                  <td>
                    {report.resilience.branchB
                      ? `${String(report.resilience.branchB.brokerAccepted)} / ${String(report.resilience.branchB.brokerRejectedFull)}`
                      : "-"}
                  </td>
                  <td className={deltaToneClass(report.resilience.deltas.brokerRejectedFullDelta, true)}>
                    Full {formatDelta(report.resilience.deltas.brokerRejectedFullDelta, 0)}
                  </td>
                </tr>
                <tr>
                  <th scope="row">Dead-Lettered Total</th>
                  <td>{report.resilience.branchA?.dlqMovedTotal ?? "-"}</td>
                  <td>{report.resilience.branchB?.dlqMovedTotal ?? "-"}</td>
                  <td className={deltaToneClass(report.resilience.deltas.dlqMovedTotalDelta, true)}>
                    {formatDelta(report.resilience.deltas.dlqMovedTotalDelta, 0)}
                  </td>
                </tr>
                <tr>
                  <th scope="row">Duplicate Mutations Executed</th>
                  <td>{report.resilience.branchA?.duplicateMutationsExecuted ?? "-"}</td>
                  <td>{report.resilience.branchB?.duplicateMutationsExecuted ?? "-"}</td>
                  <td className={deltaToneClass(report.resilience.deltas.duplicateMutationsExecutedDelta, true)}>
                    {formatDelta(report.resilience.deltas.duplicateMutationsExecutedDelta, 0)}
                  </td>
                </tr>
                <tr>
                  <th scope="row">Idempotent Replays Served</th>
                  <td>{report.resilience.branchA?.idempotentReplaysServed ?? "-"}</td>
                  <td>{report.resilience.branchB?.idempotentReplaysServed ?? "-"}</td>
                  <td className={deltaToneClass(report.resilience.deltas.idempotentReplaysServedDelta, false)}>
                    {formatDelta(report.resilience.deltas.idempotentReplaysServedDelta, 0)}
                  </td>
                </tr>
                <tr>
                  <th scope="row">Circuit Breaker Rejections</th>
                  <td>{report.resilience.branchA?.circuitBreakerRejections ?? "-"}</td>
                  <td>{report.resilience.branchB?.circuitBreakerRejections ?? "-"}</td>
                  <td>{formatDelta(report.resilience.deltas.circuitBreakerRejectionsDelta, 0)}</td>
                </tr>
                <tr>
                  <th scope="row">Rate Limit Rejections (429)</th>
                  <td>{report.resilience.branchA?.rateLimitRejected ?? "-"}</td>
                  <td>{report.resilience.branchB?.rateLimitRejected ?? "-"}</td>
                  <td>{formatDelta(report.resilience.deltas.rateLimitRejectedDelta, 0)}</td>
                </tr>
                <tr>
                  <th scope="row">Clock Skew Anomalies</th>
                  <td>{report.resilience.branchA?.clockSkewAnomalies ?? "-"}</td>
                  <td>{report.resilience.branchB?.clockSkewAnomalies ?? "-"}</td>
                  <td className={deltaToneClass(report.resilience.deltas.clockSkewAnomaliesDelta, true)}>
                    {formatDelta(report.resilience.deltas.clockSkewAnomaliesDelta, 0)}
                  </td>
                </tr>
                <tr>
                  <th scope="row">Disk I/O Errors</th>
                  <td>{report.resilience.branchA?.diskIoErrors ?? "-"}</td>
                  <td>{report.resilience.branchB?.diskIoErrors ?? "-"}</td>
                  <td className={deltaToneClass(report.resilience.deltas.diskIoErrorsDelta, true)}>
                    {formatDelta(report.resilience.deltas.diskIoErrorsDelta, 0)}
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </section>
      )}

      {report.consensus && (
        <section className="item-card" data-testid="compare-consensus-section">
          <h3 className="item-card-title">Consensus &amp; Safety Comparison</h3>
          <div
            tabIndex={0}
            role="region"
            aria-label="Consensus counterfactual comparison"
            className="table-wrapper"
          >
            <table className="kv-table compare-table">
              <thead>
                <tr>
                  <th scope="col">Consensus Metric</th>
                  <th scope="col">{branchNameA} (A)</th>
                  <th scope="col">{branchNameB} (B)</th>
                  <th scope="col">Delta (B - A)</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <th scope="row">Max Term Observed</th>
                  <td>{report.consensus.branchA?.maxTermObserved ?? "-"}</td>
                  <td>{report.consensus.branchB?.maxTermObserved ?? "-"}</td>
                  <td className="delta-neutral">{formatDelta(report.consensus.deltas.maxTermObservedDelta, 0)}</td>
                </tr>
                <tr>
                  <th scope="row">Elections Started</th>
                  <td>{report.consensus.branchA?.electionsStarted ?? "-"}</td>
                  <td>{report.consensus.branchB?.electionsStarted ?? "-"}</td>
                  <td className={deltaToneClass(report.consensus.deltas.electionsStartedDelta, true)}>
                    {formatDelta(report.consensus.deltas.electionsStartedDelta, 0)}
                  </td>
                </tr>
                <tr>
                  <th scope="row">Election Wins</th>
                  <td>{report.consensus.branchA?.electionWins ?? "-"}</td>
                  <td>{report.consensus.branchB?.electionWins ?? "-"}</td>
                  <td className="delta-neutral">{formatDelta(report.consensus.deltas.electionWinsDelta, 0)}</td>
                </tr>
                <tr>
                  <th scope="row">Healthy Leaders Reported</th>
                  <td>{report.consensus.branchA?.leaderCountCurrent ?? "-"}</td>
                  <td>{report.consensus.branchB?.leaderCountCurrent ?? "-"}</td>
                  <td className="delta-neutral">
                    {formatDelta(report.consensus.deltas.leaderCountCurrentDelta, 0)}
                  </td>
                </tr>
                <tr>
                  <th scope="row">Max Commit Index</th>
                  <td>{report.consensus.branchA?.maxCommitIndex ?? "-"}</td>
                  <td>{report.consensus.branchB?.maxCommitIndex ?? "-"}</td>
                  <td className={deltaToneClass(report.consensus.deltas.maxCommitIndexDelta, false)}>
                    {formatDelta(report.consensus.deltas.maxCommitIndexDelta, 0)}
                  </td>
                </tr>
                <tr>
                  <th scope="row">Max Last Applied</th>
                  <td>{report.consensus.branchA?.maxLastApplied ?? "-"}</td>
                  <td>{report.consensus.branchB?.maxLastApplied ?? "-"}</td>
                  <td className={deltaToneClass(report.consensus.deltas.maxLastAppliedDelta, false)}>
                    {formatDelta(report.consensus.deltas.maxLastAppliedDelta, 0)}
                  </td>
                </tr>
                <tr>
                  <th scope="row">Committed Entries Total</th>
                  <td>{report.consensus.branchA?.committedEntriesTotal ?? "-"}</td>
                  <td>{report.consensus.branchB?.committedEntriesTotal ?? "-"}</td>
                  <td className={deltaToneClass(report.consensus.deltas.committedEntriesTotalDelta, false)}>
                    {formatDelta(report.consensus.deltas.committedEntriesTotalDelta, 0)}
                  </td>
                </tr>
                <tr>
                  <th scope="row">Applied Client Ops Total</th>
                  <td>{report.consensus.branchA?.appliedClientOpsTotal ?? "-"}</td>
                  <td>{report.consensus.branchB?.appliedClientOpsTotal ?? "-"}</td>
                  <td className={deltaToneClass(report.consensus.deltas.appliedClientOpsTotalDelta, false)}>
                    {formatDelta(report.consensus.deltas.appliedClientOpsTotalDelta, 0)}
                  </td>
                </tr>
                <tr>
                  <th scope="row">Client Writes Admitted</th>
                  <td>{report.consensus.branchA?.clientWritesAdmitted ?? "-"}</td>
                  <td>{report.consensus.branchB?.clientWritesAdmitted ?? "-"}</td>
                  <td className="delta-neutral">
                    {formatDelta(report.consensus.deltas.clientWritesAdmittedDelta, 0)}
                  </td>
                </tr>
                <tr>
                  <th scope="row">Logged Reads Admitted</th>
                  <td>{report.consensus.branchA?.clientLoggedReadsAdmitted ?? "-"}</td>
                  <td>{report.consensus.branchB?.clientLoggedReadsAdmitted ?? "-"}</td>
                  <td className="delta-neutral">
                    {formatDelta(report.consensus.deltas.clientLoggedReadsAdmittedDelta, 0)}
                  </td>
                </tr>
                <tr>
                  <th scope="row">Stale Local Reads Served</th>
                  <td>{report.consensus.branchA?.staleLocalReadsServed ?? "-"}</td>
                  <td>{report.consensus.branchB?.staleLocalReadsServed ?? "-"}</td>
                  <td className="delta-neutral">
                    {formatDelta(report.consensus.deltas.staleLocalReadsServedDelta, 0)}
                  </td>
                </tr>
                <tr>
                  <th scope="row">Non-Leader Rejections</th>
                  <td>{report.consensus.branchA?.nonLeaderRejections ?? "-"}</td>
                  <td>{report.consensus.branchB?.nonLeaderRejections ?? "-"}</td>
                  <td className={deltaToneClass(report.consensus.deltas.nonLeaderRejectionsDelta, true)}>
                    {formatDelta(report.consensus.deltas.nonLeaderRejectionsDelta, 0)}
                  </td>
                </tr>
                <tr>
                  <th scope="row">Disk-Aborted Client Ops</th>
                  <td>{report.consensus.branchA?.diskAbortedClientOps ?? "-"}</td>
                  <td>{report.consensus.branchB?.diskAbortedClientOps ?? "-"}</td>
                  <td className={deltaToneClass(report.consensus.deltas.diskAbortedClientOpsDelta, true)}>
                    {formatDelta(report.consensus.deltas.diskAbortedClientOpsDelta, 0)}
                  </td>
                </tr>
                <tr>
                  <th scope="row">Disk I/O Errors</th>
                  <td>{report.consensus.branchA?.diskIoErrors ?? "-"}</td>
                  <td>{report.consensus.branchB?.diskIoErrors ?? "-"}</td>
                  <td className={deltaToneClass(report.consensus.deltas.diskIoErrorsDelta, true)}>
                    {formatDelta(report.consensus.deltas.diskIoErrorsDelta, 0)}
                  </td>
                </tr>
                <tr>
                  <th scope="row">Safety Invariant Violations</th>
                  <td>{report.consensus.branchA?.invariantViolationsTotal ?? "-"}</td>
                  <td>{report.consensus.branchB?.invariantViolationsTotal ?? "-"}</td>
                  <td className={deltaToneClass(report.consensus.deltas.invariantViolationsTotalDelta, true)}>
                    {formatDelta(report.consensus.deltas.invariantViolationsTotalDelta, 0)}
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </section>
      )}

      {d.componentDeltas.length > 0 && (
        <table className="kv-table compare-table" data-testid="compare-component-deltas-table">
          <thead>
            <tr>
              <th>Component</th>
              <th>Util A / B / Δ</th>
              <th>Queue Depth A / B / Δ</th>
              <th>Availability % A / B / Δ</th>
              <th>Downtime A / B / Δ (ms)</th>
            </tr>
          </thead>
          <tbody>
            {d.componentDeltas.map((cd) => (
              <tr key={cd.componentId}>
                <td>
                  <code>{cd.componentId}</code>
                </td>
                <td>
                  {cd.utilizationA !== null ? `${(cd.utilizationA * 100).toFixed(1)}%` : "-"} /{" "}
                  {cd.utilizationB !== null ? `${(cd.utilizationB * 100).toFixed(1)}%` : "-"} /{" "}
                  <span className={deltaToneClass(cd.utilizationDelta, true)}>
                    {cd.utilizationDelta !== null ? formatDelta(cd.utilizationDelta * 100, 1, " pp") : "n/a"}
                  </span>
                </td>
                <td>
                  {cd.queueDepthA ?? "-"} / {cd.queueDepthB ?? "-"} /{" "}
                  <span className={deltaToneClass(cd.queueDepthDelta, true)}>
                    {formatDelta(cd.queueDepthDelta, 0)}
                  </span>
                </td>
                <td>
                  {cd.availabilityPctA !== null ? `${(cd.availabilityPctA * 100).toFixed(1)}%` : "-"} /{" "}
                  {cd.availabilityPctB !== null ? `${(cd.availabilityPctB * 100).toFixed(1)}%` : "-"} /{" "}
                  <span className={deltaToneClass(cd.availabilityPctDelta, false)}>
                    {formatDelta(cd.availabilityPctDelta !== null ? cd.availabilityPctDelta * 100 : null, 1, " pp")}
                  </span>
                </td>
                <td>
                  {cd.downtimeMsA.toFixed(1)} / {cd.downtimeMsB.toFixed(1)} /{" "}
                  <span className={deltaToneClass(cd.downtimeMsDelta, true)}>
                    {formatDelta(cd.downtimeMsDelta, 1, " ms")}
                  </span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      {d.failureReasons.length > 0 && (
        <table className="kv-table compare-table" data-testid="compare-failure-reasons-table">
          <thead>
            <tr>
              <th>Failure Reason</th>
              <th>A</th>
              <th>B</th>
              <th>Delta</th>
            </tr>
          </thead>
          <tbody>
            {d.failureReasons.map((fr) => (
              <tr key={fr.reason}>
                <td>
                  <code>{fr.reason}</code>
                </td>
                <td>{fr.countA}</td>
                <td>{fr.countB}</td>
                <td className={deltaToneClass(fr.delta, true)}>{formatDelta(fr.delta, 0)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

export function BranchCompareTab() {
  const branches = useStudioStore((s) => s.branches);
  const activeBranchId = useStudioStore((s) => s.activeBranchId);
  const comparisonBranchAId = useStudioStore((s) => s.comparisonBranchAId);
  const comparisonBranchBId = useStudioStore((s) => s.comparisonBranchBId);
  const comparisonWindowMode = useStudioStore((s) => s.comparisonWindowMode);
  const comparisonReport = useStudioStore((s) => s.comparisonReport);
  const comparisonProgress = useStudioStore((s) => s.comparisonProgress);
  const comparisonLoading = useStudioStore((s) => s.comparisonLoading);
  const setComparisonBranchIds = useStudioStore((s) => s.setComparisonBranchIds);
  const setComparisonWindowMode = useStudioStore((s) => s.setComparisonWindowMode);
  const runBranchComparison = useStudioStore((s) => s.runBranchComparison);

  const defaultBranchAId = comparisonBranchAId || branches[0]?.branchId || activeBranchId;
  const defaultBranchBId =
    comparisonBranchBId ??
    branches.find((b) => b.branchId !== defaultBranchAId)?.branchId ??
    null;

  useEffect(() => {
    if (
      branches.length > 0 &&
      (comparisonBranchAId !== defaultBranchAId || comparisonBranchBId !== defaultBranchBId)
    ) {
      setComparisonBranchIds(defaultBranchAId, defaultBranchBId);
    }
  }, [
    branches.length,
    comparisonBranchAId,
    comparisonBranchBId,
    defaultBranchAId,
    defaultBranchBId,
    setComparisonBranchIds
  ]);

  const canCompare =
    branches.length >= 2 &&
    defaultBranchAId.length > 0 &&
    defaultBranchBId !== null &&
    defaultBranchBId.length > 0 &&
    defaultBranchAId !== defaultBranchBId &&
    !comparisonLoading;

  return (
    <div className="compare-tab-root" data-testid="branch-compare-tab">
      <div className="compare-controls">
        <label className="compare-select-label">
          <span>Branch A</span>
          <select
            className="select-field"
            value={defaultBranchAId}
            onChange={(e) => setComparisonBranchIds(e.target.value, defaultBranchBId)}
            disabled={comparisonLoading || branches.length === 0}
            data-testid="compare-branch-a"
          >
            {branches.map((branch) => (
              <option key={branch.branchId} value={branch.branchId}>
                {branch.name} ({branch.status})
              </option>
            ))}
          </select>
        </label>

        <label className="compare-select-label">
          <span>Branch B</span>
          <select
            className="select-field"
            value={defaultBranchBId ?? ""}
            onChange={(e) => setComparisonBranchIds(defaultBranchAId, e.target.value || null)}
            disabled={comparisonLoading || branches.length < 2}
            data-testid="compare-branch-b"
          >
            {branches.length < 2 && <option value="">No fork available</option>}
            {branches.map((branch) => (
              <option key={branch.branchId} value={branch.branchId}>
                {branch.name} ({branch.status})
              </option>
            ))}
          </select>
        </label>

        <label className="compare-select-label">
          <span>Window</span>
          <select
            className="select-field"
            value={comparisonWindowMode}
            onChange={(e) =>
              setComparisonWindowMode(e.target.value as ComparisonObservationWindow)
            }
            disabled={comparisonLoading}
            data-testid="compare-window-mode"
          >
            <option value="SHARED_HORIZON">SHARED_HORIZON (Normalized)</option>
            <option value="FULL_RUN">FULL_RUN (Full Timeline)</option>
          </select>
        </label>

        <button
          type="button"
          className="btn btn-sm btn-primary"
          disabled={!canCompare}
          onClick={() => {
            void runBranchComparison();
          }}
          data-testid="run-branch-compare-btn"
        >
          {comparisonLoading ? "Comparing…" : "Compare Branches"}
        </button>

        {comparisonProgress !== null && comparisonLoading && (
          <span className="item-card-meta mono" data-testid="compare-progress">
            {Math.round(comparisonProgress * 100)}%
          </span>
        )}
      </div>

      {branches.length < 2 ? (
        <div className="pad-12 item-card-meta" data-testid="compare-empty-state">
          Create a fork from any checkpoint (via <strong>Checkpoint</strong> + <strong>Fork &amp; Mutate</strong>)
          and run both branches to compare trajectories side by side.
        </div>
      ) : comparisonReport ? (
        <ComparisonReportView report={comparisonReport} branches={branches} />
      ) : (
        <div className="pad-12 item-card-meta" data-testid="compare-ready-prompt">
          Select two distinct branches above and click <strong>Compare Branches</strong> to compute deterministic
          deltas, overlay charts, and first trace divergence.
        </div>
      )}
    </div>
  );
}
