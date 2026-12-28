import {
  BRANCHING_LIMITS,
  parseAndValidateWorkspaceBundleJson,
  serializeWorkspaceBundle
} from "@paradox/branching";
import { parseAndValidateExperimentJson, serializeExperiment, type ValidationIssue } from "@paradox/schema";
import { useEffect, useMemo, useRef, useState } from "react";
import { useStudioStore } from "../../state/studio-store.js";

type ExportFormatMode = "experiment-v1" | "workspace-v2" | "active-branch-v1";

export function ImportExportModal() {
  const importExportOpen = useStudioStore((s) => s.importExportOpen);
  const draftExperiment = useStudioStore((s) => s.draftExperiment);
  const validation = useStudioStore((s) => s.validation);
  const activeBranchId = useStudioStore((s) => s.activeBranchId);
  const branches = useStudioStore((s) => s.branches);
  const checkpoints = useStudioStore((s) => s.checkpoints);
  const closeImportExport = useStudioStore((s) => s.closeImportExport);
  const loadExperimentDefinition = useStudioStore((s) => s.loadExperimentDefinition);
  const exportWorkspaceBundle = useStudioStore((s) => s.exportWorkspaceBundle);
  const importWorkspaceBundle = useStudioStore((s) => s.importWorkspaceBundle);
  const exportBranchAsExperiment = useStudioStore((s) => s.exportBranchAsExperiment);

  const dialogRef = useRef<HTMLDialogElement>(null);
  const fileReadSeqRef = useRef(0);
  const [exportMode, setExportMode] = useState<ExportFormatMode>("experiment-v1");
  const [asyncExportJson, setAsyncExportJson] = useState<string | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);
  const [importText, setImportText] = useState("");
  const [uploadedFile, setUploadedFile] = useState<{ readonly name: string; readonly content: string } | null>(null);
  const [importIssues, setImportIssues] = useState<readonly ValidationIssue[]>([]);
  const [copyStatus, setCopyStatus] = useState<string | null>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    dialog.setAttribute("closedby", "any");

    if (importExportOpen && !dialog.open) {
      dialog.showModal();
    } else if (!importExportOpen && dialog.open) {
      // H-02: Invalidate any in-flight file reads when modal closes so stale completions are ignored.
      fileReadSeqRef.current += 1;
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

  const experimentExportResult = useMemo(() => {
    if (!importExportOpen) {
      return { json: "", error: null as string | null };
    }
    try {
      return { json: serializeExperiment(draftExperiment), error: null as string | null };
    } catch (err) {
      return {
        json: "",
        error:
          err instanceof Error
            ? err.message
            : "Current experiment draft cannot be serialized cleanly while validation errors exist."
      };
    }
  }, [importExportOpen, draftExperiment]);

  const handleExportModeChange = async (nextMode: ExportFormatMode) => {
    setExportMode(nextMode);
    setCopyStatus(null);
    setExportError(null);
    setAsyncExportJson(null);

    if (nextMode === "experiment-v1") {
      return;
    }

    if (nextMode === "workspace-v2") {
      const bundle = await exportWorkspaceBundle();
      if (!bundle) {
        setExportError("Failed to export workspace bundle (validate active experiment first).");
        return;
      }
      setAsyncExportJson(serializeWorkspaceBundle(bundle));
      return;
    }

    const exp = await exportBranchAsExperiment(activeBranchId);
    if (!exp) {
      setExportError("Failed to export active branch as an experiment.");
      return;
    }
    setAsyncExportJson(serializeExperiment(exp));
  };

  const activeExportText =
    exportMode === "experiment-v1" ? experimentExportResult.json : (asyncExportJson ?? "");
  const activeExportError =
    exportError ?? (exportMode === "experiment-v1" ? experimentExportResult.error : null);

  const PREVIEW_CHAR_LIMIT = 64_000;
  const displayedExportText =
    activeExportText.length > PREVIEW_CHAR_LIMIT
      ? `${activeExportText.slice(0, PREVIEW_CHAR_LIMIT)}\n\n... [Preview truncated: ${(activeExportText.length / 1024).toFixed(1)} KiB total — use Copy JSON or Download]`
      : activeExportText;

  const handleClose = () => {
    const dialog = dialogRef.current;
    if (dialog) {
      dialog.returnValue = "";
    }
    setExportMode("experiment-v1");
    setAsyncExportJson(null);
    setUploadedFile(null);
    setImportIssues([]);
    setCopyStatus(null);
    setExportError(null);
    closeImportExport();
  };

  const handleCopyExport = async () => {
    try {
      await navigator.clipboard.writeText(activeExportText);
      setCopyStatus("Copied JSON to clipboard.");
    } catch {
      setCopyStatus("Clipboard access denied; copy manually or use Download.");
    }
  };

  const handleDownloadExport = () => {
    const blob = new Blob([activeExportText], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    const baseName = draftExperiment.metadata.id || "paradox-experiment";
    link.download =
      exportMode === "workspace-v2"
        ? `${baseName}.workspace.v2.json`
        : exportMode === "active-branch-v1"
          ? `${baseName}-${activeBranchId}.paradox.json`
          : `${baseName}.paradox.json`;
    link.click();
    URL.revokeObjectURL(url);
  };

  const handleImportSubmit = async () => {
    const rawPayload = uploadedFile ? uploadedFile.content : importText;
    const looksLikeBundle = (() => {
      try {
        const parsed = JSON.parse(rawPayload) as unknown;
        return (
          typeof parsed === "object" &&
          parsed !== null &&
          !Array.isArray(parsed) &&
          "bundleVersion" in parsed
        );
      } catch {
        return false;
      }
    })();
    if (looksLikeBundle) {
      const bundleResult = parseAndValidateWorkspaceBundleJson(rawPayload);
      if (!bundleResult.valid || !bundleResult.bundle) {
        setImportIssues(bundleResult.issues);
        return;
      }
      const ok = await importWorkspaceBundle(bundleResult.bundle);
      if (!ok) {
        setImportIssues([
          {
            code: "INVALID_EXPERIMENT_SCHEMA",
            severity: "error",
            message: "Imported workspace bundle baseExperiment failed validation or worker load."
          }
        ]);
        return;
      }
      handleClose();
      return;
    }

    const result = parseAndValidateExperimentJson(rawPayload);
    if (!result.valid || !result.experiment) {
      setImportIssues(result.issues);
      return;
    }
    await loadExperimentDefinition(result.experiment, { activeLabId: null });
    handleClose();
  };

  const handleFileChange = (file: File | undefined) => {
    if (!file) return;
    // H-02: Enforce artifact byte ceiling BEFORE reading into memory, use fatal UTF-8 decoding,
    // ignore stale async completions, and surface read failures without altering active state.
    if (file.size > BRANCHING_LIMITS.maxWorkspaceBundleBytes) {
      fileReadSeqRef.current += 1;
      setImportIssues([
        {
          code: "IMPORT_TOO_LARGE",
          severity: "error",
          message: `Selected file "${file.name}" (${String(file.size)} B) exceeds the ${String(BRANCHING_LIMITS.maxWorkspaceBundleBytes)}-byte import ceiling.`
        }
      ]);
      return;
    }
    const readSeq = fileReadSeqRef.current + 1;
    fileReadSeqRef.current = readSeq;
    void file
      .arrayBuffer()
      .then((buf) => {
        if (fileReadSeqRef.current !== readSeq) return;
        let text: string;
        try {
          text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buf);
        } catch {
          setImportIssues([
            {
              code: "INVALID_JSON",
              severity: "error",
              message: `Selected file "${file.name}" contains invalid UTF-8 bytes and could not be decoded.`
            }
          ]);
          return;
        }
        if (text.length > PREVIEW_CHAR_LIMIT) {
          setUploadedFile({ name: file.name, content: text });
          setImportText("");
        } else {
          setUploadedFile(null);
          setImportText(text);
        }
        setImportIssues([]);
      })
      .catch((err: unknown) => {
        if (fileReadSeqRef.current !== readSeq) return;
        const msg = err instanceof Error ? err.message : "Unable to read selected file.";
        setImportIssues([
          {
            code: "INVALID_JSON",
            severity: "error",
            message: `Failed reading "${file.name}": ${msg}`
          }
        ]);
      });
  };

  return (
    <dialog ref={dialogRef} className="paradox-dialog" aria-labelledby="import-export-title" onClose={handleClose}>
      <div className="dialog-header">
        <h1 id="import-export-title" className="dialog-title">
          Import & Export Experiment JSON / Workspace Bundle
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
          <div className="panel-heading">
            <h2 className="item-card-title">Export Current Workspace / Experiment</h2>
            <select
              aria-label="Export Format"
              className="select-field"
              value={exportMode}
              onChange={(e) => {
                void handleExportModeChange(e.target.value as ExportFormatMode);
              }}
              data-testid="export-format-select"
            >
              <option value="experiment-v1">Experiment JSON (Schema v{draftExperiment.schemaVersion})</option>
              <option value="workspace-v2">
                Workspace Bundle v2.0.0 ({branches.length} branches, {checkpoints.length} ckpts)
              </option>
              <option value="active-branch-v1">Active Branch Experiment JSON ({activeBranchId})</option>
            </select>
          </div>
          <p className="item-card-meta">
            Canonical JSON export ({validation.valid ? "Valid" : "Contains validation warnings/errors"}).
          </p>
          {activeExportError && (
            <div className="notice-box notice-box-error" role="alert">
              {activeExportError}
            </div>
          )}
          <pre role="region" aria-label="Exported experiment JSON" tabIndex={0} className="json-code-block">
            <code>{displayedExportText || (exportMode === "experiment-v1" ? "" : "Preparing export...")}</code>
          </pre>
          <div className="item-actions">
            <button
              type="button"
              className="btn btn-sm btn-primary"
              disabled={activeExportText.length === 0}
              onClick={() => {
                void handleCopyExport();
              }}
            >
              Copy JSON
            </button>
            <button
              type="button"
              className="btn btn-sm"
              disabled={activeExportText.length === 0}
              onClick={handleDownloadExport}
            >
              {exportMode === "workspace-v2" ? "Download .workspace.v2.json" : "Download .paradox.json"}
            </button>
            {copyStatus && <span className="item-card-meta">{copyStatus}</span>}
          </div>
        </section>

        <section className="item-card">
          <h2 className="item-card-title">Import Declarative Experiment or Workspace Bundle JSON</h2>
          <p className="item-card-meta">
            Strictly parsed with prototype-pollution checks, depth &amp; size bounds (2 MiB for Experiment v1,
            16 MiB for Workspace Bundle v2), SHA-256 snapshot verification, and Zod validation. Never executes
            arbitrary code.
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

          {uploadedFile && (
            <div className="notice-box mt-6" data-testid="uploaded-bundle-status">
              Ready to import file: <code>{uploadedFile.name}</code> (
              {(uploadedFile.content.length / 1024).toFixed(1)} KiB)
            </div>
          )}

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
                setUploadedFile(null);
                setImportText(e.target.value);
              }}
            />
          </div>

          {importIssues.length > 0 && (
            <div className="notice-box notice-box-error" role="alert">
              <p className="item-card-title">Import validation failed:</p>
              <ul className="doc-list m-0">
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
              disabled={importText.trim().length === 0 && uploadedFile === null}
              onClick={() => {
                void handleImportSubmit();
              }}
            >
              Validate & Load Experiment
            </button>
          </div>
        </section>
      </div>
    </dialog>
  );
}
