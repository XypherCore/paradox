import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./styles/tokens.css";
import "./styles/studio.css";
import { App } from "./App.js";
import { StudioErrorBoundary } from "./components/StudioErrorBoundary.js";

const container = document.getElementById("root");
if (container) {
  createRoot(container).render(
    <StrictMode>
      <StudioErrorBoundary>
        <App />
      </StudioErrorBoundary>
    </StrictMode>
  );
}
