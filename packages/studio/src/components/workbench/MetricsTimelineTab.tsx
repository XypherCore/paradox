import { METRIC_DEFINITIONS, type TimeSeriesPoint } from "@paradox/metrics";
import { useStudioStore } from "../../state/studio-store.js";
import type { FaultTimelineMarker } from "../../types/worker-protocol.js";

interface SeriesConfig {
  readonly label: string;
  readonly color: string;
  readonly accessor: (pt: TimeSeriesPoint) => number | null;
}

const CHART_WIDTH = 340;
const CHART_HEIGHT = 110;
const PAD_X = 8;
const PAD_Y = 10;

function toSvgPolyline(
  points: readonly TimeSeriesPoint[],
  accessor: (pt: TimeSeriesPoint) => number | null,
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

function SvgMetricChart(props: {
  readonly title: string;
  readonly unit: string;
  readonly points: readonly TimeSeriesPoint[];
  readonly faultMarkers: readonly FaultTimelineMarker[];
  readonly series: readonly SeriesConfig[];
  readonly fixedMax?: number;
}) {
  const { title, unit, points, faultMarkers, series, fixedMax } = props;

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
        style={{ width: "100%", height: "96px", display: "block", backgroundColor: "var(--bg-input)", borderRadius: "4px" }}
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

        {series.map((s) => {
          const pts = toSvgPolyline(points, s.accessor, minTimeUs, timeSpanUs, yMax);
          if (!pts) return null;
          return <polyline key={s.label} fill="none" stroke={s.color} strokeWidth={1.75} points={pts} />;
        })}
      </svg>

      <div className="item-actions mono" style={{ marginTop: "4px", fontSize: "10px" }}>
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
  const faultMarkers = useStudioStore((s) => s.faultMarkers);

  const points = metrics?.timeSeries ?? [];

  return (
    <div className="charts-scroll">
      <div className="chart-disclaimer">
        <span>Simulated values — not measurements of real production infrastructure.</span>
        {metrics?.completedLatency.sampleTruncated && (
          <span className="badge badge-warn">
            Latency sample cap reached (p50/p95/p99 over bounded window)
          </span>
        )}
      </div>

      <div className="charts-grid">
        <SvgMetricChart
          title="Throughput"
          unit="req/s"
          points={points}
          faultMarkers={faultMarkers}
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
          series={[{ label: "Queued", color: "#38bdf8", accessor: (p) => p.totalQueueDepth }]}
        />

        <SvgMetricChart
          title="Avg Utilization"
          unit="%"
          points={points}
          faultMarkers={faultMarkers}
          fixedMax={100}
          series={[{ label: "Utilization %", color: "#22c55e", accessor: (p) => p.avgUtilization * 100 }]}
        />
      </div>

      <details style={{ marginTop: "10px" }}>
        <summary className="form-label" style={{ cursor: "pointer" }}>
          Metric Definitions & Accounting Policy
        </summary>
        <table className="kv-table" style={{ marginTop: "6px" }}>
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
