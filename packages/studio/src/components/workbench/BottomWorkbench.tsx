import { useStudioStore, type BottomWorkbenchTab } from "../../state/studio-store.js";
import { BranchCompareTab } from "./BranchCompareTab.js";
import { CausalTraceTab } from "./CausalTraceTab.js";
import { EventStreamTab } from "./EventStreamTab.js";
import { MetricsTimelineTab } from "./MetricsTimelineTab.js";

const WORKBENCH_TABS: readonly { readonly id: BottomWorkbenchTab; readonly label: string }[] = [
  { id: "events", label: "Event Stream" },
  { id: "causal", label: "Causal Trace & State Diff" },
  { id: "metrics", label: "Metrics & Timeline" },
  { id: "compare", label: "Branch Compare" }
] as const;

export function BottomWorkbench() {
  const bottomTab = useStudioStore((s) => s.bottomTab);
  const setBottomTab = useStudioStore((s) => s.setBottomTab);
  const traceTotalSize = useStudioStore((s) => s.traceTotalSize);
  const metrics = useStudioStore((s) => s.metrics);

  return (
    <section className="zone-workbench" aria-label="Telemetry and Trace Workbench">
      <div className="workbench-header">
        <div className="workbench-tabs" role="tablist" aria-label="Workbench views">
          {WORKBENCH_TABS.map((tab) => (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={bottomTab === tab.id}
              className={bottomTab === tab.id ? "workbench-tab workbench-tab-active" : "workbench-tab"}
              onClick={() => {
                setBottomTab(tab.id);
              }}
            >
              {tab.label}
              {tab.id === "events" ? ` (${String(traceTotalSize)})` : ""}
            </button>
          ))}
        </div>

        {metrics && (
          <div className="topbar-group mono workbench-stats">
            <span>gen:{metrics.generatedRequests}</span>
            <span className="text-healthy">ok:{metrics.completedRequests}</span>
            <span className={metrics.failedRequests > 0 ? "text-error-soft" : "text-secondary"}>
              fail:{metrics.failedRequests}
            </span>
            <span>pend:{metrics.pendingRequests}</span>
          </div>
        )}
      </div>

      {bottomTab === "events" && <EventStreamTab />}
      {bottomTab === "causal" && <CausalTraceTab />}
      {bottomTab === "metrics" && <MetricsTimelineTab />}
      {bottomTab === "compare" && <BranchCompareTab />}
    </section>
  );
}
