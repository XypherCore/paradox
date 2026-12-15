import type { AutoCheckpointPolicy } from "@paradox/branching";
import { PLAYBACK_SPEED_OPTIONS, type PlaybackSpeed } from "../types/worker-protocol.js";
import { useStudioStore } from "../state/studio-store.js";
import { formatSimTimeMs } from "../state/topology-templates.js";

function statusBadgeClass(runStatus: string): string {
  switch (runStatus) {
    case "RUNNING":
      return "badge badge-running";
    case "PAUSED":
      return "badge badge-paused";
    case "COMPLETED_BY_CONDITION":
      return "badge badge-completed";
    case "ABORTED_LIMIT_EXCEEDED":
    case "ABORTED_SAFETY_TIMEOUT":
    case "ABORTED_USER_CANCEL":
    case "FAILED_INTERNAL":
      return "badge badge-error";
    default:
      return "badge badge-idle";
  }
}

type AutoPolicyOption = "OFF" | "ON_FAULT_INJECTION" | "INTERVAL_1000MS" | "INTERVAL_250EV";

function encodeAutoPolicy(policy: AutoCheckpointPolicy): AutoPolicyOption {
  if (policy.mode === "ON_FAULT_INJECTION") return "ON_FAULT_INJECTION";
  if (policy.mode === "INTERVAL_TIME") return "INTERVAL_1000MS";
  if (policy.mode === "INTERVAL_EVENTS") return "INTERVAL_250EV";
  return "OFF";
}

function decodeAutoPolicy(value: AutoPolicyOption): AutoCheckpointPolicy {
  switch (value) {
    case "ON_FAULT_INJECTION":
      return { mode: "ON_FAULT_INJECTION" };
    case "INTERVAL_1000MS":
      return { mode: "INTERVAL_TIME", everyVirtualMs: 1000 };
    case "INTERVAL_250EV":
      return { mode: "INTERVAL_EVENTS", everyEvents: 250 };
    case "OFF":
      return { mode: "OFF" };
  }
}

export function TopToolbar() {
  const draftExperiment = useStudioStore((s) => s.draftExperiment);
  const validation = useStudioStore((s) => s.validation);
  const runStatus = useStudioStore((s) => s.runStatus);
  const virtualTimeUs = useStudioStore((s) => s.virtualTimeUs);
  const eventsProcessed = useStudioStore((s) => s.eventsProcessed);
  const pendingEventsCount = useStudioStore((s) => s.pendingEventsCount);
  const playbackSpeed = useStudioStore((s) => s.playbackSpeed);
  const workerBusy = useStudioStore((s) => s.workerBusy);
  const activeBranchId = useStudioStore((s) => s.activeBranchId);
  const branches = useStudioStore((s) => s.branches);
  const checkpoints = useStudioStore((s) => s.checkpoints);
  const autoCheckpointPolicy = useStudioStore((s) => s.autoCheckpointPolicy);

  const updateMetadata = useStudioStore((s) => s.updateMetadata);
  const updateSeed = useStudioStore((s) => s.updateSeed);
  const runSimulation = useStudioStore((s) => s.runSimulation);
  const pauseSimulation = useStudioStore((s) => s.pauseSimulation);
  const stepSimulation = useStudioStore((s) => s.stepSimulation);
  const resetSimulation = useStudioStore((s) => s.resetSimulation);
  const abortUserCancel = useStudioStore((s) => s.abortUserCancel);
  const setPlaybackSpeed = useStudioStore((s) => s.setPlaybackSpeed);
  const captureCheckpoint = useStudioStore((s) => s.captureCheckpoint);
  const setAutoCheckpointPolicy = useStudioStore((s) => s.setAutoCheckpointPolicy);
  const setLeftSidebarTab = useStudioStore((s) => s.setLeftSidebarTab);
  const saveCurrentExperiment = useStudioStore((s) => s.saveCurrentExperiment);
  const openImportExport = useStudioStore((s) => s.openImportExport);
  const openModelDocs = useStudioStore((s) => s.openModelDocs);

  const isIdle = runStatus === "IDLE";
  const isTrunkEditable = isIdle && activeBranchId === "trunk";
  const isRunning = runStatus === "RUNNING";
  const isNondeterministicAbort =
    runStatus === "ABORTED_SAFETY_TIMEOUT" ||
    runStatus === "ABORTED_USER_CANCEL" ||
    runStatus === "FAILED_INTERNAL";
  const isTerminal =
    runStatus === "COMPLETED_BY_CONDITION" ||
    runStatus === "ABORTED_LIMIT_EXCEEDED" ||
    isNondeterministicAbort;

  const activeBranch = branches.find((b) => b.branchId === activeBranchId);
  const errorCount = validation.issues.filter((i) => i.severity === "error").length;
  const warningCount = validation.issues.filter((i) => i.severity === "warning").length;

  return (
    <header className="zone-topbar">
      <div className="topbar-group">
        <div className="brand-mark">
          <h1 className="brand-title">PARADOX</h1>
          <span className="brand-sub">Engineered by XypherCore</span>
        </div>

        <label htmlFor="exp-name-input" className="visually-hidden">
          Experiment name
        </label>
        <input
          id="exp-name-input"
          type="text"
          className="input-field input-inline-name"
          value={draftExperiment.metadata.name}
          disabled={!isTrunkEditable}
          onChange={(e) => {
            updateMetadata({ name: e.target.value });
          }}
        />

        <label htmlFor="exp-seed-input" className="form-label">
          Seed
        </label>
        <input
          id="exp-seed-input"
          type="text"
          className="input-field input-inline-seed mono"
          value={String(draftExperiment.seed)}
          disabled={!isTrunkEditable}
          onChange={(e) => {
            const raw = e.target.value;
            if (/^-?\d+$/.test(raw.trim())) {
              const parsed = Number(raw.trim());
              if (Number.isSafeInteger(parsed)) {
                updateSeed(parsed);
                return;
              }
            }
            updateSeed(raw);
          }}
        />

        <button
          type="button"
          className={
            errorCount > 0
              ? "btn btn-sm btn-danger"
              : warningCount > 0
                ? "btn btn-sm btn-warn"
                : "btn btn-sm"
          }
          popoverTarget="validation-issues-popover"
        >
          {errorCount > 0
            ? `${String(errorCount)} Invalid`
            : warningCount > 0
              ? `${String(warningCount)} Warnings`
              : "Schema Valid"}
        </button>

        <div id="validation-issues-popover" popover="auto" className="validation-popover">
          <p className="item-card-title">Experiment Validation ({validation.issues.length} issues)</p>
          {validation.issues.length === 0 ? (
            <p className="item-card-meta">Experiment definition passes structural & semantic checks.</p>
          ) : (
            <ul className="list-stack mt-8">
              {validation.issues.map((issue, idx) => (
                <li key={`${issue.code}-${String(idx)}`} className="item-card">
                  <span className={issue.severity === "error" ? "badge badge-error" : "badge badge-paused"}>
                    {issue.code}
                  </span>
                  <span className="item-card-meta">{issue.message}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>

      <div className="topbar-group">
        {isRunning ? (
          <button
            type="button"
            className="btn btn-warn"
            onClick={() => {
              void pauseSimulation();
            }}
            disabled={workerBusy}
          >
            Pause
          </button>
        ) : (
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => {
              void runSimulation();
            }}
            disabled={workerBusy || isTerminal || !validation.valid}
          >
            {runStatus === "PAUSED" ? "Resume" : "Run"}
          </button>
        )}

        <button
          type="button"
          className="btn"
          onClick={() => {
            void stepSimulation();
          }}
          disabled={workerBusy || isRunning || isTerminal || !validation.valid}
        >
          Step
        </button>

        <button
          type="button"
          className="btn"
          onClick={() => {
            void resetSimulation();
          }}
          disabled={isIdle && eventsProcessed === 0 && branches.length <= 1 && checkpoints.length === 0}
        >
          Reset
        </button>

        {isRunning && (
          <button type="button" className="btn btn-danger btn-sm" onClick={abortUserCancel}>
            Abort
          </button>
        )}

        <label htmlFor="playback-speed-select" className="form-label">
          Speed
        </label>
        <select
          id="playback-speed-select"
          className="select-field mono"
          value={playbackSpeed}
          onChange={(e) => {
            void setPlaybackSpeed(e.target.value as PlaybackSpeed);
          }}
        >
          {PLAYBACK_SPEED_OPTIONS.map((opt) => (
            <option key={opt} value={opt}>
              {opt}
            </option>
          ))}
        </select>

        <button
          type="button"
          className="btn btn-sm"
          data-testid="capture-checkpoint-btn"
          title="Capture immutable snapshot checkpoint (Shortcut: C)"
          disabled={workerBusy || !validation.valid || isNondeterministicAbort}
          onClick={() => {
            void captureCheckpoint();
          }}
        >
          Checkpoint
        </button>

        <label htmlFor="auto-checkpoint-select" className="form-label">
          Auto
        </label>
        <select
          id="auto-checkpoint-select"
          className="select-field mono"
          disabled={workerBusy}
          value={encodeAutoPolicy(autoCheckpointPolicy)}
          onChange={(e) => {
            void setAutoCheckpointPolicy(decodeAutoPolicy(e.target.value as AutoPolicyOption));
          }}
        >
          <option value="OFF">Off</option>
          <option value="ON_FAULT_INJECTION">On Fault</option>
          <option value="INTERVAL_1000MS">1000ms</option>
          <option value="INTERVAL_250EV">250ev</option>
        </select>

        <div className="clock-readout mono" aria-label="Simulation virtual clock">
          <span>{formatSimTimeMs(virtualTimeUs)}</span>
          <span className="item-card-meta">
            ev:{eventsProcessed} q:{pendingEventsCount}
          </span>
        </div>

        <button
          type="button"
          className={activeBranchId !== "trunk" ? "badge badge-branch" : "badge"}
          data-testid="active-branch-pill"
          title="Open Checkpoints & Branches Tree"
          onClick={() => {
            setLeftSidebarTab("tree");
          }}
        >
          {activeBranch ? activeBranch.name : activeBranchId}
        </button>

        <span className={statusBadgeClass(runStatus)}>{runStatus}</span>
      </div>

      <div className="topbar-group">
        <button
          type="button"
          className="btn btn-sm"
          onClick={() => {
            void saveCurrentExperiment();
          }}
          disabled={!validation.valid}
        >
          Save
        </button>
        <button type="button" className="btn btn-sm" onClick={openImportExport}>
          Import / Export
        </button>
        <button
          type="button"
          className="btn btn-sm"
          onClick={() => {
            openModelDocs(null);
          }}
        >
          Model Docs
        </button>
      </div>
    </header>
  );
}
