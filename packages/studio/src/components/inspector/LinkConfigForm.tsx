import type { ExperimentLink, LinkDirectionConfig } from "@paradox/schema";
import { useStudioStore } from "../../state/studio-store.js";

interface LinkConfigFormProps {
  readonly link: ExperimentLink;
  readonly disabled: boolean;
}

function parseFiniteMin(raw: string, fallback: number, min: number, max?: number): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n < min) return fallback;
  if (max !== undefined && n > max) return max;
  return n;
}

function DirectionEditor(props: {
  readonly title: string;
  readonly idPrefix: string;
  readonly config: LinkDirectionConfig;
  readonly disabled: boolean;
  readonly onChange: (next: LinkDirectionConfig) => void;
}) {
  const { title, idPrefix, config, disabled, onChange } = props;

  return (
    <fieldset style={{ border: "1px solid var(--border-subtle)", borderRadius: "4px", padding: "8px" }}>
      <legend className="form-label">{title}</legend>

      <div className="form-row-2col">
        <div className="form-row">
          <label htmlFor={`${idPrefix}-lat`} className="form-label">
            Latency (ms)
          </label>
          <input
            id={`${idPrefix}-lat`}
            type="number"
            min={0}
            className="input-field mono"
            disabled={disabled}
            value={config.baseLatencyMs}
            onChange={(e) => {
              onChange({
                ...config,
                baseLatencyMs: parseFiniteMin(e.target.value, config.baseLatencyMs, 0)
              });
            }}
          />
        </div>

        <div className="form-row">
          <label htmlFor={`${idPrefix}-jit`} className="form-label">
            Jitter (ms)
          </label>
          <input
            id={`${idPrefix}-jit`}
            type="number"
            min={0}
            className="input-field mono"
            disabled={disabled}
            value={config.jitterMs}
            onChange={(e) => {
              onChange({
                ...config,
                jitterMs: parseFiniteMin(e.target.value, config.jitterMs, 0)
              });
            }}
          />
        </div>
      </div>

      <div className="form-row-2col" style={{ marginTop: "6px" }}>
        <div className="form-row">
          <label htmlFor={`${idPrefix}-loss`} className="form-label">
            Loss Rate (0..1)
          </label>
          <input
            id={`${idPrefix}-loss`}
            type="number"
            min={0}
            max={1}
            step={0.05}
            className="input-field mono"
            disabled={disabled}
            value={config.packetLossRate}
            onChange={(e) => {
              onChange({
                ...config,
                packetLossRate: parseFiniteMin(e.target.value, config.packetLossRate, 0, 1)
              });
            }}
          />
        </div>

        <div className="form-row">
          <label htmlFor={`${idPrefix}-conn`} className="form-label">
            Connectivity
          </label>
          <select
            id={`${idPrefix}-conn`}
            className="select-field"
            disabled={disabled}
            value={config.connectivity}
            onChange={(e) => {
              onChange({
                ...config,
                connectivity: e.target.value as "CONNECTED" | "DISCONNECTED"
              });
            }}
          >
            <option value="CONNECTED">CONNECTED</option>
            <option value="DISCONNECTED">DISCONNECTED</option>
          </select>
        </div>
      </div>

      <label className="checkbox-row" style={{ marginTop: "6px" }}>
        <input
          type="checkbox"
          disabled={disabled}
          checked={config.preserveFifoOrder}
          onChange={(e) => {
            onChange({ ...config, preserveFifoOrder: e.target.checked });
          }}
        />
        Preserve FIFO delivery order
      </label>
    </fieldset>
  );
}

export function LinkConfigForm({ link, disabled }: LinkConfigFormProps) {
  const updateLink = useStudioStore((s) => s.updateLink);
  const deleteLink = useStudioStore((s) => s.deleteLink);
  const openModelDocs = useStudioStore((s) => s.openModelDocs);

  return (
    <div className="form-grid">
      <div className="item-card-header">
        <span className="badge mono">{link.id}</span>
        <button
          type="button"
          className="btn btn-sm"
          onClick={() => {
            openModelDocs("network_link");
          }}
        >
          Link Docs
        </button>
      </div>

      <p className="item-card-meta mono">
        {link.sourceId} ⇄ {link.targetId}
      </p>

      <DirectionEditor
        title={`Forward (${link.sourceId} → ${link.targetId})`}
        idPrefix={`fwd-${link.id}`}
        config={link.forward}
        disabled={disabled}
        onChange={(forward) => {
          updateLink(link.id, (l) => ({ ...l, forward }));
        }}
      />

      <DirectionEditor
        title={`Reverse (${link.targetId} → ${link.sourceId})`}
        idPrefix={`rev-${link.id}`}
        config={link.reverse}
        disabled={disabled}
        onChange={(reverse) => {
          updateLink(link.id, (l) => ({ ...l, reverse }));
        }}
      />

      {!disabled && (
        <button
          type="button"
          className="btn btn-danger"
          onClick={() => {
            deleteLink(link.id);
          }}
        >
          Delete Link
        </button>
      )}
    </div>
  );
}
