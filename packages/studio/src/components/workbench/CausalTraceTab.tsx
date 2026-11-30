import { useStudioStore } from "../../state/studio-store.js";
import { formatSimTimeMs } from "../../state/topology-templates.js";

function formatJson(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

export function CausalTraceTab() {
  const causalChain = useStudioStore((s) => s.causalChain);
  const selectTraceEvent = useStudioStore((s) => s.selectTraceEvent);

  const { targetEvent, ancestors, descendants, loading } = causalChain;

  if (!targetEvent) {
    return (
      <div className="workbench-body" style={{ padding: "12px" }}>
        <p className="item-card-meta">
          Select any event in the Event Stream tab to inspect its causal ancestor chain, downstream descendants,
          and deterministic state diff.
        </p>
      </div>
    );
  }

  return (
    <div className="causal-grid">
      <div className="causal-col">
        <h3 className="panel-heading">
          <span>Causal Ancestors (Root → Parent)</span>
          <span className="mono">{ancestors.length}</span>
        </h3>
        {ancestors.length === 0 ? (
          <p className="item-card-meta">Root event (no causal parent).</p>
        ) : (
          <ul className="list-stack">
            {ancestors.map((ev) => (
              <li key={ev.traceId}>
                <button
                  type="button"
                  className="item-card"
                  style={{ width: "100%", textAlign: "left", cursor: "pointer" }}
                  onClick={() => {
                    void selectTraceEvent(ev.traceId, false);
                  }}
                >
                  <div className="item-card-header mono">
                    <span className="badge">{ev.traceId}</span>
                    <span className="item-card-meta">{formatSimTimeMs(ev.virtualTimeUs)}</span>
                  </div>
                  <p className="item-card-title mono">{ev.type}</p>
                  <p className="item-card-meta mono">
                    {ev.componentId}
                    {ev.failureReason ? ` · ${ev.failureReason}` : ""}
                  </p>
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className="causal-col">
        <h3 className="panel-heading">
          <span>Selected Event & State Diff</span>
          <span className="mono">{loading ? "Loading..." : targetEvent.traceId}</span>
        </h3>

        <table className="kv-table mono" style={{ marginBottom: "8px" }}>
          <tbody>
            <tr>
              <th scope="row">Type</th>
              <td>{targetEvent.type}</td>
            </tr>
            <tr>
              <th scope="row">Event ID / Seq</th>
              <td>
                {targetEvent.eventId} (seq {targetEvent.seq})
              </td>
            </tr>
            <tr>
              <th scope="row">Virtual Time</th>
              <td>{formatSimTimeMs(targetEvent.virtualTimeUs)}</td>
            </tr>
            <tr>
              <th scope="row">Component</th>
              <td>
                {targetEvent.componentId}
                {targetEvent.targetId ? ` → ${targetEvent.targetId}` : ""}
              </td>
            </tr>
            {targetEvent.requestId && (
              <tr>
                <th scope="row">Request ID</th>
                <td>{targetEvent.requestId}</td>
              </tr>
            )}
            {targetEvent.failureReason && (
              <tr>
                <th scope="row">Failure Reason</th>
                <td style={{ color: "#fca5a5" }}>{targetEvent.failureReason}</td>
              </tr>
            )}
          </tbody>
        </table>

        {targetEvent.stateBefore !== undefined && (
          <figure style={{ margin: "0 0 8px 0" }}>
            <figcaption id="state-before-cap" className="form-label">
              stateBefore
            </figcaption>
            <pre role="region" aria-labelledby="state-before-cap" tabIndex={0} className="json-code-block">
              <code>{formatJson(targetEvent.stateBefore)}</code>
            </pre>
          </figure>
        )}

        {targetEvent.stateAfter !== undefined && (
          <figure style={{ margin: "0 0 8px 0" }}>
            <figcaption id="state-after-cap" className="form-label">
              stateAfter
            </figcaption>
            <pre role="region" aria-labelledby="state-after-cap" tabIndex={0} className="json-code-block">
              <code>{formatJson(targetEvent.stateAfter)}</code>
            </pre>
          </figure>
        )}

        {targetEvent.details && (
          <figure style={{ margin: 0 }}>
            <figcaption id="state-details-cap" className="form-label">
              details
            </figcaption>
            <pre role="region" aria-labelledby="state-details-cap" tabIndex={0} className="json-code-block">
              <code>{formatJson(targetEvent.details)}</code>
            </pre>
          </figure>
        )}
      </div>

      <div className="causal-col">
        <h3 className="panel-heading">
          <span>Downstream Descendants</span>
          <span className="mono">{descendants.length}</span>
        </h3>
        {descendants.length === 0 ? (
          <p className="item-card-meta">No causal children recorded under this event.</p>
        ) : (
          <ul className="list-stack">
            {descendants.map((ev) => (
              <li key={ev.traceId}>
                <button
                  type="button"
                  className="item-card"
                  style={{ width: "100%", textAlign: "left", cursor: "pointer" }}
                  onClick={() => {
                    void selectTraceEvent(ev.traceId, false);
                  }}
                >
                  <div className="item-card-header mono">
                    <span className="badge">{ev.traceId}</span>
                    <span className="item-card-meta">{formatSimTimeMs(ev.virtualTimeUs)}</span>
                  </div>
                  <p className="item-card-title mono">{ev.type}</p>
                  <p className="item-card-meta mono">
                    {ev.componentId}
                    {ev.failureReason ? ` · ${ev.failureReason}` : ""}
                  </p>
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
