import { useEffect, useRef, useState } from "react";
import { COMPONENT_MODEL_DOCS, type ComponentModelDoc } from "@paradox/components";
import { useStudioStore } from "../../state/studio-store.js";

function useModalDialogSync(open: boolean, onDismiss: () => void) {
  const dialogRef = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    dialog.setAttribute("closedby", "any");

    if (open && !dialog.open) {
      dialog.showModal();
    } else if (!open && dialog.open) {
      dialog.close();
    }
  }, [open]);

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

  const handleClose = () => {
    const dialog = dialogRef.current;
    if (dialog) {
      dialog.returnValue = "";
    }
    onDismiss();
  };

  return { dialogRef, handleClose };
}

export function ModelDocsModal() {
  const modelDocsOpen = useStudioStore((s) => s.modelDocsOpen);
  const modelDocsInitialKind = useStudioStore((s) => s.modelDocsInitialKind);
  const closeModelDocs = useStudioStore((s) => s.closeModelDocs);

  const [overrideKind, setOverrideKind] = useState<ComponentModelDoc["kind"] | "all" | null>(null);
  const { dialogRef, handleClose } = useModalDialogSync(modelDocsOpen, () => {
    setOverrideKind(null);
    closeModelDocs();
  });

  const selectedKind = overrideKind ?? modelDocsInitialKind ?? "all";

  const docsToRender =
    selectedKind === "all"
      ? COMPONENT_MODEL_DOCS
      : COMPONENT_MODEL_DOCS.filter((doc) => doc.kind === selectedKind);

  return (
    <dialog ref={dialogRef} className="paradox-dialog" aria-labelledby="model-docs-title" onClose={handleClose}>
      <div className="dialog-header">
        <h1 id="model-docs-title" className="dialog-title">
          PARADOX Simulation Model Boundaries (v0.2.0)
        </h1>
        <button type="button" className="btn btn-sm" autoFocus onClick={closeModelDocs}>
          Close
        </button>
      </div>

      <div className="dialog-body">
        <p className="item-card-meta">
          PARADOX models discrete-event request concurrency, bounded FIFO queues, directional network
          channels, single-attempt client timeouts, deterministic checkpoints, and isolated branch
          mutations. Commercial DBMS internals, replication (v0.3.0), and retry loops (v0.4.0) are
          intentionally excluded in v0.2.0.
        </p>

        <div className="item-actions" role="group" aria-label="Filter component model docs">
          <button
            type="button"
            className={selectedKind === "all" ? "btn btn-sm btn-primary" : "btn btn-sm"}
            onClick={() => {
              setOverrideKind("all");
            }}
          >
            All Components
          </button>
          {COMPONENT_MODEL_DOCS.map((doc) => (
            <button
              key={doc.kind}
              type="button"
              className={selectedKind === doc.kind ? "btn btn-sm btn-primary" : "btn btn-sm"}
              onClick={() => {
                setOverrideKind(doc.kind);
              }}
            >
              {doc.title}
            </button>
          ))}
        </div>

        {docsToRender.map((doc) => (
          <article key={doc.kind} className="item-card">
            <h2 className="item-card-title">{doc.title}</h2>
            <p className="item-card-meta">{doc.summary}</p>

            <div>
              <h3 className="form-label">What Is Modeled</h3>
              <ul className="doc-list">
                {doc.whatIsModeled.map((line) => (
                  <li key={line}>{line}</li>
                ))}
              </ul>
            </div>

            <div>
              <h3 className="form-label">Intentional Abstractions / Not Modeled</h3>
              <ul className="doc-list">
                {doc.intentionalAbstractions.map((line) => (
                  <li key={line}>{line}</li>
                ))}
              </ul>
            </div>

            <div>
              <h3 className="form-label">Failure Semantics</h3>
              <ul className="doc-list m-0">
                {doc.failureSemantics.map((line) => (
                  <li key={line}>{line}</li>
                ))}
              </ul>
            </div>
          </article>
        ))}
      </div>

      <div className="dialog-footer">
        <form method="dialog">
          <button value="close" className="btn">
            Close Documentation
          </button>
        </form>
      </div>
    </dialog>
  );
}
