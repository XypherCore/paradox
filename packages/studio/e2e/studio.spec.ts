import { expect, test } from "@playwright/test";
import { LAB_HEALTHY_THREE_TIER } from "@paradox/labs";
import { hydrateExperiment } from "@paradox/schema";

declare global {
  interface Window {
    __paradoxCspViolations?: string[];
  }
}

test.describe("PARADOX Studio E2E & Security Isolation", () => {
  test.beforeEach(async ({ page }) => {
    await page.addInitScript(() => {
      window.__paradoxCspViolations = [];
      document.addEventListener("securitypolicyviolation", (event) => {
        window.__paradoxCspViolations?.push(`${event.violatedDirective}:${event.blockedURI}`);
      });
    });
  });

  test("enforces strict CSP, makes zero outbound network requests, and matches Node canonical hash in Chromium Worker", async ({
    page
  }) => {
    const outboundRequests: string[] = [];
    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    let mainDocCspHeader: string | null = null;

    page.on("request", (request) => {
      const url = request.url();
      if (
        !url.startsWith("http://127.0.0.1:4173/") &&
        !url.startsWith("blob:") &&
        !url.startsWith("data:")
      ) {
        outboundRequests.push(url);
      }
    });

    page.on("response", (response) => {
      if (response.url() === "http://127.0.0.1:4173/") {
        mainDocCspHeader = response.headers()["content-security-policy"] ?? null;
      }
    });

    page.on("console", (msg) => {
      if (msg.type() === "error") {
        consoleErrors.push(msg.text());
      }
    });

    page.on("pageerror", (err) => {
      pageErrors.push(err.message);
    });

    await page.goto("/");

    await expect(page.getByRole("heading", { name: "PARADOX", exact: true })).toBeVisible();
    expect(mainDocCspHeader).toContain("connect-src 'none'");
    expect(mainDocCspHeader).toContain("frame-ancestors 'none'");

    // Run default Lab 01 at MAX speed inside Chromium Web Worker
    await page.locator("#playback-speed-select").selectOption("MAX");
    await page.getByRole("button", { name: "Run", exact: true }).click();

    const statusPill = page.getByTestId("worker-status-pill");
    await expect(statusPill).toHaveAttribute("data-run-status", "COMPLETED_BY_CONDITION", {
      timeout: 20_000
    });

    const chromiumHash = await statusPill.getAttribute("data-canonical-hash");
    const nodeOutcome = hydrateExperiment(LAB_HEALTHY_THREE_TIER.definition).engine.runToCompletion();
    expect(chromiumHash).toBe(nodeOutcome.canonicalStateHash);

    const cspViolations = await page.evaluate(() => window.__paradoxCspViolations ?? []);
    expect(cspViolations).toEqual([]);
    expect(outboundRequests).toEqual([]);
    expect(consoleErrors).toEqual([]);
    expect(pageErrors).toEqual([]);
  });

  test("executes fault injection lifecycle, causal trace diff lookup, and deterministic SVG charts", async ({
    page
  }) => {
    const consoleErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });

    await page.goto("/");

    const lab3Card = page.locator("li.item-card", {
      hasText: "03 — Single Node Crash & Health-Check Failover"
    });
    await lab3Card.getByRole("button", { name: /Load Lab|Reload Lab/i }).click();

    // Step twice into PAUSED
    await page.getByRole("button", { name: "Step", exact: true }).click();
    await page.getByRole("button", { name: "Step", exact: true }).click();
    await expect(page.getByTestId("worker-status-pill")).toHaveAttribute("data-run-status", "PAUSED");

    // Inspect Faults tab: link faults default to BOTH
    await page.getByRole("tab", { name: "Faults", exact: true }).click();
    await page.getByRole("button", { name: "Target: Link", exact: true }).click();
    await expect(page.locator("#fault-direction-select")).toHaveValue("BOTH");

    // Switch back to Target: Node -> inject manual NODE_CRASH on app-1
    await page.getByRole("button", { name: "Target: Node", exact: true }).click();
    await page.locator("#fault-node-select").selectOption("app-1");
    await page.locator("#fault-node-action").selectOption("NODE_CRASH");
    await page.getByRole("button", { name: "Inject Live Fault Now" }).click();

    // Node card for app-1 reflects real CRASHED state
    const app1Node = page.locator(".rf-infra-node", { hasText: "app-1" });
    await expect(app1Node).toContainText("CRASHED");

    // Finish simulation
    await page.locator("#playback-speed-select").selectOption("MAX");
    await page.getByRole("button", { name: "Resume", exact: true }).click();
    await expect(page.getByTestId("worker-status-pill")).toHaveAttribute(
      "data-run-status",
      "COMPLETED_BY_CONDITION",
      { timeout: 20_000 }
    );

    // Filter failures in Event Stream and inspect causal ancestors
    await page.getByLabel("Failures only").check();
    const firstFailureRow = page.locator(".trace-row").first();
    await expect(firstFailureRow).toBeVisible();
    await firstFailureRow.click();

    await expect(page.getByRole("tab", { name: "Causal Trace & State Diff" })).toHaveAttribute(
      "aria-selected",
      "true"
    );
    await expect(page.getByRole("heading", { name: /Causal Ancestors/i })).toBeVisible();
    await expect(page.getByRole("heading", { name: /Selected Event & State Diff/i })).toBeVisible();

    // Switch to Metrics & Timeline and verify charts + simulated values disclosure
    await page.getByRole("tab", { name: "Metrics & Timeline" }).click();
    await expect(
      page.getByText("Simulated values — not measurements of real production infrastructure.")
    ).toBeVisible();
    await expect(page.locator("figure.chart-card svg[role='img']")).toHaveCount(4);

    expect(consoleErrors).toEqual([]);
  });

  test("locks structural topology & capacity mutations while PAUSED/RUNNING until Reset", async ({
    page
  }) => {
    await page.goto("/");

    const nameInput = page.locator("#exp-name-input");
    const addClientBtn = page.getByRole("button", { name: /\+ Client Workload/i });

    await expect(nameInput).toBeEnabled();
    await expect(addClientBtn).toBeEnabled();

    await page.getByRole("button", { name: "Step", exact: true }).click();
    await expect(page.getByTestId("worker-status-pill")).toHaveAttribute("data-run-status", "PAUSED");

    await expect(nameInput).toBeDisabled();
    await expect(addClientBtn).toBeDisabled();
    await expect(page.getByText("Reset simulation to edit topology/capacity.")).toBeVisible();

    await page.locator("header.zone-topbar").getByRole("button", { name: "Reset", exact: true }).click();
    await expect(page.getByTestId("worker-status-pill")).toHaveAttribute("data-run-status", "IDLE");
    await expect(nameInput).toBeEnabled();
    await expect(addClientBtn).toBeEnabled();
  });

  test("persists saved experiments in IndexedDB across browser reload", async ({ page }) => {
    await page.goto("/");

    const nameInput = page.locator("#exp-name-input");
    await nameInput.fill("E2E Persisted Topology");
    await page.getByRole("button", { name: "Save", exact: true }).click();

    const savedCard = page.locator("section", { hasText: "Local Saved (IndexedDB)" }).locator("li.item-card", {
      hasText: "E2E Persisted Topology"
    });
    await expect(savedCard).toBeVisible();

    await page.reload();
    await expect(savedCard).toBeVisible();

    // Switch away to Lab 02, then reload saved experiment back from IndexedDB
    const lab2Card = page.locator("li.item-card", {
      hasText: "02 — DB Saturation & Thread-Pool Cascade"
    });
    await lab2Card.getByRole("button", { name: /Load Lab|Reload Lab/i }).click();
    await expect(nameInput).not.toHaveValue("E2E Persisted Topology");

    await savedCard.getByRole("button", { name: "Load", exact: true }).click();
    await expect(nameInput).toHaveValue("E2E Persisted Topology");

    await savedCard.getByRole("button", { name: "Delete", exact: true }).click();
    await expect(savedCard).toHaveCount(0);
  });

  test("validates JSON Export/Import round-trip and displays confidentiality warning", async ({
    page
  }) => {
    await page.goto("/");

    await page.getByRole("button", { name: "Import / Export" }).click();
    await expect(page.getByRole("heading", { name: /Import & Export Experiment JSON/i })).toBeVisible();
    await expect(page.getByText(/never enter confidential production topologies/i)).toBeVisible();

    const exportedJson = await page.getByRole("region", { name: "Exported experiment JSON" }).innerText();
    await page.getByRole("button", { name: "Close", exact: true }).click();

    // Load Lab 04 so we replace the active workspace
    const lab4Card = page.locator("li.item-card", {
      hasText: "04 — Directional Link Partition & Silent Drops"
    });
    await lab4Card.getByRole("button", { name: /Load Lab|Reload Lab/i }).click();
    await expect(page.locator("#exp-name-input")).toHaveValue(/Directional Link Partition/i);

    // Re-open Import/Export and test invalid JSON rejection then valid re-import
    await page.getByRole("button", { name: "Import / Export" }).click();
    await page.locator("#import-json-textarea").fill('{"bad": true}');
    await page.getByRole("button", { name: "Validate & Load Experiment" }).click();
    await expect(page.getByText(/Import validation failed/i)).toBeVisible();

    await page.locator("#import-json-textarea").fill(exportedJson);
    await page.getByRole("button", { name: "Validate & Load Experiment" }).click();
    await expect(page.locator("#exp-name-input")).toHaveValue(LAB_HEALTHY_THREE_TIER.definition.metadata.name);

    // Confirm re-imported experiment executes cleanly
    await page.locator("#playback-speed-select").selectOption("MAX");
    await page.getByRole("button", { name: "Run", exact: true }).click();
    const statusPill = page.getByTestId("worker-status-pill");
    await expect(statusPill).toHaveAttribute("data-run-status", "COMPLETED_BY_CONDITION", {
      timeout: 20_000
    });
    const nodeOutcome = hydrateExperiment(LAB_HEALTHY_THREE_TIER.definition).engine.runToCompletion();
    await expect(statusPill).toHaveAttribute("data-canonical-hash", nodeOutcome.canonicalStateHash);
  });

  test("supports keyboard shortcuts, native Model Docs modal, and 1024x768 layout", async ({
    page
  }) => {
    const consoleErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });

    await page.setViewportSize({ width: 1024, height: 768 });
    await page.goto("/");

    // Keyboard controls while canvas/non-input focused
    await page.locator("#playback-speed-select").selectOption("0.25x");
    await page.locator("main").click({ position: { x: 12, y: 12 } });

    await page.keyboard.press("Space");
    await expect(page.getByTestId("worker-status-pill")).toHaveAttribute("data-run-status", "RUNNING");

    await page.keyboard.press("Space");
    await expect(page.getByTestId("worker-status-pill")).toHaveAttribute("data-run-status", "PAUSED");

    await page.keyboard.press(".");
    await expect(page.getByTestId("worker-status-pill")).toHaveAttribute("data-run-status", "PAUSED");

    await page.keyboard.press("r");
    await expect(page.getByTestId("worker-status-pill")).toHaveAttribute("data-run-status", "IDLE");

    // Native Model Docs <dialog> opens modal and closes via Escape
    await page.getByRole("button", { name: "Model Docs", exact: true }).click();
    const docsHeading = page.getByRole("heading", { name: /PARADOX Simulation Model Boundaries/i });
    await expect(docsHeading).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(docsHeading).toBeHidden();

    // Ensure 5 main zones remain rendered within 1024x768 viewport
    await expect(page.locator("header.zone-topbar")).toBeVisible();
    await expect(page.locator("aside.zone-sidebar")).toBeVisible();
    await expect(page.locator("main.zone-canvas")).toBeVisible();
    await expect(page.locator("aside.zone-inspector")).toBeVisible();
    await expect(page.locator("section.zone-workbench")).toBeVisible();

    expect(consoleErrors).toEqual([]);
  });

  test("keeps all nodes and edges visible and moves smoothly while dragging a node in IDLE", async ({
    page
  }) => {
    const consoleErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });

    await page.goto("/");
    const nodes = page.locator(".react-flow__node");
    await expect(nodes).toHaveCount(5);

    const targetNode = nodes.first();
    const initialBox = await targetNode.boundingBox();
    expect(initialBox).not.toBeNull();
    const startX = initialBox!.x + initialBox!.width / 2;
    const startY = initialBox!.y + initialBox!.height / 2;

    await page.mouse.move(startX, startY);
    await page.mouse.down();

    for (let step = 1; step <= 5; step++) {
      await page.mouse.move(startX + step * 20, startY + step * 10, { steps: 2 });
      const visibilities = await nodes.evaluateAll((els) =>
        els.map((el) => getComputedStyle(el).visibility)
      );
      expect(visibilities).toEqual(["visible", "visible", "visible", "visible", "visible"]);
      await expect(page.locator(".react-flow__edge")).toHaveCount(5);
    }

    await page.mouse.up();
    const movedBox = await targetNode.boundingBox();
    expect(movedBox).not.toBeNull();
    expect(movedBox!.x).toBeGreaterThan(initialBox!.x + 50);
    expect(movedBox!.y).toBeGreaterThan(initialBox!.y + 20);
    expect(consoleErrors).toEqual([]);
  });
});
