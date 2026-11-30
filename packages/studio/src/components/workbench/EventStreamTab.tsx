import { useMemo, useRef } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import type { TraceEvent } from "@paradox/trace";
import { useStudioStore } from "../../state/studio-store.js";
import { formatSimTimeMs } from "../../state/topology-templates.js";

export function EventStreamTab() {
  const traceEvents = useStudioStore((s) => s.traceEvents);
  const traceTruncated = useStudioStore((s) => s.traceTruncated);
  const traceEvictedCount = useStudioStore((s) => s.traceEvictedCount);
  const traceFilter = useStudioStore((s) => s.traceFilter);
  const selectedTraceId = useStudioStore((s) => s.selectedTraceId);
  const draftExperiment = useStudioStore((s) => s.draftExperiment);

  const setTraceFilter = useStudioStore((s) => s.setTraceFilter);
  const clearTraceFilter = useStudioStore((s) => s.clearTraceFilter);
  const selectTraceEvent = useStudioStore((s) => s.selectTraceEvent);

  const scrollContainerRef = useRef<HTMLDivElement>(null);

  const availableTypes = useMemo(() => {
    const types = new Set<string>();
    for (const ev of traceEvents) {
      types.add(ev.type);
    }
    return [...types].sort();
  }, [traceEvents]);

  const filteredEvents: readonly TraceEvent[] = useMemo(() => {
    const q = traceFilter.searchText?.trim().toLowerCase() ?? "";
    const filterType = traceFilter.types?.[0];
    const filterComponent = traceFilter.componentId;
    const filterRequest = traceFilter.requestId?.trim();
    const failuresOnly = Boolean(traceFilter.failuresOnly);

    return traceEvents.filter((ev) => {
      if (filterType && ev.type !== filterType) return false;
      if (filterComponent && ev.componentId !== filterComponent && ev.targetId !== filterComponent) {
        return false;
      }
      if (filterRequest && (!ev.requestId || !ev.requestId.includes(filterRequest))) {
        return false;
      }
      if (failuresOnly && ev.failureReason === undefined) return false;
      if (q.length > 0) {
        const hay = `${ev.traceId} ${ev.eventId} ${ev.type} ${ev.componentId} ${ev.targetId ?? ""} ${ev.requestId ?? ""} ${ev.failureReason ?? ""}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [traceEvents, traceFilter]);

  // eslint-disable-next-line react-hooks/incompatible-library
  const rowVirtualizer = useVirtualizer({
    count: filteredEvents.length,
    getScrollElement: () => scrollContainerRef.current,
    estimateSize: () => 28,
    overscan: 12
  });

  return (
    <div className="workbench-body">
      <search className="filter-toolbar">
        <label htmlFor="trace-search-input" className="visually-hidden">
          Search trace events
        </label>
        <input
          id="trace-search-input"
          type="search"
          className="input-field"
          placeholder="Search type, ID, request, failure..."
          value={traceFilter.searchText ?? ""}
          onChange={(e) => {
            setTraceFilter({ searchText: e.target.value });
          }}
        />

        <label htmlFor="trace-type-select" className="visually-hidden">
          Filter by event type
        </label>
        <select
          id="trace-type-select"
          className="select-field mono"
          value={traceFilter.types?.[0] ?? ""}
          onChange={(e) => {
            const val = e.target.value;
            setTraceFilter({ types: val ? [val] : [] });
          }}
        >
          <option value="">All event types</option>
          {availableTypes.map((t) => (
            <option key={t} value={t}>
              {t}
            </option>
          ))}
        </select>

        <label htmlFor="trace-component-select" className="visually-hidden">
          Filter by component
        </label>
        <select
          id="trace-component-select"
          className="select-field mono"
          value={traceFilter.componentId ?? ""}
          onChange={(e) => {
            setTraceFilter({ componentId: e.target.value });
          }}
        >
          <option value="">All components</option>
          {draftExperiment.nodes.map((n) => (
            <option key={n.id} value={n.id}>
              {n.id}
            </option>
          ))}
          {draftExperiment.links.map((l) => (
            <option key={l.id} value={l.id}>
              {l.id}
            </option>
          ))}
        </select>

        <label className="checkbox-row">
          <input
            type="checkbox"
            checked={Boolean(traceFilter.failuresOnly)}
            onChange={(e) => {
              setTraceFilter({ failuresOnly: e.target.checked });
            }}
          />
          Failures only
        </label>

        <button type="button" className="btn btn-sm" onClick={clearTraceFilter}>
          Clear Filters
        </button>

        <span className="item-card-meta mono" style={{ marginLeft: "auto" }}>
          Showing {filteredEvents.length} / {traceEvents.length}
          {traceTruncated ? ` (Ring buffer evicted ${String(traceEvictedCount)})` : ""}
        </span>
      </search>

      <div ref={scrollContainerRef} className="virtual-scroll-container" role="region" aria-label="Trace event list">
        {filteredEvents.length === 0 ? (
          <p className="item-card-meta" style={{ padding: "12px" }}>
            {traceEvents.length === 0
              ? "No trace events recorded yet. Press Run or Step to inspect deterministic execution events."
              : "No trace events match current filters."}
          </p>
        ) : (
          <div style={{ height: `${String(rowVirtualizer.getTotalSize())}px`, position: "relative", width: "100%" }}>
            {rowVirtualizer.getVirtualItems().map((virtualRow) => {
              const ev = filteredEvents[virtualRow.index];
              if (!ev) return null;
              const isSelected = selectedTraceId === ev.traceId;
              let cls = "trace-row mono";
              if (isSelected) cls += " trace-row-selected";
              if (ev.failureReason) cls += " trace-row-failure";

              return (
                <button
                  key={ev.traceId}
                  type="button"
                  className={cls}
                  style={{
                    height: `${String(virtualRow.size)}px`,
                    transform: `translateY(${String(virtualRow.start)}px)`
                  }}
                  onClick={() => {
                    void selectTraceEvent(ev.traceId, true);
                  }}
                >
                  <span>{ev.traceId}</span>
                  <span>{formatSimTimeMs(ev.virtualTimeUs)}</span>
                  <span>{ev.type}</span>
                  <span>{ev.componentId}</span>
                  <span>{ev.requestId ?? "-"}</span>
                  <span>{ev.failureReason ? `FAIL: ${ev.failureReason}` : ev.targetId ? `→ ${ev.targetId}` : ""}</span>
                </button>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
