import { useEffect, useRef, useState } from "react";
import { COMPONENT_MODEL_DOCS, type ComponentModelDoc } from "@paradox/components";
import { PROTOCOL_MODEL_DOCS, type ProtocolModelDoc } from "@paradox/protocols";
import { RESILIENCE_MODEL_DOCS, type ResilienceModelDocEntry } from "@paradox/resilience";
import { useStudioStore } from "../../state/studio-store.js";

type AnyModelDoc = ComponentModelDoc | ProtocolModelDoc | ResilienceModelDocEntry;

const ALL_MODEL_DOCS: readonly AnyModelDoc[] = [
  ...COMPONENT_MODEL_DOCS,
  ...PROTOCOL_MODEL_DOCS,
  ...RESILIENCE_MODEL_DOCS
];

function getDocKey(doc: AnyModelDoc): string {
  return "kind" in doc ? doc.kind : doc.id;
}

function isProtocolDoc(doc: AnyModelDoc): doc is ProtocolModelDoc {
  return "safetyProperties" in doc;
}

function isResilienceDoc(doc: AnyModelDoc): doc is ResilienceModelDocEntry {
  return "guaranteesAndSemantics" in doc;
}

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

  const [overrideKind, setOverrideKind] = useState<string | null>(null);
  const { dialogRef, handleClose } = useModalDialogSync(modelDocsOpen, () => {
    setOverrideKind(null);
    closeModelDocs();
  });

  const selectedKind = overrideKind ?? modelDocsInitialKind ?? "all";

  const docsToRender =
    selectedKind === "all"
      ? ALL_MODEL_DOCS
      : ALL_MODEL_DOCS.filter((doc) => getDocKey(doc) === selectedKind);

  return (
    <dialog ref={dialogRef} className="paradox-dialog" aria-labelledby="model-docs-title" onClose={handleClose}>
      <div className="dialog-header">
        <h1 id="model-docs-title" className="dialog-title">
          PARADOX Simulation Model Boundaries (v0.5.0 — Consensus)
        </h1>
        <button type="button" className="btn btn-sm" autoFocus onClick={closeModelDocs}>
          Close
        </button>
      </div>

      <div className="dialog-body">
        <p className="item-card-meta">
          PARADOX models discrete-event request concurrency, bounded FIFO message queues (AT_MOST_ONCE /
          AT_LEAST_ONCE), directional network channels, retry/backoff/budget limits, generation-aware circuit
          breakers, exact-remainder token buckets, write idempotency caches, component-local clock skew &amp; disk
          I/O faults, deterministic checkpoints, isolated branch mutations, fixed-primary replication, and fixed-membership
          Figure 2/8 Raft consensus (DURABLE_ATOMIC_FSYNC, READ_AS_LOG_ENTRY, STALE_LOCAL_READ). Dynamic cluster
          membership, log compaction snapshots, ReadIndex, clock-based leases, Byzantine faults, and unverified
          EXACTLY_ONCE claims remain excluded.
        </p>

        <div className="item-actions" role="group" aria-label="Filter component model docs">
          <button
            type="button"
            className={selectedKind === "all" ? "btn btn-sm btn-primary" : "btn btn-sm"}
            onClick={() => {
              setOverrideKind("all");
            }}
          >
            All Models
          </button>
          {ALL_MODEL_DOCS.map((doc) => {
            const key = getDocKey(doc);
            return (
              <button
                key={key}
                type="button"
                className={selectedKind === key ? "btn btn-sm btn-primary" : "btn btn-sm"}
                onClick={() => {
                  setOverrideKind(key);
                }}
              >
                {doc.title}
              </button>
            );
          })}
        </div>

        {docsToRender.map((doc) => {
          const key = getDocKey(doc);
          return (
            <article key={key} className="item-card">
              <h2 className="item-card-title">{doc.title}</h2>
              <p className="item-card-meta">{doc.summary}</p>

              {isResilienceDoc(doc) ? (
                <>
                  <div>
                    <h3 className="form-label">Guarantees &amp; Operational Semantics</h3>
                    <ul className="doc-list">
                      {doc.guaranteesAndSemantics.map((line) => (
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
                    <h3 className="form-label">Authoritative References</h3>
                    <ul className="doc-list m-0">
                      {doc.references.map((line) => (
                        <li key={line}>{line}</li>
                      ))}
                    </ul>
                  </div>
                </>
              ) : (
                <>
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
                    <ul className="doc-list">
                      {doc.failureSemantics.map((line) => (
                        <li key={line}>{line}</li>
                      ))}
                    </ul>
                  </div>

                  {isProtocolDoc(doc) && (
                    <>
                      <div>
                        <h3 className="form-label">Safety Properties</h3>
                        <ul className="doc-list">
                          {doc.safetyProperties.map((line) => (
                            <li key={line}>{line}</li>
                          ))}
                        </ul>
                      </div>

                      <div>
                        <h3 className="form-label">Liveness Conditions</h3>
                        <ul className="doc-list">
                          {doc.livenessConditions.map((line) => (
                            <li key={line}>{line}</li>
                          ))}
                        </ul>
                      </div>

                      <div>
                        <h3 className="form-label">Verified Non-Linearizability &amp; Failure Counterexamples</h3>
                        <ul className="doc-list">
                          {doc.counterexamples.map((line) => (
                            <li key={line}>{line}</li>
                          ))}
                        </ul>
                      </div>

                      <div>
                        <h3 className="form-label">Authoritative References</h3>
                        <ul className="doc-list m-0">
                          {doc.authoritativeCitations.map((line) => (
                            <li key={line}>{line}</li>
                          ))}
                        </ul>
                      </div>
                    </>
                  )}
                </>
              )}
            </article>
          );
        })}
      </div>
    </dialog>
  );
}
