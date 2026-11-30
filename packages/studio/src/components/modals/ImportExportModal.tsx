import { useEffect, useMemo, useRef, useState } from "react";
import { parseAndValidateExperimentJson, serializeExperiment, type ValidationIssue } from "@paradox/schema";
import { useStudioStore } from "../../state/studio-store.js";

export function ImportExportModal() {
  const importExportOpen = useStudioStore((s) => s.importExportOpen);
  const draftExperiment = useStudioStore((s) => s.draftExperiment);
  const validation = useStudioStore((s) => s.validation);
  const closeImportExport = useStudioStore((s) => s.closeImportExport);
  const loadExperimentDefinition = useStudioStore((s) => s.loadExperimentDefinition);

  const dialogRef = useRef<HTMLDialogElement>(null);
  const [importText, setImportText] = useState("");
  const [importIssues, setImportIssues] = useState<readonly ValidationIssue[]>([]);
  const [copyStatus, setCopyStatus] = useState<string | null>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    dialog.setAttribute("closedby", "any");

    if (importExportOpen && !dialog.open) {
      dialog.showModal();
    } else if (!importExportOpen && dialog.open) {
      dialog.close();
    }
  }, [importExportOpen]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog || "closedBy" in HTMLDialogElement.prototype) return;

    const isOutside = (e: PointerEvent) => {
      const r = dialog.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };

    let pressedOutside = false;
    const onDown = (e: PointerEvent) => {
      pressedOutside = isOutside(e);
    };
    const onUp = (e: PointerEvent) => {
      if (pressedOutside && isOutside(e) && dialog.open) {
        dialog.close();
      }
      pressedOutside = false;
    };

    dialog.addEventListener("pointerdown", onDown);
    dialog.addEventListener("pointerup", onUp);
    return () => {
      dialog.removeEventListener("pointerdown", onDown);
      dialog.removeEventListener("pointerup", onUp);
    };
  }, []);

  const exportedJson = useMemo(() => serializeExperiment(draftExperiment), [draftExperiment]);

  const handleClose = () => {
    const dialog = dialogRef.current;
    if (dialog) {
      dialog.returnValue = "";
    }
    setImportIssues([]);
    setCopyStatus(null);
    closeImportExport();
  };

  const handleCopyExport = async () => {
    try {
      await navigator.clipboard.writeText(exportedJson);
      setCopyStatus("Copied experiment JSON to clipboard.");
    } catch {
      setCopyStatus("Clipboard access denied; copy manually or use Download.");
    }
  };

  const handleDownloadExport = () => {
    const blob = new Blob([exportedJson], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `${draftExperiment.metadata.id || "paradox-experiment"}.paradox.json`;
    link.click();
    URL.revokeObjectURL(url);
  };

  const handleImportSubmit = async () => {
    const result = parseAndValidateExperimentJson(importText);
    if (!result.valid || !result.experiment) {
      setImportIssues(result.issues);
      return;
    }
    await loadExperimentDefinition(result.experiment, { activeLabId: null });
    handleClose();
  };

  const handleFileChange = (file: File | undefined) => {
    if (!file) return;
    void file.text().then((text) => {
      setImportText(text);
      setImportIssues([]);
    });
  };

  return (
    <dialog ref={dialogRef} className="paradox-dialog" aria-labelledby="import-export-title" onClose={handleClose}>
      <div className="dialog-header">
        <h1 id="import-export-title" className="dialog-title">
          Import & Export Experiment JSON (Schema v1.0.0)
        </h1>
        <button type="button" className="btn btn-sm" onClick={handleClose}>
          Close
        </button>
      </div>

      <div className="dialog-body">
        <div className="notice-box notice-box-warn">
          <strong>Confidentiality Notice:</strong> PARADOX executes strictly in your local browser with zero
          simulation network access. Static browser bundles are inspectable — never enter confidential
          production topologies, internal endpoints, or credentials.
        </div>

        <section className="item-card">
          <h2 className="item-card-title">Export Current Experiment</h2>
          <p className="item-card-meta">
            Canonical JSON export ({validation.valid ? "Valid" : "Contains validation warnings/errors"}).
          </p>
          <pre role="region" aria-label="Exported experiment JSON" tabIndex={0} className="json-code-block">
            <code>{exportedJson}</code>
          </pre>
          <div className="item-actions">
            <button
              type="button"
              className="btn btn-sm btn-primary"
              onClick={() => {
                void handleCopyExport();
              }}
            >
              Copy JSON
            </button>
            <button type="button" className="btn btn-sm" onClick={handleDownloadExport}>
              Download .paradox.json
            </button>
            {copyStatus && <span className="item-card-meta">{copyStatus}</span>}
          </div>
        </section>

        <section className="item-card">
          <h2 className="item-card-title">Import Declarative Experiment JSON</h2>
          <p className="item-card-meta">
            Strictly parsed with prototype-pollution checks, depth & 2 MiB size bounds, and Zod v1 schema
            validation. Never executes arbitrary code.
          </p>

          <div className="form-row">
            <label htmlFor="import-json-file" className="form-label">
              Load JSON File
            </label>
            <input
              id="import-json-file"
              type="file"
              accept=".json,application/json"
              className="input-field"
              onChange={(e) => {
                handleFileChange(e.target.files?.[0]);
              }}
            />
          </div>

          <div className="form-row">
            <label htmlFor="import-json-textarea" className="form-label">
              Paste Experiment JSON
            </label>
            <textarea
              id="import-json-textarea"
              rows={7}
              className="textarea-field mono"
              autoFocus
              value={importText}
              onChange={(e) => {
                setImportText(e.target.value);
              }}
            />
          </div>

          {importIssues.length > 0 && (
            <div className="notice-box notice-box-error" role="alert">
              <p className="item-card-title">Import validation failed:</p>
              <ul style={{ margin: "4px 0 0 18px", padding: 0 }}>
                {importIssues.map((issue, i) => (
                  <li key={`${issue.code}-${String(i)}`} className="mono">
                    {issue.code}: {issue.message}
                  </li>
                ))}
              </ul>
            </div>
          )}

          <div className="item-actions">
            <button
              type="button"
              className="btn btn-primary"
              disabled={importText.trim().length === 0}
              onClick={() => {
                void handleImportSubmit();
              }}
            >
              Validate & Load Experiment
            </button>
          </div>
        </section>
      </div>

      <div className="dialog-footer">
        <form method="dialog">
          <button value="close" className="btn">
            Close
          </button>
        </form>
      </div>
    </dialog>
  );
}
