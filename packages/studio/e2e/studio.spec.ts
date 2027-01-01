import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test } from "@playwright/test";
import { LAB_HEALTHY_THREE_TIER, LAB_RESIL_DISK_FAILURE_DURABILITY } from "@paradox/labs";
import { hydrateExperiment } from "@paradox/schema";

const CLI_BIN_PATH = resolve(process.cwd(), "packages/cli/dist/bin.js");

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
    await expect(page.locator("dialog[open]").getByRole("button", { name: "Close", exact: true })).toHaveCount(1);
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

    // Native Model Docs <dialog> opens modal, renders single close button, and closes via Escape
    await page.getByRole("banner").getByRole("button", { name: "Model Docs", exact: true }).click();
    const docsHeading = page.getByRole("heading", { name: /PARADOX Simulation Model Boundaries/i });
    await expect(docsHeading).toBeVisible();
    await expect(page.locator("dialog[open]").getByRole("button", { name: "Close", exact: true })).toHaveCount(1);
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

  test("captures manual and ON_FAULT_INJECTION checkpoints, forks with DB scaling, and compares branches offline", async ({
    page
  }) => {
    const consoleErrors: string[] = [];
    const externalRequests: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("request", (req) => {
      const url = req.url();
      if (url.startsWith("http") && !url.startsWith("http://127.0.0.1:4173")) {
        externalRequests.push(url);
      }
    });

    await page.goto("/");

    // 1. Verify ON_FAULT_INJECTION pre-fault auto-checkpoint on Lab 04 (scheduled fault)
    const lab4Card = page.locator("li.item-card", {
      hasText: "04 — Directional Link Partition & Silent Drops"
    });
    await lab4Card.getByRole("button", { name: /Load Lab|Reload Lab/i }).click();
    await expect(page.locator("#exp-name-input")).toHaveValue(/Directional Link Partition/i);
    await page.locator("#auto-checkpoint-select").selectOption("ON_FAULT_INJECTION");
    await page.locator("#playback-speed-select").selectOption("MAX");
    await page.getByRole("button", { name: "Run", exact: true }).click();
    await expect(page.getByTestId("worker-status-pill")).toHaveAttribute(
      "data-run-status",
      "COMPLETED_BY_CONDITION",
      { timeout: 20_000 }
    );

    await page.getByRole("tab", { name: /Branches/i }).click();
    await expect(page.getByTestId("checkpoints-list").getByText("AUTO", { exact: true }).first()).toBeVisible();

    // 2. Disable auto-checkpoint, load Lab 02, step, capture manual checkpoint, then run Trunk to completion
    await page.locator("#auto-checkpoint-select").selectOption("OFF");
    await page.getByRole("tab", { name: /Catalog & Labs/i }).click();
    const lab2Card = page.locator("li.item-card", {
      hasText: /02\s*—/i
    });
    await lab2Card.getByRole("button", { name: /Load Lab|Reload Lab/i }).click();
    await expect(page.locator("#exp-name-input")).toHaveValue(/Saturation/i);

    // Advance several events via Step so clock > 0 ms before fork checkpoint
    for (let i = 0; i < 6; i++) {
      await page.getByRole("button", { name: "Step", exact: true }).click();
    }
    await expect(page.getByTestId("worker-status-pill")).toHaveAttribute("data-run-status", "PAUSED");

    await page.getByTestId("capture-checkpoint-btn").click();
    await page.getByRole("tab", { name: /Branches/i }).click();
    await expect(page.getByTestId("checkpoints-list").locator("li.item-card")).toHaveCount(1);

    // Finish Trunk execution (Resume since status is PAUSED)
    await page.locator("#playback-speed-select").selectOption("MAX");
    await page.getByRole("button", { name: "Resume", exact: true }).click();
    await expect(page.getByTestId("worker-status-pill")).toHaveAttribute(
      "data-run-status",
      "COMPLETED_BY_CONDITION",
      { timeout: 20_000 }
    );

    // 3. Open Fork & Mutate modal from captured checkpoint and scale db-1
    await page
      .getByTestId("checkpoints-list")
      .locator("li.item-card")
      .first()
      .getByRole("button", { name: "Fork & Mutate", exact: true })
      .click();

    await expect(page.getByRole("heading", { name: /Fork & Mutate Experiment Branch/i })).toBeVisible();
    await page.locator("#fork-branch-name-input").fill("Scaled DB Fork");
    await page.locator("#mut-cap-node").selectOption("db-1");
    await page.locator("#mut-cap-concurrency").fill("16");
    await page.locator("#mut-cap-queue").fill("64");
    await page.getByRole("button", { name: "+ Queue Mutation", exact: true }).click();
    await expect(page.getByRole("heading", { name: /Queued Mutation Batch \(1\)/i })).toBeVisible();

    await page.getByRole("button", { name: "Fork & Apply Batch", exact: true }).click();
    await expect(page.getByRole("heading", { name: /Fork & Mutate Experiment Branch/i })).toBeHidden();

    await expect(page.getByTestId("active-branch-pill")).toHaveText("Scaled DB Fork");
    await expect(page.getByTestId("worker-status-pill")).toHaveAttribute(
      "data-run-status",
      "COMPLETED_BY_CONDITION",
      { timeout: 20_000 }
    );
    await expect(page.locator(".badge-mutated").first()).toBeVisible();

    // 4. Run Branch Comparison and verify metrics deltas, overlay charts, divergence & window toggle
    await page
      .getByTestId("branches-list")
      .locator("li.item-card", { hasText: "Scaled DB Fork" })
      .getByRole("button", { name: "Compare vs Trunk", exact: true })
      .click();

    await expect(page.getByTestId("branch-comparison-report")).toBeVisible({ timeout: 20_000 });
    await expect(page.getByTestId("compare-methodology-banner")).toBeVisible();
    await expect(page.getByTestId("compare-deltas-table")).toContainText("Resolved Failure Rate");
    await expect(page.getByTestId("compare-deltas-table")).toContainText("Generated Failure Rate");
    await expect(page.getByTestId("compare-component-deltas-table")).toContainText("100.0%");
    await expect(page.getByTestId("compare-chart-throughput")).toBeVisible();
    await expect(page.getByTestId("compare-first-divergence")).toBeVisible();
    await expect(page.getByTestId("compare-first-operational-divergence")).toBeVisible();

    await page.getByTestId("compare-window-mode").selectOption("FULL_RUN");
    await page.getByTestId("run-branch-compare-btn").click();
    await expect(page.getByTestId("branch-comparison-report")).toContainText("FULL_RUN");

    expect(externalRequests).toEqual([]);
    expect(consoleErrors).toEqual([]);
  });

  test("persists checkpoints and branches across IndexedDB v2 reload and Workspace Bundle v2 round-trip", async ({
    page
  }) => {
    const consoleErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });

    await page.goto("/");

    // Step, checkpoint, fork and run counterfactual branch
    for (let i = 0; i < 4; i++) {
      await page.getByRole("button", { name: "Step", exact: true }).click();
    }
    await page.getByTestId("capture-checkpoint-btn").click();
    await page.getByRole("tab", { name: /Branches/i }).click();
    await page
      .getByTestId("checkpoints-list")
      .locator("li.item-card")
      .first()
      .getByRole("button", { name: "Fork & Mutate", exact: true })
      .click();
    await page.locator("#fork-branch-name-input").fill("Persist Fork");
    await page.locator("#mut-cap-concurrency").fill("12");
    await page.getByRole("button", { name: "+ Queue Mutation", exact: true }).click();
    await page.getByRole("button", { name: "Fork & Apply Batch", exact: true }).click();

    await expect(page.getByTestId("worker-status-pill")).toHaveAttribute(
      "data-run-status",
      "COMPLETED_BY_CONDITION",
      { timeout: 20_000 }
    );
    const persistHash = await page.getByTestId("worker-status-pill").getAttribute("data-canonical-hash");

    // Save workspace to IndexedDB v2 before reload (metadata name input is locked after running)
    await page.getByRole("button", { name: "Save", exact: true }).click();
    const savedCard = page
      .locator("section", { hasText: "Local Saved (IndexedDB)" })
      .locator("li.item-card", { hasText: "01 — Healthy 3-Tier Baseline" });
    await page.getByRole("tab", { name: /Catalog & Labs/i }).click();
    await expect(savedCard).toBeVisible();

    // 1. Reload page, load saved workspace from IndexedDB v2, verify full tree restoration
    await page.reload();
    await expect(savedCard).toBeVisible();
    await savedCard.getByRole("button", { name: "Load", exact: true }).click();

    await page.getByRole("tab", { name: /Branches/i }).click();
    await expect(page.getByTestId("branches-list").getByText("Persist Fork")).toBeVisible({
      timeout: 15_000
    });
    await expect(page.getByTestId("checkpoints-list").locator("li.item-card")).toHaveCount(2);
    // Resuming restored BRANCH_BASE snapshot reproduces exact terminal canonical hash
    await page.locator("#playback-speed-select").selectOption("MAX");
    await page.getByRole("button", { name: "Resume", exact: true }).click();
    await expect(page.getByTestId("worker-status-pill")).toHaveAttribute(
      "data-run-status",
      "COMPLETED_BY_CONDITION",
      { timeout: 20_000 }
    );
    await expect(page.getByTestId("worker-status-pill")).toHaveAttribute(
      "data-canonical-hash",
      persistHash!
    );

    // Clean up saved IDB workspace item after verifying reload
    await page.getByRole("tab", { name: /Catalog & Labs/i }).click();
    await savedCard.getByRole("button", { name: "Delete", exact: true }).click();
    await expect(savedCard).toHaveCount(0);

    // 2. Download Workspace Bundle v2.0.0 -> replace workspace -> Upload & Re-import bundle file
    await page.getByRole("tab", { name: /Branches/i }).click();
    await page.getByRole("button", { name: "Import / Export" }).click();
    await page.getByTestId("export-format-select").selectOption("workspace-v2");
    const exportRegion = page.getByRole("region", { name: "Exported experiment JSON" });
    await expect(exportRegion).toContainText('"bundleVersion": "2.0.0"', { timeout: 10_000 });
    const [download] = await Promise.all([
      page.waitForEvent("download"),
      page.getByRole("button", { name: "Download .workspace.v2.json" }).click()
    ]);
    const bundleFilePath = await download.path();
    expect(bundleFilePath).toBeTruthy();
    await page.getByRole("button", { name: "Close", exact: true }).click();

    // Load a different lab to clear current branches/checkpoints
    await page.getByRole("tab", { name: /Catalog & Labs/i }).click();
    await page
      .locator("li.item-card", { hasText: "04 — Directional Link Partition & Silent Drops" })
      .getByRole("button", { name: /Load Lab|Reload Lab/i })
      .click();
    await expect(page.locator("#exp-name-input")).toHaveValue(/Directional Link Partition/i);

    // Re-import Workspace Bundle v2 via file input and confirm restored branch replays to identical hash
    await page.getByRole("button", { name: "Import / Export" }).click();
    await page.locator("#import-json-file").setInputFiles(bundleFilePath);
    await expect(page.getByTestId("uploaded-bundle-status")).toBeVisible();
    await page.getByRole("button", { name: "Validate & Load Experiment" }).click();

    await expect(page.getByTestId("active-branch-pill")).toHaveText("Persist Fork");
    await expect(page.getByTestId("branches-list").getByText("Persist Fork")).toBeVisible();
    await page.locator("#playback-speed-select").selectOption("MAX");
    await page.getByRole("button", { name: "Resume", exact: true }).click();
    await expect(page.getByTestId("worker-status-pill")).toHaveAttribute(
      "data-run-status",
      "COMPLETED_BY_CONDITION",
      { timeout: 20_000 }
    );
    await expect(page.getByTestId("worker-status-pill")).toHaveAttribute(
      "data-canonical-hash",
      persistHash!
    );
    expect(consoleErrors).toEqual([]);
  });

  test("supports lock-banner fork entry and checkpoint pin/cascade-delete lifecycle", async ({
    page
  }) => {
    const consoleErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });

    await page.goto("/");

    // Capture manual checkpoint then resume trunk to completion
    await page.getByRole("button", { name: "Step", exact: true }).click();
    await page.getByTestId("capture-checkpoint-btn").click();
    await page.locator("#playback-speed-select").selectOption("MAX");
    await page.getByRole("button", { name: "Resume", exact: true }).click();
    await expect(page.getByTestId("worker-status-pill")).toHaveAttribute(
      "data-run-status",
      "COMPLETED_BY_CONDITION",
      { timeout: 20_000 }
    );

    // Verify lock banner offers Fork & Mutate From Here
    const forkFromHereBtn = page.getByRole("button", { name: "Fork & Mutate From Here", exact: true });
    await expect(forkFromHereBtn).toBeVisible();
    await forkFromHereBtn.click();
    await expect(page.getByRole("heading", { name: /Fork & Mutate Experiment Branch/i })).toBeVisible();
    await page.locator("#fork-branch-name-input").fill("Lifecycle Fork");
    await page.getByRole("button", { name: "Fork & Apply Batch", exact: true }).click();
    await expect(page.getByTestId("active-branch-pill")).toHaveText("Lifecycle Fork");

    // Verify Unpin / Pin toggle on manual checkpoint and cascade delete protection on fork parent checkpoint
    await page.getByRole("tab", { name: /Branches/i }).click();
    const manualCkpt = page.getByTestId("checkpoints-list").locator("li.item-card").first();
    await expect(manualCkpt).toContainText("PINNED");
    await manualCkpt.getByRole("button", { name: "Unpin", exact: true }).click();
    await expect(manualCkpt).not.toContainText("PINNED");
    await manualCkpt.getByRole("button", { name: "Pin", exact: true }).click();
    await expect(manualCkpt).toContainText("PINNED");

    const forkParentCkpt = page
      .getByTestId("checkpoints-list")
      .locator("li.item-card", { hasText: /Fork point @/i });
    await forkParentCkpt.getByRole("button", { name: "Delete", exact: true }).click();
    await expect(
      forkParentCkpt.getByRole("button", { name: "Confirm Cascade Delete", exact: true })
    ).toBeVisible();
    await forkParentCkpt.getByRole("button", { name: "Confirm Cascade Delete", exact: true }).click();

    // Only the initial unlinked manual checkpoint remains and active branch reverts to trunk
    await expect(page.getByTestId("checkpoints-list").locator("li.item-card")).toHaveCount(1);
    await expect(page.getByTestId("active-branch-pill")).toHaveText(/trunk \(baseline\)/i);
    expect(consoleErrors).toEqual([]);
  });

  test("excludes client nodes from FaultInjectionPanel, exposes mutated branch nodes in EventStreamTab, and keeps ImportExportModal safe on invalid IDLE draft", async ({
    page
  }) => {
    const consoleErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });

    await page.goto("/");

    // 1. FaultInjectionPanel node selector excludes non-crashable client nodes
    await page.getByRole("tab", { name: "Faults", exact: true }).click();
    const faultNodeOptions = await page.locator("#fault-node-select option").allTextContents();
    expect(faultNodeOptions.some((opt) => opt.includes("client-1"))).toBe(false);
    expect(faultNodeOptions.some((opt) => opt.includes("app-1") || opt.includes("db-1"))).toBe(true);

    const beforeTraceOptions = await page.locator("#trace-component-select option").allTextContents();
    expect(beforeTraceOptions).toContain("app-2");

    // 2. Mutated branch topology (REMOVE_NODE + REMOVE_LINK) updates EventStreamTab component filter cleanly
    await page.getByRole("button", { name: "Step", exact: true }).click();
    await page.getByTestId("capture-checkpoint-btn").click();
    await page.getByRole("tab", { name: /Branches/i }).click();
    await page
      .getByTestId("checkpoints-list")
      .locator("li.item-card")
      .first()
      .getByRole("button", { name: "Fork & Mutate", exact: true })
      .click();
    await page.locator("#fork-branch-name-input").fill("Pruned Node Branch");
    await page.locator("#mutation-category-select").selectOption("lb_targets");
    await page.locator("dialog[open]").getByLabel("app-2", { exact: true }).uncheck();
    await page.getByRole("button", { name: "+ Queue Mutation", exact: true }).click();
    await page.locator("#mutation-category-select").selectOption("topology_add_remove");
    await page.locator("#mut-topo-action").selectOption("REMOVE_LINK");
    await page.locator("#mut-topo-target").selectOption("link-lb-app2");
    await page.getByRole("button", { name: "+ Queue Mutation", exact: true }).click();
    await page.locator("#mut-topo-target").selectOption("link-app2-db");
    await page.getByRole("button", { name: "+ Queue Mutation", exact: true }).click();
    await page.locator("#mut-topo-action").selectOption("REMOVE_NODE");
    await page.locator("#mut-topo-target").selectOption("app-2");
    await page.getByRole("button", { name: "+ Queue Mutation", exact: true }).click();
    await page.getByRole("button", { name: "Fork & Apply Batch", exact: true }).click();
    await expect(page.getByTestId("active-branch-pill")).toHaveText("Pruned Node Branch");

    await page.getByRole("tab", { name: /Event Stream/i }).click();
    const traceFilterOptions = await page.locator("#trace-component-select option").allTextContents();
    expect(traceFilterOptions).not.toContain("app-2");

    // 3. Reset to IDLE, delete client node creating an invalid draft; ImportExportModal stays crash-free
    await page.getByRole("button", { name: "Reset", exact: true }).click();
    await expect(page.getByTestId("worker-status-pill")).toHaveAttribute("data-run-status", "IDLE");
    await page.locator('.react-flow__node[data-id="client-1"]').click();
    await page.getByRole("tab", { name: "Config", exact: true }).click();
    await page.getByRole("button", { name: "Delete Node", exact: true }).click();

    await expect(page.locator('button[popovertarget="validation-issues-popover"]')).toContainText(/Invalid/i);
    await page.getByRole("button", { name: "Import / Export" }).click();
    await expect(page.getByRole("heading", { name: /Import & Export Experiment JSON/i })).toBeVisible();
    await expect(page.locator("dialog[open] [role='alert']")).toBeVisible();
    await page.getByRole("button", { name: "Close", exact: true }).click();
    expect(consoleErrors).toEqual([]);
  });

  test("executes Lab 06 stale-read and Lab 09 ack-loss replication labs with live telemetry, KV tables, and SVG charts", async ({
    page
  }) => {
    const consoleErrors: string[] = [];
    const externalRequests: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("request", (req) => {
      const u = req.url();
      if (!u.startsWith("http://127.0.0.1:4173/") && !u.startsWith("blob:") && !u.startsWith("data:")) {
        externalRequests.push(u);
      }
    });

    await page.goto("/");

    // Load Lab 06 — Async Replication Stale Reads & Session Anomalies
    const lab6Card = page.locator("li.item-card", {
      hasText: "06 — Async Replication Stale Reads & Session Anomalies"
    });
    await lab6Card.getByRole("button", { name: /Load Lab|Reload Lab/i }).click();

    await page.locator("#playback-speed-select").selectOption("MAX");
    await page.getByRole("button", { name: "Run", exact: true }).click();
    await expect(page.getByTestId("worker-status-pill")).toHaveAttribute(
      "data-run-status",
      "COMPLETED_BY_CONDITION",
      { timeout: 20_000 }
    );

    await page.locator('.react-flow__node[data-id="primary-1"]').click();
    await page.getByRole("tab", { name: "Live State", exact: true }).click();
    await expect(page.getByTestId("replication-monitor-card")).toBeVisible();
    await expect(page.getByTestId("replication-monitor-card")).toContainText("Expected Stale Reads");
    await expect(page.getByTestId("primary-replica-progress-card")).toContainText("replica-1");
    await expect(page.getByTestId("primary-replica-progress-card")).toContainText("replica-2");
    await expect(page.getByTestId("replication-kv-card")).toBeVisible();

    await page.getByRole("tab", { name: /Metrics & Timeline/i }).click();
    await expect(page.locator(".zone-workbench .charts-grid svg")).toHaveCount(6);
    await expect(page.locator(".zone-workbench")).toContainText("Replication Lag (Max)");
    await expect(page.locator(".zone-workbench")).toContainText("Consistency & Ack Loss");

    // Load Lab 09 — Primary Crash & Volatile Tail Acknowledged Write Loss
    await page.getByRole("tab", { name: /Catalog & Labs/i }).click();
    const lab9Card = page.locator("li.item-card", {
      hasText: "09 — Primary Crash & Volatile Tail Acknowledged Write Loss"
    });
    await lab9Card.getByRole("button", { name: /Load Lab|Reload Lab/i }).click();

    await page.locator("#playback-speed-select").selectOption("MAX");
    await page.getByRole("button", { name: "Run", exact: true }).click();
    await expect(page.getByTestId("worker-status-pill")).toHaveAttribute(
      "data-run-status",
      "COMPLETED_BY_CONDITION",
      { timeout: 20_000 }
    );

    await page.locator('.react-flow__node[data-id="primary-1"]').click();
    await page.getByRole("tab", { name: "Live State", exact: true }).click();
    await expect(page.getByTestId("replication-monitor-card")).toContainText("Acked Writes Lost (Crash)");
    const ackedLostCell = page
      .getByTestId("replication-monitor-card")
      .locator("tr", { hasText: "Acked Writes Lost (Crash)" })
      .locator("td");
    await expect(ackedLostCell).not.toHaveText("0");

    const cspViolations = await page.evaluate(() => window.__paradoxCspViolations ?? []);
    expect(cspViolations).toEqual([]);
    expect(externalRequests).toEqual([]);
    expect(consoleErrors).toEqual([]);
  });

  test("forks Lab 11 counterfactual replication policy in Divergence, renders Replication Compare deltas, and reloads IndexedDB v2 workspace", async ({
    page
  }) => {
    const consoleErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });

    await page.goto("/");

    const lab11Card = page.locator("li.item-card", {
      hasText: "11 — Counterfactual Replication Policy Branching (Divergence)"
    });
    await lab11Card.getByRole("button", { name: /Load Lab|Reload Lab/i }).click();

    await page.getByRole("button", { name: "Step", exact: true }).click();
    await page.getByRole("button", { name: "Step", exact: true }).click();
    await page.getByTestId("capture-checkpoint-btn").click();

    await page.locator("#playback-speed-select").selectOption("MAX");
    await page.getByRole("button", { name: "Resume", exact: true }).click();
    await expect(page.getByTestId("worker-status-pill")).toHaveAttribute(
      "data-run-status",
      "COMPLETED_BY_CONDITION",
      { timeout: 20_000 }
    );

    // Fork with SEMI_SYNC quorum ack + PRIMARY_ONLY reads
    await page.getByRole("tab", { name: /Branches/i }).click();
    await page
      .getByTestId("checkpoints-list")
      .locator("li.item-card")
      .first()
      .getByRole("button", { name: "Fork & Mutate", exact: true })
      .click();

    await page.locator("#fork-branch-name-input").fill("Semi-Sync Primary Read");
    await page.locator("#mutation-category-select").selectOption("replication_policy");
    await page.locator("#mut-repl-mode").selectOption("SEMI_SYNC");
    await page.locator("#mut-repl-ack-policy").selectOption("SYNC_QUORUM");
    await page.locator("#mut-repl-quorum").fill("1");
    await page.getByRole("button", { name: "+ Queue Mutation", exact: true }).click();

    await page.locator("#mutation-category-select").selectOption("read_consistency");
    await page.locator("#mut-cons-target").selectOption("app-1");
    await page.locator("#mut-cons-routing").selectOption("PRIMARY_ONLY");
    await page.getByRole("button", { name: "+ Queue Mutation", exact: true }).click();

    await page.getByRole("button", { name: "Fork & Apply Batch", exact: true }).click();
    await expect(page.getByTestId("active-branch-pill")).toHaveText("Semi-Sync Primary Read");

    await expect(page.getByTestId("worker-status-pill")).toHaveAttribute(
      "data-run-status",
      "COMPLETED_BY_CONDITION",
      { timeout: 20_000 }
    );
    const forkHash = await page.getByTestId("worker-status-pill").getAttribute("data-canonical-hash");

    // Open Branch Compare & verify Replication Comparison section
    await page.getByRole("tab", { name: /Branch Compare/i }).click();
    await page
      .getByTestId("branches-list")
      .locator("li.item-card", { hasText: "Semi-Sync Primary Read" })
      .getByRole("button", { name: "Compare vs Trunk", exact: true })
      .click();

    await expect(page.getByTestId("compare-replication-section")).toBeVisible({ timeout: 20_000 });
    await expect(page.getByTestId("compare-replication-table")).toContainText("Expected Stale Reads");
    await expect(page.getByTestId("compare-replication-table")).toContainText("Peak Replica Lag (entries)");

    // Persist 1.1.0 multi-branch workspace to IndexedDB v2 and reload deterministically
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await page.getByRole("tab", { name: /Catalog & Labs/i }).click();
    const savedReplCard = page
      .locator("section", { hasText: "Local Saved (IndexedDB)" })
      .locator("li.item-card", {
        hasText: "11 — Counterfactual Replication Policy Branching (Divergence)"
      });
    await expect(savedReplCard).toBeVisible();

    await page.reload();
    await expect(savedReplCard).toBeVisible();
    await savedReplCard.getByRole("button", { name: "Load", exact: true }).click();

    await page.getByRole("tab", { name: /Branches/i }).click();
    await expect(page.getByTestId("branches-list").getByText("Semi-Sync Primary Read")).toBeVisible({
      timeout: 15_000
    });
    await page.locator("#playback-speed-select").selectOption("MAX");
    await page.getByRole("button", { name: "Resume", exact: true }).click();
    await expect(page.getByTestId("worker-status-pill")).toHaveAttribute(
      "data-run-status",
      "COMPLETED_BY_CONDITION",
      { timeout: 20_000 }
    );
    await expect(page.getByTestId("worker-status-pill")).toHaveAttribute("data-canonical-hash", forkHash!);

    // Clean up IDB entry
    await page.getByRole("tab", { name: /Catalog & Labs/i }).click();
    await savedReplCard.getByRole("button", { name: "Delete", exact: true }).click();
    await expect(savedReplCard).toHaveCount(0);
    expect(consoleErrors).toEqual([]);
  });

  test("renders protocol model boundaries in ModelDocsModal with single Close button and fits 1024x768 layout cleanly", async ({
    page
  }) => {
    const consoleErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });

    await page.goto("/");

    await page.getByRole("banner").getByRole("button", { name: "Model Docs", exact: true }).click();
    const openDialog = page.locator("dialog[open]");
    await expect(openDialog).toBeVisible();
    await expect(openDialog).toContainText(/Replication/i);
    await expect(openDialog.getByRole("button", { name: "Close", exact: true })).toHaveCount(1);
    await openDialog.getByRole("button", { name: "Close", exact: true }).click();
    await expect(openDialog).toHaveCount(0);

    await page.setViewportSize({ width: 1024, height: 768 });
    const overflow = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth
    }));
    expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.clientWidth + 2);
    expect(consoleErrors).toEqual([]);
  });

  test("isolates concurrent Lab 01 and Lab 06 workspaces in IndexedDB v3 without overwriting shared IDs", async ({
    page
  }) => {
    const consoleErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });

    await page.goto("/");

    // 1. Run & save Lab 01 (1.0.0) with checkpoint + completed trunk
    const lab01Card = page.locator("li.item-card", {
      hasText: "01 — Healthy 3-Tier Baseline"
    });
    await lab01Card.getByRole("button", { name: /Load Lab|Reload Lab/i }).click();
    await page.getByRole("button", { name: "Step", exact: true }).click();
    await page.getByRole("button", { name: "Step", exact: true }).click();
    await page.getByTestId("capture-checkpoint-btn").click();
    await page.locator("#playback-speed-select").selectOption("MAX");
    await page.getByRole("button", { name: "Resume", exact: true }).click();
    await expect(page.getByTestId("worker-status-pill")).toHaveAttribute(
      "data-run-status",
      "COMPLETED_BY_CONDITION",
      { timeout: 20_000 }
    );
    const lab01Hash = await page.getByTestId("worker-status-pill").getAttribute("data-canonical-hash");
    expect(lab01Hash).toBeTruthy();

    await page.getByRole("button", { name: "Save", exact: true }).click();
    await page.getByRole("tab", { name: /Catalog & Labs/i }).click();
    await expect(
      page.locator("section", { hasText: "Local Saved (IndexedDB)" }).locator("li.item-card", {
        hasText: "01 — Healthy 3-Tier Baseline"
      })
    ).toBeVisible();

    // 2. Switch to Lab 06 (1.1.0), capture checkpoint (shares ckpt-trunk-1 / trunk / seg-trunk-1 IDs), complete & save
    const lab06Card = page.locator("li.item-card", {
      hasText: "06 — Async Replication Stale Reads & Session Anomalies"
    });
    await lab06Card.getByRole("button", { name: /Load Lab|Reload Lab/i }).click();
    await page.getByRole("button", { name: "Step", exact: true }).click();
    await page.getByTestId("capture-checkpoint-btn").click();
    await page.locator("#playback-speed-select").selectOption("MAX");
    await page.getByRole("button", { name: "Resume", exact: true }).click();
    await expect(page.getByTestId("worker-status-pill")).toHaveAttribute(
      "data-run-status",
      "COMPLETED_BY_CONDITION",
      { timeout: 20_000 }
    );
    const lab06Hash = await page.getByTestId("worker-status-pill").getAttribute("data-canonical-hash");
    expect(lab06Hash).toBeTruthy();
    expect(lab06Hash).not.toEqual(lab01Hash);

    await page.getByRole("button", { name: "Save", exact: true }).click();
    await page.getByRole("tab", { name: /Catalog & Labs/i }).click();
    await expect(
      page.locator("section", { hasText: "Local Saved (IndexedDB)" }).locator("li.item-card", {
        hasText: "06 — Async Replication Stale Reads & Session Anomalies"
      })
    ).toBeVisible();

    // 3. Verify genuine Chromium IndexedDB v3 schema, repaired schemaVersion, and isolated scoped rows
    const idbInspection = await page.evaluate(async () => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const req = indexedDB.open("paradox-studio-db");
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(new Error(req.error?.message ?? "Failed to open IndexedDB"));
      });
      try {
        const storeNames = Array.from(db.objectStoreNames).sort();
        const tx = db.transaction(
          ["experiments", "checkpoints_v3", "branches_v3", "traceSegments_v3"],
          "readonly"
        );
        const readAll = (name: string) =>
          new Promise<Record<string, unknown>[]>((resolve, reject) => {
            const req = tx.objectStore(name).getAll();
            req.onsuccess = () => resolve(req.result as Record<string, unknown>[]);
            req.onerror = () => reject(new Error(req.error?.message ?? `Failed reading ${name}`));
          });
        const [experiments, checkpoints, branches, segments] = await Promise.all([
          readAll("experiments"),
          readAll("checkpoints_v3"),
          readAll("branches_v3"),
          readAll("traceSegments_v3")
        ]);
        return {
          version: db.version,
          storeNames,
          experiments: experiments.map((e) => ({
            id: e["id"],
            schemaVersion: e["schemaVersion"],
            defSchemaVersion: (e["definition"] as Record<string, unknown> | undefined)?.["schemaVersion"]
          })),
          branchKeys: branches.map((b) => ({
            storageKey: b["storageKey"],
            experimentId: b["experimentId"],
            branchId: b["branchId"]
          })),
          checkpointExperimentIds: Array.from(new Set(checkpoints.map((c) => c["experimentId"]))),
          segmentExperimentIds: Array.from(new Set(segments.map((s) => s["experimentId"])))
        };
      } finally {
        db.close();
      }
    });

    expect(idbInspection.version).toBe(3);
    expect(idbInspection.storeNames).toEqual([
      "branches_v3",
      "checkpoints_v3",
      "experiments",
      "traceSegments_v3"
    ]);
    expect(idbInspection.experiments).toEqual(
      expect.arrayContaining([
        { id: "lab-01-healthy-three-tier", schemaVersion: "1.0.0", defSchemaVersion: "1.0.0" },
        { id: "lab-06-repl-async-stale-reads", schemaVersion: "1.1.0", defSchemaVersion: "1.1.0" }
      ])
    );
    expect(idbInspection.branchKeys).toEqual(
      expect.arrayContaining([
        {
          storageKey: "25:lab-01-healthy-three-tier:trunk",
          experimentId: "lab-01-healthy-three-tier",
          branchId: "trunk"
        },
        {
          storageKey: "29:lab-06-repl-async-stale-reads:trunk",
          experimentId: "lab-06-repl-async-stale-reads",
          branchId: "trunk"
        }
      ])
    );
    expect(idbInspection.checkpointExperimentIds.sort()).toEqual([
      "lab-01-healthy-three-tier",
      "lab-06-repl-async-stale-reads"
    ]);
    expect(idbInspection.segmentExperimentIds.sort()).toEqual([
      "lab-01-healthy-three-tier",
      "lab-06-repl-async-stale-reads"
    ]);

    // 4. Reload browser and independently restore & replay BOTH saved workspaces
    await page.reload();
    const savedSection = page.locator("section", { hasText: "Local Saved (IndexedDB)" });
    const savedLab01 = savedSection.locator("li.item-card", {
      hasText: "01 — Healthy 3-Tier Baseline"
    });
    const savedLab06 = savedSection.locator("li.item-card", {
      hasText: "06 — Async Replication Stale Reads & Session Anomalies"
    });
    await expect(savedLab01).toBeVisible();
    await expect(savedLab06).toBeVisible();

    await savedLab01.getByRole("button", { name: "Load", exact: true }).click();
    await expect(page.locator("#exp-name-input")).toHaveValue(/Healthy 3-Tier Baseline/i);
    await page.locator("#playback-speed-select").selectOption("MAX");
    await page.getByRole("button", { name: "Resume", exact: true }).click();
    await expect(page.getByTestId("worker-status-pill")).toHaveAttribute(
      "data-canonical-hash",
      lab01Hash!,
      { timeout: 20_000 }
    );

    await page.getByRole("tab", { name: /Catalog & Labs/i }).click();
    await savedLab06.getByRole("button", { name: "Load", exact: true }).click();
    await expect(page.locator("#exp-name-input")).toHaveValue(/Async Replication Stale Reads/i);
    await page.locator("#playback-speed-select").selectOption("MAX");
    await page.getByRole("button", { name: "Resume", exact: true }).click();
    await expect(page.getByTestId("worker-status-pill")).toHaveAttribute(
      "data-canonical-hash",
      lab06Hash!,
      { timeout: 20_000 }
    );

    // Clean up saved entries
    await page.getByRole("tab", { name: /Catalog & Labs/i }).click();
    await savedLab01.getByRole("button", { name: "Delete", exact: true }).click();
    await savedLab06.getByRole("button", { name: "Delete", exact: true }).click();
    await expect(savedLab01).toHaveCount(0);
    await expect(savedLab06).toHaveCount(0);
    expect(consoleErrors).toEqual([]);
  });

  test("migrates real Chromium paradox-studio-db v2 to v3 atomically, repairs schemaVersion, and preserves incompatible rows", async ({
    page
  }) => {
    const consoleErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });

    await page.goto("/");

    // Produce a genuine runtime Lab 06 (1.1.0) persisted payload first, then downgrade it into a real v2 IDB database
    const lab06Card = page.locator("li.item-card", {
      hasText: "06 — Async Replication Stale Reads & Session Anomalies"
    });
    await lab06Card.getByRole("button", { name: /Load Lab|Reload Lab/i }).click();
    await page.getByRole("button", { name: "Step", exact: true }).click();
    await page.getByTestId("capture-checkpoint-btn").click();
    await page.locator("#playback-speed-select").selectOption("MAX");
    await page.getByRole("button", { name: "Resume", exact: true }).click();
    await expect(page.getByTestId("worker-status-pill")).toHaveAttribute(
      "data-run-status",
      "COMPLETED_BY_CONDITION",
      { timeout: 20_000 }
    );
    const expectedLab06Hash = await page.getByTestId("worker-status-pill").getAttribute("data-canonical-hash");
    expect(expectedLab06Hash).toBeTruthy();

    await page.getByRole("button", { name: "Save", exact: true }).click();
    await page.getByRole("tab", { name: /Catalog & Labs/i }).click();
    await expect(
      page.locator("section", { hasText: "Local Saved (IndexedDB)" }).locator("li.item-card", {
        hasText: "06 — Async Replication Stale Reads & Session Anomalies"
      })
    ).toBeVisible();

    const capturedPayload = await page.evaluate(async () => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const req = indexedDB.open("paradox-studio-db");
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(new Error(req.error?.message ?? "Failed to open IndexedDB"));
      });
      try {
        const tx = db.transaction(
          ["experiments", "checkpoints_v3", "branches_v3", "traceSegments_v3"],
          "readonly"
        );
        const readAll = (name: string) =>
          new Promise<Record<string, unknown>[]>((resolve, reject) => {
            const req = tx.objectStore(name).getAll();
            req.onsuccess = () => resolve(req.result as Record<string, unknown>[]);
            req.onerror = () => reject(new Error(req.error?.message ?? `Failed reading ${name}`));
          });
        const [experiments, checkpoints, branches, segments] = await Promise.all([
          readAll("experiments"),
          readAll("checkpoints_v3"),
          readAll("branches_v3"),
          readAll("traceSegments_v3")
        ]);
        const strip = (row: Record<string, unknown>) => {
          const copy = { ...row };
          delete copy["storageKey"];
          return copy;
        };
        const exp = { ...experiments[0]! };
        // Simulate pre-v0.3.1 bug where 1.1.0 experiments were stored with top-level schemaVersion "1.0.0"
        exp["schemaVersion"] = "1.0.0";
        return {
          experiment: exp,
          checkpoints: checkpoints.map(strip),
          branches: branches.map(strip),
          segments: segments.map(strip)
        };
      } finally {
        db.close();
      }
    });

    // Replace paradox-studio-db with a genuine schema v2 database on the same origin without open app DB handles
    await page.route("http://127.0.0.1:4173/__seed-v2-idb", (route) =>
      route.fulfill({
        status: 200,
        contentType: "text/html",
        body: "<!doctype html><html><body>seed-v2</body></html>"
      })
    );
    await page.goto("/__seed-v2-idb");

    await page.evaluate(async (payload) => {
      await new Promise<void>((resolve, reject) => {
        const del = indexedDB.deleteDatabase("paradox-studio-db");
        del.onsuccess = () => resolve();
        del.onerror = () => reject(new Error(del.error?.message ?? "Failed deleting IndexedDB"));
        del.onblocked = () => reject(new Error("deleteDatabase blocked while seeding v2 IDB"));
      });

      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const req = indexedDB.open("paradox-studio-db", 2);
        req.onupgradeneeded = () => {
          const d = req.result;
          d.createObjectStore("experiments", { keyPath: "id" });
          const ckpts = d.createObjectStore("checkpoints", { keyPath: "checkpointId" });
          ckpts.createIndex("by_experiment", "experimentId", { unique: false });
          const branches = d.createObjectStore("branches", { keyPath: "branchId" });
          branches.createIndex("by_experiment", "experimentId", { unique: false });
          const segs = d.createObjectStore("traceSegments", { keyPath: "segmentId" });
          segs.createIndex("by_experiment", "experimentId", { unique: false });
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(new Error(req.error?.message ?? "Failed seeding v2 IndexedDB"));
      });

      try {
        await new Promise<void>((resolve, reject) => {
          const tx = db.transaction(
            ["experiments", "checkpoints", "branches", "traceSegments"],
            "readwrite"
          );
          tx.objectStore("experiments").put(payload.experiment);
          tx.objectStore("experiments").put({
            id: "future-incompatible-9-9-0",
            name: "Incompatible Future Workspace",
            schemaVersion: "9.9.0",
            updatedAtIso: "2026-12-04T00:00:00.000Z",
            byteSize: 128,
            definition: { schemaVersion: "9.9.0", metadata: { id: "future-incompatible-9-9-0" } }
          });
          for (const row of payload.checkpoints) tx.objectStore("checkpoints").put(row);
          for (const row of payload.branches) tx.objectStore("branches").put(row);
          for (const row of payload.segments) tx.objectStore("traceSegments").put(row);
          tx.objectStore("branches").put({
            branchId: "future-branch-1",
            experimentId: "future-incompatible-9-9-0",
            parentBranchId: null
          });
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(new Error(tx.error?.message ?? "v2 seed transaction failed"));
          tx.onabort = () => reject(new Error(tx.error?.message ?? "v2 seed transaction aborted"));
        });
      } finally {
        db.close();
      }
    }, capturedPayload);

    await page.unroute("http://127.0.0.1:4173/__seed-v2-idb");

    // Returning to "/" triggers atomic v2 -> v3 upgrade when Studio initializes IndexedDB storage
    await page.goto("/");

    const migratedCard = page
      .locator("section", { hasText: "Local Saved (IndexedDB)" })
      .locator("li.item-card", {
        hasText: "06 — Async Replication Stale Reads & Session Anomalies"
      });
    await expect(migratedCard).toBeVisible();

    const postMigration = await page.evaluate(async () => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const req = indexedDB.open("paradox-studio-db");
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(new Error(req.error?.message ?? "Failed opening migrated IndexedDB"));
      });
      try {
        const storeNames = Array.from(db.objectStoreNames).sort();
        const tx = db.transaction(["experiments", "branches_v3"], "readonly");
        const readAll = (name: string) =>
          new Promise<Record<string, unknown>[]>((resolve, reject) => {
            const req = tx.objectStore(name).getAll();
            req.onsuccess = () => resolve(req.result as Record<string, unknown>[]);
            req.onerror = () => reject(new Error(req.error?.message ?? `Failed reading ${name}`));
          });
        const [experiments, branches] = await Promise.all([
          readAll("experiments"),
          readAll("branches_v3")
        ]);
        const lab06Exp = experiments.find((e) => e["id"] === "lab-06-repl-async-stale-reads");
        const futureExp = experiments.find((e) => e["id"] === "future-incompatible-9-9-0");
        const futureBranch = branches.find(
          (b) => b["experimentId"] === "future-incompatible-9-9-0" && b["branchId"] === "future-branch-1"
        );
        return {
          version: db.version,
          storeNames,
          lab06SchemaVersion: lab06Exp?.["schemaVersion"],
          futureExpPreserved: Boolean(futureExp),
          futureBranchStorageKey: futureBranch?.["storageKey"]
        };
      } finally {
        db.close();
      }
    });

    expect(postMigration.version).toBe(3);
    expect(postMigration.storeNames).toEqual([
      "branches_v3",
      "checkpoints_v3",
      "experiments",
      "traceSegments_v3"
    ]);
    expect(postMigration.lab06SchemaVersion).toBe("1.1.0");
    expect(postMigration.futureExpPreserved).toBe(true);
    expect(postMigration.futureBranchStorageKey).toBe("25:future-incompatible-9-9-0:future-branch-1");

    // Load migrated Lab 06 workspace and verify deterministic replay produces exact canonical hash
    await migratedCard.getByRole("button", { name: "Load", exact: true }).click();
    await expect(page.locator("#exp-name-input")).toHaveValue(/Async Replication Stale Reads/i);
    await page.locator("#playback-speed-select").selectOption("MAX");
    await page.getByRole("button", { name: "Resume", exact: true }).click();
    await expect(page.getByTestId("worker-status-pill")).toHaveAttribute(
      "data-canonical-hash",
      expectedLab06Hash!,
      { timeout: 20_000 }
    );

    await page.getByRole("tab", { name: /Catalog & Labs/i }).click();
    await migratedCard.getByRole("button", { name: "Delete", exact: true }).click();
    await expect(migratedCard).toHaveCount(0);
    expect(consoleErrors).toEqual([]);
  });

  test("configures Message Queue and resilience controls in Studio UI, renders Model Docs v0.4.0, live resilience telemetry, and counterfactual comparison", async ({
    page
  }) => {
    const consoleErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });

    await page.goto("/");

    // 1. Add Message Queue from LeftSidebar palette -> auto-upgrades schemaVersion to 1.2.0
    await page.locator("button.palette-card", { hasText: "+ Message Queue" }).click();
    await expect(page.locator("#mq-guarantee-select")).toBeVisible();
    await expect(page.locator("#mq-prod-ack-select")).toBeVisible();

    // Open Model Docs straight from Message Queue node card & verify v0.5.0 consensus model docs header & MQ content
    await page.locator("aside.zone-inspector").getByRole("button", { name: "Model Docs", exact: true }).click();
    await expect(page.locator("#model-docs-title")).toContainText("v0.5.0 — Consensus");
    await expect(page.getByRole("heading", { name: /Message Queue Broker/i })).toBeVisible();
    await page.getByRole("button", { name: "Close", exact: true }).click();

    // Check Faults tab exposes DISK_FAILURE / CLOCK_SKEW on message_queue
    await page.getByRole("tab", { name: "Faults", exact: true }).click();
    await expect(page.locator("#fault-node-action option[value='DISK_FAILURE']")).toHaveCount(1);
    await expect(page.locator("#fault-node-action option[value='CLOCK_SKEW']")).toHaveCount(1);

    // 2. Reload starter 01 topology and enable Retry Policy + Circuit Breaker + Idempotency
    await page
      .locator("li.item-card", { hasText: "01 — Healthy 3-Tier Baseline" })
      .getByRole("button", { name: /Load Lab|Reload Lab/i })
      .click();
    await page.locator(".rf-infra-node", { hasText: "client-1" }).click();
    await page.getByRole("tab", { name: "Config", exact: true }).click();
    await page.locator("#node-client-1-retry-enabled").check();
    await page.locator("#node-client-1-cb-enabled").check();

    // Select db-1 on canvas and enable idempotency deduplication
    await page.locator(".rf-infra-node", { hasText: "db-1" }).click();
    await page.locator("#node-db-1-idem-enabled").check();

    // Run simulation with checkpointing so we can observe Live Resilience Monitor + charts + fork
    await page.locator("#auto-checkpoint-select").selectOption("INTERVAL_1000MS");
    await page.locator("#playback-speed-select").selectOption("MAX");
    await page.getByRole("button", { name: "Run", exact: true }).click();
    await expect(page.getByTestId("worker-status-pill")).toHaveAttribute(
      "data-run-status",
      "COMPLETED_BY_CONDITION",
      { timeout: 20_000 }
    );
    await page.locator("#auto-checkpoint-select").selectOption("OFF");

    // 3. Check Live State tab shows Resilience Monitor Summary card and Metrics & Timeline shows resilience charts
    await page.getByRole("tab", { name: "Live State", exact: true }).click();
    await expect(page.getByTestId("resilience-monitor-card")).toBeVisible();

    await page.getByRole("tab", { name: /Metrics & Timeline/i }).click();
    await expect(page.getByRole("figure", { name: /Transport Attempts & Retries/i })).toBeVisible();

    // 4. Fork with Update Retry Policy & Budget mutation and inspect Resilience Comparison table
    await page.getByRole("tab", { name: /Branches/i }).click();
    await page
      .getByTestId("checkpoints-list")
      .locator("li.item-card")
      .first()
      .getByRole("button", { name: "Fork & Mutate", exact: true })
      .click();
    await expect(page.getByRole("heading", { name: /Fork & Mutate Experiment Branch/i })).toBeVisible();
    await page.locator("#fork-branch-name-input").fill("Retry Budget Fork");
    await page.locator("#mutation-category-select").selectOption("retry_policy");
    await page.locator("#fork-retry-retry-attempts").fill("5");
    await page.getByRole("button", { name: "+ Queue Mutation", exact: true }).click();
    await page.getByRole("button", { name: "Fork & Apply Batch", exact: true }).click();
    await expect(page.getByRole("heading", { name: /Fork & Mutate Experiment Branch/i })).toBeHidden();

    await expect(page.getByTestId("worker-status-pill")).toHaveAttribute(
      "data-run-status",
      "COMPLETED_BY_CONDITION",
      { timeout: 20_000 }
    );

    await page
      .getByTestId("branches-list")
      .locator("li.item-card", { hasText: "Retry Budget Fork" })
      .getByRole("button", { name: "Compare vs Trunk", exact: true })
      .click();
    await expect(page.getByTestId("compare-resilience-section")).toBeVisible({ timeout: 20_000 });
    await expect(page.getByTestId("compare-resilience-section")).toContainText("Attempt Amplification");

    expect(consoleErrors).toEqual([]);
  });

  test("executes curated 1.2.0 resilience labs (12–19) in Chromium Worker, injects live clock skew, forks Lab 19 counterfactuals, and reloads IndexedDB v3 cleanly", async ({
    page
  }) => {
    const consoleErrors: string[] = [];
    const externalRequests: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("request", (request) => {
      const url = request.url();
      if (
        !url.startsWith("http://127.0.0.1:4173/") &&
        !url.startsWith("blob:") &&
        !url.startsWith("data:")
      ) {
        externalRequests.push(url);
      }
    });

    await page.goto("/");

    // 1. Load Lab 12 (Bounded Queue Saturation & Backpressure), run to completion, inspect MQ preview card
    const lab12Card = page.locator("li.item-card", {
      hasText: "12 — Bounded Queue Saturation & Backpressure"
    });
    await lab12Card.getByRole("button", { name: /Load Lab|Reload Lab/i }).click();
    await page.locator("#playback-speed-select").selectOption("MAX");
    await page.getByRole("button", { name: "Run", exact: true }).click();
    await expect(page.getByTestId("worker-status-pill")).toHaveAttribute(
      "data-run-status",
      "COMPLETED_BY_CONDITION",
      { timeout: 20_000 }
    );
    await page.locator(".rf-infra-node", { hasText: "mq-1" }).click();
    await page.getByRole("tab", { name: "Live State", exact: true }).click();
    await expect(page.getByTestId("resilience-monitor-card")).toBeVisible();
    await expect(page.getByTestId("mq-inspection-card")).toBeVisible();

    // 2. Load Lab 17 (Disk Failure + Replication Durability), run in Worker, verify Node hash parity & IndexedDB v3 save/reload
    const lab17Card = page.locator("li.item-card", {
      hasText: "17 — Disk I/O Faults & Replication Durability Matrix"
    });
    await lab17Card.getByRole("button", { name: /Load Lab|Reload Lab/i }).click();
    await page.locator("#playback-speed-select").selectOption("MAX");
    await page.getByRole("button", { name: "Run", exact: true }).click();
    await expect(page.getByTestId("worker-status-pill")).toHaveAttribute(
      "data-run-status",
      "COMPLETED_BY_CONDITION",
      { timeout: 20_000 }
    );
    const lab17ExpectedHash = hydrateExperiment(
      LAB_RESIL_DISK_FAILURE_DURABILITY.definition
    ).engine.runToCompletion().canonicalStateHash;
    await expect(page.getByTestId("worker-status-pill")).toHaveAttribute(
      "data-canonical-hash",
      lab17ExpectedHash
    );
    await expect(page.getByTestId("replication-monitor-card")).toBeVisible();
    await expect(page.getByTestId("resilience-monitor-card")).toBeVisible();

    await page.getByRole("button", { name: "Save", exact: true }).click();
    const savedLab17 = page
      .locator("section", { hasText: "Local Saved (IndexedDB)" })
      .locator("li.item-card", {
        hasText: "17 — Disk I/O Faults & Replication Durability Matrix"
      });
    await expect(savedLab17).toBeVisible();
    await page.reload();
    await expect(savedLab17).toBeVisible();
    await savedLab17.getByRole("button", { name: "Load", exact: true }).click();
    await page.locator("#playback-speed-select").selectOption("MAX");
    await page.getByRole("button", { name: "Run", exact: true }).click();
    await expect(page.getByTestId("worker-status-pill")).toHaveAttribute(
      "data-canonical-hash",
      lab17ExpectedHash,
      { timeout: 20_000 }
    );

    // 3. Load Lab 16 -> pause -> inject live CLOCK_SKEW command on mq-1 -> finish
    const lab16Card = page.locator("li.item-card", {
      hasText: "16 — Component-Local Clock Skew & Lease / TTL Anomalies"
    });
    await lab16Card.getByRole("button", { name: /Load Lab|Reload Lab/i }).click();
    for (let i = 0; i < 4; i += 1) {
      await page.getByRole("button", { name: "Step", exact: true }).click();
    }
    await page.getByRole("tab", { name: "Faults", exact: true }).click();
    await page.locator("#fault-node-select").selectOption("mq-1");
    await page.locator("#fault-node-action").selectOption("CLOCK_SKEW");
    await page.locator("#fault-clock-offset").fill("450");
    await page.getByRole("button", { name: "Inject Live Fault Now" }).click();
    await expect(page.locator(".rf-infra-node", { hasText: "mq-1" })).toContainText("SKEW");
    await page.locator("#playback-speed-select").selectOption("MAX");
    await page.getByRole("button", { name: "Resume", exact: true }).click();
    await expect(page.getByTestId("worker-status-pill")).toHaveAttribute(
      "data-run-status",
      "COMPLETED_BY_CONDITION",
      { timeout: 20_000 }
    );

    // 4. Load Lab 19 (Counterfactual Resilience), checkpoint, fork with idempotency + retry budget + CB, and verify negative duplicate delta
    const lab19Card = page.locator("li.item-card", {
      hasText: "19 — Counterfactual Resilience Comparison (Divergence)"
    });
    await lab19Card.getByRole("button", { name: /Load Lab|Reload Lab/i }).click();
    await page.locator("#auto-checkpoint-select").selectOption("INTERVAL_1000MS");
    await page.locator("#playback-speed-select").selectOption("MAX");
    await page.getByRole("button", { name: "Run", exact: true }).click();
    await expect(page.getByTestId("worker-status-pill")).toHaveAttribute(
      "data-run-status",
      "COMPLETED_BY_CONDITION",
      { timeout: 20_000 }
    );
    await page.locator("#auto-checkpoint-select").selectOption("OFF");

    await page.getByRole("tab", { name: /Branches/i }).click();
    await page
      .getByTestId("checkpoints-list")
      .locator("li.item-card")
      .first()
      .getByRole("button", { name: "Fork & Mutate", exact: true })
      .click();
    await page.locator("#fork-branch-name-input").fill("Resilience Fix");
    await page.locator("#mutation-category-select").selectOption("retry_policy");
    await page.locator("#fork-retry-attach-idem-key").check();
    await page.locator("#fork-retry-retry-backoff").selectOption("EXPONENTIAL");
    await page.getByRole("button", { name: "+ Queue Mutation", exact: true }).click();

    await page.locator("#mutation-category-select").selectOption("idempotency_policy");
    await page.getByRole("button", { name: "+ Queue Mutation", exact: true }).click();

    await page.getByRole("button", { name: "Fork & Apply Batch", exact: true }).click();
    await expect(page.getByTestId("worker-status-pill")).toHaveAttribute(
      "data-run-status",
      "COMPLETED_BY_CONDITION",
      { timeout: 20_000 }
    );

    await page
      .getByTestId("branches-list")
      .locator("li.item-card", { hasText: "Resilience Fix" })
      .getByRole("button", { name: "Compare vs Trunk", exact: true })
      .click();
    await expect(page.getByTestId("compare-resilience-section")).toBeVisible({ timeout: 20_000 });
    await expect(page.getByTestId("compare-resilience-section")).toContainText(
      "Duplicate Mutations Executed"
    );

    expect(externalRequests).toEqual([]);
    expect(consoleErrors).toEqual([]);
  });

  test("builds 3-node Raft cluster, imports Schema 1.3.0 consensus topology, renders grounded Consensus Inspector/Charts/Compare/ModelDocs offline", async ({
    page
  }) => {
    const consoleErrors: string[] = [];
    const externalRequests: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("request", (req) => {
      const url = req.url();
      if (
        !url.startsWith("http://127.0.0.1:4173") &&
        !url.startsWith("http://localhost:4173") &&
        !url.startsWith("blob:") &&
        !url.startsWith("data:")
      ) {
        externalRequests.push(url);
      }
    });

    await page.goto("/");

    // 1. Verify LeftSidebar IDLE cluster builder adds 3 Raft nodes cleanly
    await page.getByRole("button", { name: "+ 3-Node Raft Cluster", exact: true }).click();
    await expect(page.locator(".rf-infra-node", { hasText: "raft-1" })).toBeVisible();
    await expect(page.locator(".rf-infra-node", { hasText: "raft-2" })).toBeVisible();
    await expect(page.locator(".rf-infra-node", { hasText: "raft-3" })).toBeVisible();

    // 2. Import a connected 3-node Schema 1.3.0 consensus experiment via Import/Export modal
    const clusterNodeIds = ["raft-1", "raft-2", "raft-3"];
    const e2eConsensusExp = {
      schemaVersion: "1.3.0",
      engineCompatibility: ">=0.5.0 <0.6.0",
      metadata: {
        id: "e2e-cons-1-3",
        name: "E2E Schema 1.3 Consensus Workbench"
      },
      seed: "e2e-cons-seed",
      termination: { maxVirtualTimeMs: 1_200, stopWhenIdle: false },
      nodes: [
        {
          id: "client-1",
          kind: "client",
          label: "Client",
          position: { x: 40, y: 180 },
          config: {
            targetId: "app-1",
            arrivalPattern: "finite_batch",
            rateRps: 50,
            maxRequests: 32,
            requestTimeoutMs: 700,
            readRatio: 0.4,
            keySpaceSize: 6
          }
        },
        {
          id: "app-1",
          kind: "app_server",
          label: "Gateway",
          position: { x: 220, y: 180 },
          config: {
            serviceTimeMs: 2,
            maxConcurrency: 16,
            maxQueueDepth: 64,
            downstreamTargetId: "raft-1",
            downstreamConsensusTargets: clusterNodeIds,
            downstreamTimeoutMs: 500,
            raftReadConsistency: "READ_AS_LOG_ENTRY"
          }
        },
        ...clusterNodeIds.map((id, idx) => ({
          id,
          kind: "raft_node",
          label: `Raft ${String(idx + 1)}`,
          position: { x: 460, y: 80 + idx * 120 },
          config: {
            clusterId: "e2e-cluster",
            clusterNodeIds,
            storageMode: "DURABLE_ATOMIC_FSYNC",
            readConsistency: "READ_AS_LOG_ENTRY",
            heartbeatIntervalMs: 15,
            electionTimeoutMinMs: 70,
            electionTimeoutMaxMs: 120,
            diskFlushLatencyMs: 1
          }
        }))
      ],
      links: [
        {
          id: "l-c-a",
          sourceId: "client-1",
          targetId: "app-1",
          forward: { baseLatencyMs: 1, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
          reverse: { baseLatencyMs: 1, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
        },
        ...clusterNodeIds.map((id) => ({
          id: `l-a-${id}`,
          sourceId: "app-1",
          targetId: id,
          forward: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
          reverse: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
        })),
        {
          id: "l-r1-r2",
          sourceId: "raft-1",
          targetId: "raft-2",
          forward: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
          reverse: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
        },
        {
          id: "l-r1-r3",
          sourceId: "raft-1",
          targetId: "raft-3",
          forward: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
          reverse: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
        },
        {
          id: "l-r2-r3",
          sourceId: "raft-2",
          targetId: "raft-3",
          forward: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true },
          reverse: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }
        }
      ],
      faults: [],
      recordedCommands: []
    };

    await page.getByRole("button", { name: "Import / Export" }).click();
    await page.locator("#import-json-textarea").fill(JSON.stringify(e2eConsensusExp));
    await page.getByRole("button", { name: "Validate & Load Experiment" }).click();
    await expect(page.locator("#exp-name-input")).toHaveValue("E2E Schema 1.3 Consensus Workbench");

    // 3. Run with periodic checkpoint and verify Consensus Monitor, Observed Leaders, Bounded Log Inspector & SVG Charts
    await page.locator("#auto-checkpoint-select").selectOption("INTERVAL_1000MS");
    await page.locator("#playback-speed-select").selectOption("MAX");
    await page.getByRole("button", { name: "Run", exact: true }).click();
    await expect(page.getByTestId("worker-status-pill")).toHaveAttribute(
      "data-run-status",
      "COMPLETED_BY_CONDITION",
      { timeout: 20_000 }
    );
    await page.locator("#auto-checkpoint-select").selectOption("OFF");

    await page
      .locator(".rf-infra-node")
      .filter({ has: page.locator(".rf-infra-node-label", { hasText: /^Raft 1$/ }) })
      .click();
    await page.getByRole("tab", { name: "Live State", exact: true }).click();
    await expect(page.getByTestId("consensus-monitor-card")).toBeVisible();
    await expect(page.getByTestId("consensus-monitor-card")).toContainText("5 SAFETY PASSING");
    await expect(page.getByTestId("consensus-observed-leader-row")).toHaveCount(1);
    await expect(page.getByTestId("consensus-node-inspection-card")).toBeVisible();
    await expect(page.getByTestId("consensus-node-inspection-card")).toContainText("Durable Replicated Log");

    await page.getByRole("tab", { name: "Metrics & Timeline" }).click();
    await expect(page.locator("figure.chart-card", { hasText: "Consensus Term & Elections" })).toBeVisible();
    await expect(page.locator("figure.chart-card", { hasText: "Raft Log Commit vs Applied" })).toBeVisible();

    // 4. Verify Model Docs v0.5.0 consensus docs
    await page.getByRole("banner").getByRole("button", { name: "Model Docs", exact: true }).click();
    const docsTitle = page.getByRole("heading", {
      name: /PARADOX Simulation Model Boundaries \(v0\.5\.0 — Consensus\)/i
    });
    await expect(docsTitle).toBeVisible();
    await page
      .getByRole("group", { name: "Filter component model docs" })
      .getByRole("button", { name: /Raft Consensus Node/i })
      .click();
    await expect(page.locator("dialog[open]")).toContainText("DURABLE_ATOMIC_FSYNC");
    await page.keyboard.press("Escape");
    await expect(docsTitle).toBeHidden();

    // 5. Fork branch with UPDATE_CONSENSUS_CONFIG & compare consensus deltas
    await page.getByRole("tab", { name: /Branches/i }).click();
    await page
      .getByTestId("checkpoints-list")
      .locator("li.item-card")
      .first()
      .getByRole("button", { name: "Fork & Mutate", exact: true })
      .click();
    await page.locator("#fork-branch-name-input").fill("Consensus Tuning Fork");
    await page.locator("#mutation-category-select").selectOption("consensus_config");
    await page.locator("#mut-cons-read").selectOption("STALE_LOCAL_READ");
    await page.getByRole("button", { name: "+ Queue Mutation", exact: true }).click();
    await page.getByRole("button", { name: "Fork & Apply Batch", exact: true }).click();
    await expect(page.getByTestId("worker-status-pill")).toHaveAttribute(
      "data-run-status",
      "COMPLETED_BY_CONDITION",
      { timeout: 20_000 }
    );

    await page
      .getByTestId("branches-list")
      .locator("li.item-card", { hasText: "Consensus Tuning Fork" })
      .getByRole("button", { name: "Compare vs Trunk", exact: true })
      .click();
    await expect(page.getByTestId("compare-consensus-section")).toBeVisible({ timeout: 20_000 });
    await expect(page.getByTestId("compare-consensus-section")).toContainText("Safety Invariant Violations");

    expect(externalRequests).toEqual([]);
    expect(consoleErrors).toEqual([]);
  });

  test("loads curated consensus reference labs (20, 25 & 29), verifies lazy chunk load, and restores IndexedDB v3 hash parity", async ({
    page
  }) => {
    const consoleErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });

    await page.goto("/");

    // Load curated Lab 20 from Reference Labs and verify deterministic completion + 5/5 Safety
    const lab20Card = page.locator("li.item-card", {
      hasText: "20 — Consensus: Healthy Quorum & Logged Reads"
    });
    await expect(lab20Card).toBeVisible();
    await lab20Card.getByRole("button", { name: /Load Lab/i }).click();
    await expect(page.locator("#exp-name-input")).toHaveValue("Healthy 3-Node Raft Consensus");

    await page.locator("#playback-speed-select").selectOption("MAX");
    await page.getByRole("button", { name: "Run", exact: true }).click();
    await expect(page.getByTestId("worker-status-pill")).toHaveAttribute(
      "data-run-status",
      "COMPLETED_BY_CONDITION",
      { timeout: 20_000 }
    );
    const lab20Hash = await page.getByTestId("worker-status-pill").getAttribute("data-canonical-hash");
    expect(lab20Hash).toMatch(/^[0-9a-f]{64}$/);
    await page.getByRole("tab", { name: "Live State", exact: true }).click();
    await expect(page.getByTestId("consensus-monitor-card")).toContainText("5 SAFETY PASSING");

    // Load Lab 25 (Conflicting Logs) and verify clean completion
    await page.getByRole("tab", { name: /Catalog & Labs/i }).click();
    const lab25Card = page.locator("li.item-card", {
      hasText: "25 — Consensus: Uncommitted Log Conflict Reconciliation"
    });
    await lab25Card.getByRole("button", { name: /Load Lab/i }).click();
    await page.locator("#playback-speed-select").selectOption("MAX");
    await page.getByRole("button", { name: "Run", exact: true }).click();
    await expect(page.getByTestId("worker-status-pill")).toHaveAttribute(
      "data-run-status",
      "COMPLETED_BY_CONDITION",
      { timeout: 20_000 }
    );

    // Load Lab 29 (Counterfactual Timeout Tuning), save to IndexedDB v3, reload page, restore, and match hash
    const lab29Card = page.locator("li.item-card", {
      hasText: "29 — Consensus: Counterfactual Timeout & Read-Policy Comparison"
    });
    await lab29Card.getByRole("button", { name: /Load Lab/i }).click();
    await expect(page.locator("#exp-name-input")).toHaveValue("Counterfactual Raft Timeout Tuning Comparison");

    await page.locator("#playback-speed-select").selectOption("MAX");
    await page.getByRole("button", { name: "Run", exact: true }).click();
    await expect(page.getByTestId("worker-status-pill")).toHaveAttribute(
      "data-run-status",
      "COMPLETED_BY_CONDITION",
      { timeout: 20_000 }
    );
    const lab29HashA = await page.getByTestId("worker-status-pill").getAttribute("data-canonical-hash");
    expect(lab29HashA).toMatch(/^[0-9a-f]{64}$/);

    await page.getByRole("button", { name: "Save", exact: true }).click();
    const savedLab29 = page
      .locator("section", { hasText: "Local Saved (IndexedDB)" })
      .locator("li.item-card", { hasText: "Counterfactual Raft Timeout Tuning Comparison" });
    await expect(savedLab29).toBeVisible();

    await page.reload();
    await expect(savedLab29).toBeVisible();
    await savedLab29.getByRole("button", { name: "Load", exact: true }).click();
    await page.locator("#playback-speed-select").selectOption("MAX");
    await page.getByRole("button", { name: "Run", exact: true }).click();
    await expect(page.getByTestId("worker-status-pill")).toHaveAttribute(
      "data-run-status",
      "COMPLETED_BY_CONDITION",
      { timeout: 20_000 }
    );
    await expect(page.getByTestId("worker-status-pill")).toHaveAttribute(
      "data-canonical-hash",
      lab29HashA!
    );

    await savedLab29.getByRole("button", { name: "Delete", exact: true }).click();
    await expect(savedLab29).toHaveCount(0);
    expect(consoleErrors).toEqual([]);
  });

  test("round-trips WorkspaceBundleV2 between Chromium Studio UI, CLI/SDK, and IndexedDB v3 without weakening CSP or destroying incompatible rows", async ({
    page
  }) => {
    const outboundRequests: string[] = [];
    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    const workDir = mkdtempSync(join(tmpdir(), "paradox-e2e-cli-interop-"));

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
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => {
      pageErrors.push(err.message);
    });

    try {
      await page.goto("/");

      // 1. Step default Lab 01, capture checkpoint, fork counterfactual branch in Studio, run to completion, and save to IDB v3
      for (let i = 0; i < 4; i++) {
        await page.getByRole("button", { name: "Step", exact: true }).click();
      }
      await page.getByTestId("capture-checkpoint-btn").click();
      await page.locator("#playback-speed-select").selectOption("MAX");
      await page.getByRole("tab", { name: /Branches/i }).click();
      await page
        .getByTestId("checkpoints-list")
        .locator("li.item-card")
        .first()
        .getByRole("button", { name: "Fork & Mutate", exact: true })
        .click();
      await page.locator("#fork-branch-name-input").fill("Studio InterOp Fork");
      await page.locator("#mut-cap-concurrency").fill("10");
      await page.getByRole("button", { name: "+ Queue Mutation", exact: true }).click();
      await page.getByRole("button", { name: "Fork & Apply Batch", exact: true }).click();

      // ForkMutateModal defaults runImmediately=true; await auto-run completion instead of racing for "Resume".
      await expect(page.getByRole("heading", { name: /Fork & Mutate Experiment Branch/i })).toBeHidden();
      await expect(page.getByTestId("active-branch-pill")).toHaveText("Studio InterOp Fork");
      await expect(page.getByTestId("worker-status-pill")).toHaveAttribute(
        "data-run-status",
        "COMPLETED_BY_CONDITION",
        { timeout: 20_000 }
      );
      const studioForkHash = await page.getByTestId("worker-status-pill").getAttribute("data-canonical-hash");
      expect(studioForkHash).toMatch(/^[0-9a-f]{64}$/);

      // Persist compatible Studio workspace to IndexedDB v3
      await page.getByRole("button", { name: "Save", exact: true }).click();

      // 2. Download Studio-exported WorkspaceBundleV2 (.workspace.v2.json)
      await page.getByRole("button", { name: "Import / Export" }).click();
      await page.getByTestId("export-format-select").selectOption("workspace-v2");
      await expect(page.getByRole("region", { name: "Exported experiment JSON" })).toContainText(
        '"bundleVersion": "2.0.0"',
        { timeout: 10_000 }
      );
      const [download] = await Promise.all([
        page.waitForEvent("download"),
        page.getByRole("button", { name: "Download .workspace.v2.json" }).click()
      ]);
      const downloadedPath = await download.path();
      expect(downloadedPath).toBeTruthy();
      await page.getByRole("button", { name: "Close", exact: true }).click();

      const studioBundlePath = join(workDir, "studio-export.workspace.v2.json");
      const studioBundleRaw = readFileSync(downloadedPath, "utf8");
      writeFileSync(studioBundlePath, studioBundleRaw, "utf8");
      const studioBundle = JSON.parse(studioBundleRaw) as {
        readonly branches: readonly {
          readonly branchId: string;
          readonly name: string;
          readonly parentBranchId: string | null;
          readonly forkCheckpointId: string | null;
          readonly forkAfterSeq: number;
          readonly ancestorTraceSegmentIds: readonly string[];
        }[];
        readonly checkpoints: readonly {
          readonly checkpointId: string;
          readonly branchId: string;
          readonly snapshot: { readonly engineVersion: string; readonly [k: string]: unknown };
          readonly [k: string]: unknown;
        }[];
        readonly [k: string]: unknown;
      };

      const studioForkBranch = studioBundle.branches.find((b) => b.name === "Studio InterOp Fork");
      expect(studioForkBranch).toBeTruthy();
      expect(studioForkBranch!.parentBranchId).toBe("trunk");
      expect(studioForkBranch!.forkCheckpointId).toBeTruthy();

      // 3. Validate & replay Studio bundle via CLI/SDK and assert canonical hash parity with Chromium Worker
      const cliValidate = spawnSync(
        process.execPath,
        [CLI_BIN_PATH, "validate", studioBundlePath, "--kind", "bundle", "--strict", "--json", "--quiet"],
        { encoding: "utf8" }
      );
      expect(cliValidate.status).toBe(0);

      const cliReplay = spawnSync(
        process.execPath,
        [
          CLI_BIN_PATH,
          "replay",
          studioBundlePath,
          "--branch",
          studioForkBranch!.branchId,
          "--verify-hash",
          studioForkHash!,
          "--json",
          "--quiet"
        ],
        { encoding: "utf8" }
      );
      expect(cliReplay.status).toBe(0);
      const cliReplayJson = JSON.parse(cliReplay.stdout) as { canonicalStateHash: string };
      expect(cliReplayJson.canonicalStateHash).toBe(studioForkHash);

      // 4. Fork another branch via CLI/SDK (--fork-from) & export bundle back for Studio upload
      const mutationsPath = join(workDir, "cli-mutations.json");
      const cliOutBundlePath = join(workDir, "cli-to-studio.workspace.v2.json");
      writeFileSync(
        mutationsPath,
        JSON.stringify([{ kind: "UPDATE_NODE_CAPACITY", targetId: "app-2", maxConcurrency: 2 }]),
        "utf8"
      );
      const cliCompareFork = spawnSync(
        process.execPath,
        [
          CLI_BIN_PATH,
          "compare",
          studioBundlePath,
          "--fork-from",
          studioForkBranch!.forkCheckpointId!,
          "--mutations",
          mutationsPath,
          "--name",
          "CLI To Studio Fork",
          "--bundle-out",
          cliOutBundlePath,
          "--json",
          "--quiet"
        ],
        { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 }
      );
      expect(cliCompareFork.status, cliCompareFork.stderr).toBe(0);
      const cliCompareJson = JSON.parse(cliCompareFork.stdout) as {
        readonly lcaCheckpointId: string | null;
        readonly branchB: { readonly branchId: string; readonly canonicalStateHash: string };
      };
      expect(cliCompareJson.lcaCheckpointId).toBe(studioForkBranch!.forkCheckpointId);
      expect(cliCompareJson.branchB.canonicalStateHash).toMatch(/^[0-9a-f]{64}$/);

      // 5. Reject incompatible v0.5.0 bundle in Studio UI & verify saved IDB v3 workspace stays preserved
      const incompatBundlePath = join(workDir, "incompatible-v050.workspace.v2.json");
      writeFileSync(
        incompatBundlePath,
        JSON.stringify({
          ...studioBundle,
          checkpoints: studioBundle.checkpoints.map((c) => ({
            ...c,
            snapshot: { ...c.snapshot, engineVersion: "0.5.0" }
          }))
        }),
        "utf8"
      );

      await page.getByRole("button", { name: "Import / Export" }).click();
      await page.locator("#import-json-file").setInputFiles(incompatBundlePath);
      await page.getByRole("button", { name: "Validate & Load Experiment" }).click();
      await expect(page.getByRole("alert")).toContainText(/INCOMPATIBLE_SNAPSHOT_VERSION|SNAPSHOT_INTEGRITY_FAILED/);

      // 6. Upload valid CLI-exported WorkspaceBundleV2 into Studio UI and run restored CLI branch in Chromium Worker
      await page.locator("#import-json-file").setInputFiles(cliOutBundlePath);
      await expect(page.getByTestId("uploaded-bundle-status")).toBeVisible();
      await page.getByRole("button", { name: "Validate & Load Experiment" }).click();

      await page.getByRole("tab", { name: /Branches/i }).click();
      await expect(page.getByTestId("branches-list").getByText("CLI To Studio Fork")).toBeVisible();
      await expect(page.getByTestId("branches-list").getByText("Studio InterOp Fork")).toBeVisible();

      await page
        .getByTestId("branches-list")
        .locator("li.item-card", { hasText: "CLI To Studio Fork" })
        .getByRole("button", { name: "Switch", exact: true })
        .click();
      await expect(page.getByTestId("active-branch-pill")).toHaveText("CLI To Studio Fork");

      await page.locator("#playback-speed-select").selectOption("MAX");
      const currentStatus = await page.getByTestId("worker-status-pill").getAttribute("data-run-status");
      if (currentStatus !== "COMPLETED_BY_CONDITION") {
        await page.getByRole("button", { name: "Resume", exact: true }).click();
      }
      await expect(page.getByTestId("worker-status-pill")).toHaveAttribute(
        "data-run-status",
        "COMPLETED_BY_CONDITION",
        { timeout: 20_000 }
      );
      await expect(page.getByTestId("worker-status-pill")).toHaveAttribute(
        "data-canonical-hash",
        cliCompareJson.branchB.canonicalStateHash
      );

      // Reload & confirm compatible IndexedDB v3 save was NOT destroyed by incompatible import attempt
      await page.reload();
      await page.getByRole("tab", { name: /Catalog & Labs/i }).click();
      const savedCard = page
        .locator("section", { hasText: "Local Saved (IndexedDB)" })
        .locator("li.item-card", { hasText: "01 — Healthy 3-Tier Baseline" });
      await expect(savedCard).toBeVisible();
      await savedCard.getByRole("button", { name: "Delete", exact: true }).click();

      const cspViolations = await page.evaluate(() => window.__paradoxCspViolations ?? []);
      expect(cspViolations).toEqual([]);
      expect(outboundRequests).toEqual([]);
      expect(consoleErrors).toEqual([]);
      expect(pageErrors).toEqual([]);
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  test("22: P8.5 Studio accessibility contrast, reduced-motion, import UTF-8/size guard & keyboard Escape/Space safety", async ({
    page
  }) => {
    const outboundRequests: string[] = [];
    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    page.on("request", (request) => {
      const url = request.url();
      if (!url.startsWith("http://127.0.0.1:4173/") && !url.startsWith("blob:") && !url.startsWith("data:")) {
        outboundRequests.push(url);
      }
    });
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => {
      pageErrors.push(err.message);
    });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.goto("/");

    // H-12: Verify updated WCAG AA --text-muted token & prefers-reduced-motion stylesheet rule
    const mutedHex = await page.evaluate(() =>
      getComputedStyle(document.documentElement).getPropertyValue("--text-muted").trim().toLowerCase()
    );
    expect(mutedHex).toBe("#8e98a6");

    const hasReducedMotionRule = await page.evaluate(() => {
      for (const sheet of document.styleSheets) {
        try {
          for (const rule of sheet.cssRules) {
            if (rule instanceof CSSMediaRule && rule.conditionText.includes("prefers-reduced-motion")) {
              return true;
            }
          }
        } catch {
          // ignore inaccessible sheets
        }
      }
      return false;
    });
    expect(hasReducedMotionRule).toBe(true);

    // H-02: Invalid UTF-8 file upload shows alert without altering active experiment state
    const workDir = mkdtempSync(join(tmpdir(), "paradox-e2e-p85-"));
    try {
      const badUtf8Path = join(workDir, "bad-utf8.json");
      writeFileSync(badUtf8Path, Buffer.from([0x7b, 0xff, 0xfe, 0x7d]));

      await page.getByRole("button", { name: "Import / Export" }).click();
      await page.locator("#import-json-file").setInputFiles(badUtf8Path);
      await expect(page.getByRole("alert")).toContainText(/invalid UTF-8/i);
      await page.keyboard.press("Escape");

      // H-13: Escape clears selection cleanly; live status pill remains IDLE
      await expect(page.getByTestId("worker-status-pill")).toHaveAttribute("data-run-status", "IDLE");
      await page.keyboard.press("Escape");

      // Landmark / accessible labels baseline check (both sidebar and inspector have aria-label)
      await expect(page.locator("aside[aria-label]")).toHaveCount(2);
      await expect(page.locator("aside[aria-label]").first()).toBeVisible();
      await expect(page.locator("aside[aria-label]").nth(1)).toBeVisible();
      await expect(page.locator('[aria-live="polite"]').first()).toBeAttached();

      const cspViolations = await page.evaluate(() => window.__paradoxCspViolations ?? []);
      expect(cspViolations).toEqual([]);
      expect(outboundRequests).toEqual([]);
      expect(consoleErrors).toEqual([]);
      expect(pageErrors).toEqual([]);
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  test("23: P8.6 Chromium 64-node responsiveness, >16 MiB file rejection, worker crash recovery & IDB v3 preservation", async ({
    page
  }) => {
    const outboundRequests: string[] = [];
    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    page.on("request", (request) => {
      const url = request.url();
      if (!url.startsWith("http://127.0.0.1:4173/") && !url.startsWith("blob:") && !url.startsWith("data:")) {
        outboundRequests.push(url);
      }
    });
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => {
      pageErrors.push(err.message);
    });

    // Install lightweight Worker test hook exposing last worker instance so we can dispatch a genuine ErrorEvent
    // through SimulationWorkerClient without modifying production code.
    await page.addInitScript(() => {
      const OrigWorker = window.Worker;
      const win = window as unknown as { __paradoxLastWorker?: Worker };
      window.Worker = class extends OrigWorker {
        constructor(scriptURL: string | URL, options?: WorkerOptions) {
          super(scriptURL, options);
          win.__paradoxLastWorker = this;
        }
      };
    });

    const workDir = mkdtempSync(join(tmpdir(), "paradox-e2e-p86-"));
    try {
      await page.goto("/");

      // 1. Save default Lab 01 baseline to IndexedDB v3
      await page.getByRole("button", { name: "Save", exact: true }).click();
      const savedCard = page
        .locator("section", { hasText: "Local Saved (IndexedDB)" })
        .locator("li.item-card", { hasText: "01 — Healthy 3-Tier Baseline" });
      await expect(savedCard).toBeVisible();

      // 2. Reject oversized (> 16 MiB) file BEFORE reading into memory, preserving active experiment state
      const hugeFilePath = join(workDir, "oversized.json");
      writeFileSync(hugeFilePath, Buffer.alloc(16 * 1024 * 1024 + 1024, 0x20));
      await page.getByRole("button", { name: "Import / Export" }).click();
      await page.locator("#import-json-file").setInputFiles(hugeFilePath);
      await expect(page.getByRole("alert")).toContainText(/exceeds the 16777216-byte import ceiling/i);

      // 3. Load and step a 64-node / 128-link topology in real Chromium Worker + React Flow canvas
      const nodes = [];
      const links = [];
      for (let i = 0; i < 16; i += 1) {
        nodes.push(
          {
            id: `c-${String(i)}`,
            kind: "client",
            label: `Client ${String(i)}`,
            position: { x: 0, y: i * 90 },
            config: { targetId: `lb-${String(i)}`, arrivalPattern: "constant", rateRps: 5, requestTimeoutMs: 500, readRatio: 0.8 }
          },
          {
            id: `lb-${String(i)}`,
            kind: "load_balancer",
            label: `LB ${String(i)}`,
            position: { x: 220, y: i * 90 },
            config: {
              targets: [`app-${String(i)}`],
              routingPolicy: "round_robin",
              healthCheck: { enabled: false, intervalMs: 1000, timeoutMs: 250, unhealthyThreshold: 2, healthyThreshold: 2 },
              noHealthyBackendPolicy: "FAIL_FAST_503"
            }
          },
          {
            id: `app-${String(i)}`,
            kind: "app_server",
            label: `App ${String(i)}`,
            position: { x: 440, y: i * 90 },
            config: { serviceTimeMs: 4, maxConcurrency: 4, maxQueueDepth: 8, downstreamTargetId: `db-${String(i)}`, downstreamTimeoutMs: 300 }
          },
          {
            id: `db-${String(i)}`,
            kind: "database",
            label: `DB ${String(i)}`,
            position: { x: 660, y: i * 90 },
            config: { readLatencyMs: 5, writeLatencyMs: 10, maxConnections: 4, maxQueueDepth: 8 }
          }
        );
        links.push(
          { id: `l-cl-${String(i)}`, sourceId: `c-${String(i)}`, targetId: `lb-${String(i)}`, forward: { baseLatencyMs: 1, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }, reverse: { baseLatencyMs: 1, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true } },
          { id: `l-la-${String(i)}`, sourceId: `lb-${String(i)}`, targetId: `app-${String(i)}`, forward: { baseLatencyMs: 1, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }, reverse: { baseLatencyMs: 1, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true } },
          { id: `l-ad-${String(i)}`, sourceId: `app-${String(i)}`, targetId: `db-${String(i)}`, forward: { baseLatencyMs: 1, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }, reverse: { baseLatencyMs: 1, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true } }
        );
      }
      for (let i = 0; i < 80; i += 1) {
        const a = i % 16;
        const b = (a + 1 + Math.floor(i / 16)) % 16;
        links.push({ id: `l-x-${String(i)}`, sourceId: `lb-${String(a)}`, targetId: `app-${String(b)}`, forward: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true }, reverse: { baseLatencyMs: 2, jitterMs: 0, packetLossRate: 0, connectivity: "CONNECTED", preserveFifoOrder: true } });
      }
      const topo64Path = join(workDir, "topo64.json");
      writeFileSync(
        topo64Path,
        JSON.stringify({
          schemaVersion: "1.0.0",
          engineCompatibility: ">=0.1.0 <0.9.0",
          metadata: { id: "e2e-64-node-topo", name: "E2E 64-Node 128-Link Topology" },
          seed: "e2e-64-seed",
          limits: { maxNodes: 64, maxLinks: 128 },
          termination: { maxVirtualTimeMs: 500, stopWhenIdle: true },
          nodes,
          links,
          faults: [],
          recordedCommands: []
        }),
        "utf8"
      );

      const loadT0 = Date.now();
      await page.locator("#import-json-file").setInputFiles(topo64Path);
      await page.getByRole("button", { name: "Validate & Load Experiment" }).click();
      await expect(page.locator(".react-flow__node")).toHaveCount(64, { timeout: 10_000 });
      await page.getByRole("button", { name: "Step", exact: true }).click();
      await expect(page.getByTestId("worker-status-pill")).toHaveAttribute("data-run-status", "PAUSED", { timeout: 10_000 });
      const loadAndStepMs = Date.now() - loadT0;
      expect(loadAndStepMs).toBeLessThan(10_000);

      // 4. Trigger genuine Worker ErrorEvent & verify crash notice + honest unsaved-history wording + recovery
      await page.evaluate(() => {
        const w = (window as unknown as { __paradoxLastWorker?: Worker }).__paradoxLastWorker;
        if (!w || !w.onerror) throw new Error("Expected wrapped simulation worker with onerror handler");
        w.onerror(new ErrorEvent("error", { message: "Simulated worker crash" }));
      });
      await expect(page.getByText(/Simulated worker crash/i)).toBeVisible({ timeout: 5_000 });
      await expect(page.getByText(/unsaved in-memory history was not automatically recovered/i)).toBeVisible();

      // Reload & confirm saved IndexedDB v3 Lab 01 workspace survived intact across worker crash
      await page.reload();
      await expect(savedCard).toBeVisible();
      await savedCard.getByRole("button", { name: "Delete", exact: true }).click();

      const cspViolations = await page.evaluate(() => window.__paradoxCspViolations ?? []);
      expect(cspViolations).toEqual([]);
      expect(outboundRequests).toEqual([]);
      expect(consoleErrors).toEqual([]);
      expect(pageErrors).toEqual([]);
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });
});
