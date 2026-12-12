import { useEffect } from "react";
import { TopologyCanvas } from "./components/canvas/TopologyCanvas.js";
import { RightInspector } from "./components/inspector/RightInspector.js";
import { LeftSidebar } from "./components/LeftSidebar.js";
import { ForkMutateModal } from "./components/modals/ForkMutateModal.js";
import { ImportExportModal } from "./components/modals/ImportExportModal.js";
import { ModelDocsModal } from "./components/modals/ModelDocsModal.js";
import { TopToolbar } from "./components/TopToolbar.js";
import { BottomWorkbench } from "./components/workbench/BottomWorkbench.js";
import { studioStore, useStudioStore } from "./state/studio-store.js";

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return (
    tag === "INPUT" ||
    tag === "TEXTAREA" ||
    tag === "SELECT" ||
    target.isContentEditable
  );
}

export function App() {
  const storageStatusMessage = useStudioStore((s) => s.storageStatusMessage);
  const lockNotice = useStudioStore((s) => s.lockNotice);
  const runStatus = useStudioStore((s) => s.runStatus);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      const state = studioStore.getState();
      if (state.modelDocsOpen || state.importExportOpen || state.forkModalCheckpointId !== null) return;
      if (isEditableTarget(event.target)) return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;

      if (event.key === " ") {
        event.preventDefault();
        if (state.runStatus === "RUNNING") {
          void state.pauseSimulation();
        } else {
          void state.runSimulation();
        }
        return;
      }

      if (event.key === ".") {
        if (state.runStatus !== "RUNNING") {
          event.preventDefault();
          void state.stepSimulation();
        }
        return;
      }

      if (event.key === "c" || event.key === "C") {
        if (
          state.runStatus !== "ABORTED_SAFETY_TIMEOUT" &&
          state.runStatus !== "ABORTED_USER_CANCEL" &&
          state.runStatus !== "FAILED_INTERNAL" &&
          state.validation.valid
        ) {
          event.preventDefault();
          void state.captureCheckpoint();
        }
        return;
      }

      if (event.key === "r" || event.key === "R") {
        event.preventDefault();
        void state.resetSimulation();
        return;
      }

      if (event.key === "Escape") {
        state.selectNode(null);
        return;
      }

      if (
        (event.key === "Delete" || event.key === "Backspace") &&
        state.runStatus === "IDLE" &&
        state.activeBranchId === "trunk"
      ) {
        if (state.selectedNodeId) {
          event.preventDefault();
          state.deleteNode(state.selectedNodeId);
        } else if (state.selectedLinkId) {
          event.preventDefault();
          state.deleteLink(state.selectedLinkId);
        }
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, []);

  const announcement = lockNotice ?? storageStatusMessage ?? `Simulation status: ${runStatus}`;

  return (
    <div className="studio-shell">
      <div className="visually-hidden" aria-live="polite" aria-atomic="true">
        {announcement}
      </div>

      <TopToolbar />
      <LeftSidebar />
      <TopologyCanvas />
      <RightInspector />
      <BottomWorkbench />

      <ModelDocsModal />
      <ImportExportModal />
      <ForkMutateModal />
    </div>
  );
}
