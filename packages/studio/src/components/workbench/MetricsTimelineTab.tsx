import type { SimTimeUs } from "@paradox/core";
import { METRIC_DEFINITIONS } from "@paradox/metrics";
import { useStudioStore } from "../../state/studio-store.js";
import type { CheckpointSummary, FaultTimelineMarker } from "../../types/worker-protocol.js";

interface SeriesConfig<TPoint> {
  readonly label: string;
  readonly color: string;
  readonly accessor: (pt: TPoint) => number | null;
}

const CHART_WIDTH = 340;
const CHART_HEIGHT = 110;
const PAD_X = 8;
const PAD_Y = 10;

function toSvgPolyline<TPoint extends { readonly timestampUs: SimTimeUs }>(
  points: readonly TPoint[],
  accessor: (pt: TPoint) => number | null,
  minTimeUs: number,
  timeSpanUs: number,
  maxVal: number
): string {
  const coords: string[] = [];
  const plotW = CHART_WIDTH - PAD_X * 2;
  const plotH = CHART_HEIGHT - PAD_Y * 2;

  for (const pt of points) {
    const val = accessor(pt);
    if (val === null || !Number.isFinite(val)) continue;
    const xRatio = timeSpanUs > 0 ? (pt.timestampUs - minTimeUs) / timeSpanUs : 0;
    const yRatio = maxVal > 0 ? Math.min(1, Math.max(0, val / maxVal)) : 0;
    const x = PAD_X + xRatio * plotW;
    const y = PAD_Y + (1 - yRatio) * plotH;
    coords.push(`${x.toFixed(1)},${y.toFixed(1)}`);
  }

  return coords.join(" ");
}

function SvgMetricChart<TPoint extends { readonly timestampUs: SimTimeUs }>(props: {
  readonly title: string;
  readonly unit: string;
  readonly points: readonly TPoint[];
  readonly faultMarkers: readonly FaultTimelineMarker[];
  readonly checkpointMarkers: readonly CheckpointSummary[];
  readonly series: readonly SeriesConfig<TPoint>[];
  readonly fixedMax?: number;
}) {
  const { title, unit, points, faultMarkers, checkpointMarkers, series, fixedMax } = props;

  if (points.length === 0) {
    return (
      <figure className="chart-card">
        <figcaption className="panel-heading">
          <span>{title}</span>
          <span className="mono">{unit}</span>
        </figcaption>
        <p className="item-card-meta">Waiting for telemetry samples...</p>
      </figure>
    );
  }

  const minTimeUs = points[0]!.timestampUs;
  const maxTimeUs = Math.max(minTimeUs + 1, points[points.length - 1]!.timestampUs);
  const timeSpanUs = maxTimeUs - minTimeUs;

  let maxObserved = 0;
  for (const s of series) {
    for (const pt of points) {
      const v = s.accessor(pt);
      if (v !== null && Number.isFinite(v) && v > maxObserved) {
        maxObserved = v;
      }
    }
  }
  const yMax = fixedMax ?? (maxObserved > 0 ? maxObserved * 1.15 : 1);
  const plotW = CHART_WIDTH - PAD_X * 2;

  return (
    <figure className="chart-card">
      <figcaption className="panel-heading">
        <span>{title}</span>
        <span className="mono">
          max {yMax.toFixed(1)} {unit}
        </span>
      </figcaption>

      <svg
        role="img"
        aria-label={`${title} time series chart (${unit})`}
        viewBox={`0 0 ${String(CHART_WIDTH)} ${String(CHART_HEIGHT)}`}
        className="chart-svg"
      >
        <title>{title}</title>
        <line x1={PAD_X} y1={CHART_HEIGHT - PAD_Y} x2={CHART_WIDTH - PAD_X} y2={CHART_HEIGHT - PAD_Y} stroke="#262d38" strokeWidth={1} />
        <line x1={PAD_X} y1={PAD_Y} x2={CHART_WIDTH - PAD_X} y2={PAD_Y} stroke="#1d222b" strokeDasharray="3 3" strokeWidth={1} />

        {faultMarkers.map((marker) => {
          if (marker.timestampUs < minTimeUs || marker.timestampUs > maxTimeUs) return null;
          const x = PAD_X + ((marker.timestampUs - minTimeUs) / timeSpanUs) * plotW;
          return (
            <line
              key={marker.id}
              x1={x}
              y1={PAD_Y}
              x2={x}
              y2={CHART_HEIGHT - PAD_Y}
              stroke="#f59e0b"
              strokeWidth={1}
              strokeDasharray="3 2"
            />
          );
        })}

        {checkpointMarkers.map((ckpt) => {
          if (ckpt.virtualTimeUs < minTimeUs || ckpt.virtualTimeUs > maxTimeUs) return null;
          const x = PAD_X + ((ckpt.virtualTimeUs - minTimeUs) / timeSpanUs) * plotW;
          const strokeColor = ckpt.kind === "AUTO" ? "#94a3b8" : "#38bdf8";
          return (
            <line
              key={ckpt.checkpointId}
              x1={x}
              y1={PAD_Y}
              x2={x}
              y2={CHART_HEIGHT - PAD_Y}
              stroke={strokeColor}
              strokeWidth={1}
              strokeDasharray="1.5 2"
            >
              <title>
                {ckpt.kind}: {ckpt.label} @ {(ckpt.virtualTimeUs / 1000).toFixed(2)} ms
              </title>
            </line>
          );
        })}

        {series.map((s) => {
          const pts = toSvgPolyline(points, s.accessor, minTimeUs, timeSpanUs, yMax);
          if (!pts) return null;
          return <polyline key={s.label} fill="none" stroke={s.color} strokeWidth={1.75} points={pts} />;
        })}
      </svg>

      <div className="item-actions mono mt-6">
        {series.map((s) => {
          const lastVal = s.accessor(points[points.length - 1]!);
          return (
            <span key={s.label} style={{ color: s.color }}>
              {s.label}: {lastVal !== null ? lastVal.toFixed(1) : "-"}
            </span>
          );
        })}
      </div>
    </figure>
  );
}

export function MetricsTimelineTab() {
  const metrics = useStudioStore((s) => s.metrics);
  const replicationSummary = useStudioStore((s) => s.replicationSummary);
  const replicationTimeSeries = useStudioStore((s) => s.replicationTimeSeries);
  const resilienceSummary = useStudioStore((s) => s.resilienceSummary);
  const resilienceTimeSeries = useStudioStore((s) => s.resilienceTimeSeries);
  const consensusSummary = useStudioStore((s) => s.consensusSummary);
  const consensusTimeSeries = useStudioStore((s) => s.consensusTimeSeries);
  const faultMarkers = useStudioStore((s) => s.faultMarkers);
  const checkpoints = useStudioStore((s) => s.checkpoints);
  const activeBranchId = useStudioStore((s) => s.activeBranchId);

  const branchCheckpoints = checkpoints.filter((c) => c.branchId === activeBranchId);
  const points = metrics?.timeSeries ?? [];
  const showReplicationCharts = replicationSummary !== null || replicationTimeSeries.length > 0;
  const showResilienceCharts = resilienceSummary !== null || resilienceTimeSeries.length > 0;
  const showConsensusCharts = consensusSummary !== null || consensusTimeSeries.length > 0;

  return (
    <div className="charts-scroll">
      <div className="chart-disclaimer">
        <span>
          Simulated values — not measurements of real production infrastructure. Markers: amber dashed = faults,
          cyan dotted = checkpoints ({branchCheckpoints.length}).
        </span>
        {metrics?.completedLatency.sampleTruncated && (
          <span className="badge badge-warn">
            Latency sample cap reached (full-run p50/p95/p99 unavailable)
          </span>
        )}
      </div>

      <div className="charts-grid">
        <SvgMetricChart
          title="Throughput"
          unit="req/s"
          points={points}
          faultMarkers={faultMarkers}
          checkpointMarkers={branchCheckpoints}
          series={[
            { label: "Completed RPS", color: "#38bdf8", accessor: (p) => p.completedRps },
            { label: "Failed RPS", color: "#ef4444", accessor: (p) => p.failedRps }
          ]}
        />

        <SvgMetricChart
          title="Request Latency"
          unit="ms"
          points={points}
          faultMarkers={faultMarkers}
          checkpointMarkers={branchCheckpoints}
          series={[
            { label: "p50", color: "#22c55e", accessor: (p) => p.p50Ms },
            { label: "p95", color: "#f59e0b", accessor: (p) => p.p95Ms }
          ]}
        />

        <SvgMetricChart
          title="Total Queue Depth"
          unit="reqs"
          points={points}
          faultMarkers={faultMarkers}
          checkpointMarkers={branchCheckpoints}
          series={[{ label: "Queued", color: "#38bdf8", accessor: (p) => p.totalQueueDepth }]}
        />

        <SvgMetricChart
          title="Avg Utilization"
          unit="%"
          points={points}
          faultMarkers={faultMarkers}
          checkpointMarkers={branchCheckpoints}
          fixedMax={100}
          series={[{ label: "Utilization %", color: "#22c55e", accessor: (p) => p.avgUtilization * 100 }]}
        />

        {showReplicationCharts && (
          <>
            <SvgMetricChart
              title="Replication Lag (Max)"
              unit="ops"
              points={replicationTimeSeries}
              faultMarkers={faultMarkers}
              checkpointMarkers={branchCheckpoints}
              series={[{ label: "Max Lag Ops", color: "#c084fc", accessor: (p) => p.maxLagEntries }]}
            />

            <SvgMetricChart
              title="Consistency & Ack Loss"
              unit="count"
              points={replicationTimeSeries}
              faultMarkers={faultMarkers}
              checkpointMarkers={branchCheckpoints}
              series={[
                { label: "Enforced Violations", color: "#ef4444", accessor: (p) => p.totalViolations },
                { label: "Expected Stale", color: "#f59e0b", accessor: (p) => p.expectedStaleReads },
                { label: "Acked Lost", color: "#f43f5e", accessor: (p) => p.ackedWritesLost }
              ]}
            />
          </>
        )}

        {showResilienceCharts && (
          <>
            <SvgMetricChart
              title="Transport Attempts & Retries"
              unit="count"
              points={resilienceTimeSeries}
              faultMarkers={faultMarkers}
              checkpointMarkers={branchCheckpoints}
              series={[
                {
                  label: "Total Attempts",
                  color: "#38bdf8",
                  accessor: (p) => p.totalTransportAttempts
                },
                {
                  label: "Retry Attempts",
                  color: "#f59e0b",
                  accessor: (p) => p.retryAttemptsSent
                }
              ]}
            />

            <SvgMetricChart
              title="Resilience Drops & Queue Depth"
              unit="count"
              points={resilienceTimeSeries}
              faultMarkers={faultMarkers}
              checkpointMarkers={branchCheckpoints}
              series={[
                { label: "Queue Depth", color: "#818cf8", accessor: (p) => p.queueDepthTotal },
                { label: "DLQ Moved", color: "#f43f5e", accessor: (p) => p.dlqMovedTotal },
                { label: "RL 429", color: "#fb923c", accessor: (p) => p.rateLimitRejected },
                { label: "CB Rej", color: "#ef4444", accessor: (p) => p.circuitBreakerRejections }
              ]}
            />

            <SvgMetricChart
              title="Clock & Disk Fault Signals"
              unit="count"
              points={resilienceTimeSeries}
              faultMarkers={faultMarkers}
              checkpointMarkers={branchCheckpoints}
              series={[
                {
                  label: "Skew Anomalies",
                  color: "#facc15",
                  accessor: (p) => p.clockSkewAnomalies
                },
                {
                  label: "Disk IO Errors",
                  color: "#fb7185",
                  accessor: (p) => p.diskIoErrors
                }
              ]}
            />
          </>
        )}

        {showConsensusCharts && (
          <>
            <SvgMetricChart
              title="Consensus Term & Elections"
              unit="count"
              points={consensusTimeSeries}
              faultMarkers={faultMarkers}
              checkpointMarkers={branchCheckpoints}
              series={[
                { label: "Max Term", color: "#f59e0b", accessor: (p) => p.maxTermObserved },
                { label: "Elections Started", color: "#fb7185", accessor: (p) => p.electionsStarted },
                { label: "Election Wins", color: "#22c55e", accessor: (p) => p.electionWins }
              ]}
            />

            <SvgMetricChart
              title="Raft Log Commit vs Applied"
              unit="index"
              points={consensusTimeSeries}
              faultMarkers={faultMarkers}
              checkpointMarkers={branchCheckpoints}
              series={[
                { label: "Max CommitIdx", color: "#38bdf8", accessor: (p) => p.maxCommitIndex },
                { label: "Max Applied", color: "#22c55e", accessor: (p) => p.maxLastApplied },
                { label: "Leaders", color: "#c084fc", accessor: (p) => p.leaderCountCurrent }
              ]}
            />
          </>
        )}
      </div>

      <details className="mt-10">
        <summary className="form-label summary-pointer">
          Metric Definitions & Accounting Policy
        </summary>
        <table className="kv-table mt-6">
          <thead>
            <tr>
              <th scope="col">Metric</th>
              <th scope="col">Unit & Window</th>
              <th scope="col">Incomplete Request Policy</th>
            </tr>
          </thead>
          <tbody>
            {METRIC_DEFINITIONS.map((def) => (
              <tr key={def.id}>
                <td>{def.name}</td>
                <td className="mono">
                  {def.unit} · {def.windowDescription}
                </td>
                <td>{def.incompleteRequestPolicy}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </details>
    </div>
  );
}
