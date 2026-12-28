import { Component, type ErrorInfo, type ReactNode } from "react";

interface StudioErrorBoundaryProps {
  readonly children: ReactNode;
}

interface StudioErrorBoundaryState {
  readonly hasError: boolean;
  readonly errorSummary: string;
}

/**
 * H-03: Minimal accessible React ErrorBoundary providing non-destructive recovery
 * without clearing saved IndexedDB workspaces or dumping raw experiment payloads.
 */
export class StudioErrorBoundary extends Component<StudioErrorBoundaryProps, StudioErrorBoundaryState> {
  public override state: StudioErrorBoundaryState = {
    hasError: false,
    errorSummary: ""
  };

  public static getDerivedStateFromError(error: unknown): StudioErrorBoundaryState {
    const rawName = error instanceof Error && error.name ? error.name : "RenderError";
    // Avoid exposing raw user experiment payloads, stack frames, or sensitive data in the UI.
    const safeName = rawName.replace(/[^A-Za-z0-9_.-]/g, "").slice(0, 64) || "RenderError";
    return {
      hasError: true,
      errorSummary: `Studio encountered an unexpected UI error (${safeName}).`
    };
  }

  public override componentDidCatch(_error: Error, _info: ErrorInfo): void {
    // Deliberately avoid printing full raw experiment JSON or user data to logs.
  }

  private readonly handleResetView = (): void => {
    this.setState({ hasError: false, errorSummary: "" });
  };

  private readonly handleReloadPage = (): void => {
    window.location.reload();
  };

  public override render(): ReactNode {
    if (!this.state.hasError) {
      return this.props.children;
    }

    return (
      <main className="studio-error-boundary" role="alert" aria-live="assertive">
        <section className="studio-error-card">
          <h1 className="dialog-title">Studio Display Recovery</h1>
          <p className="item-card-meta">{this.state.errorSummary}</p>
          <p className="notice-box">
            Saved experiments and workspaces in browser IndexedDB were <strong>not</strong> modified or deleted.
            Any unsaved in-memory simulation state or branch history may need to be reloaded from your last saved
            snapshot or exported bundle.
          </p>
          <div className="item-actions">
            <button type="button" className="btn btn-primary" onClick={this.handleResetView}>
              Reset View
            </button>
            <button type="button" className="btn" onClick={this.handleReloadPage}>
              Reload Studio
            </button>
          </div>
        </section>
      </main>
    );
  }
}
