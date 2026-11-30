import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./packages/studio/e2e",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 30_000,
  reporter: [["list"]],
  use: {
    baseURL: "http://127.0.0.1:4173",
    headless: true,
    viewport: { width: 1440, height: 900 }
  },
  webServer: {
    command: "pnpm --filter @paradox/studio preview",
    url: "http://127.0.0.1:4173",
    reuseExistingServer: false,
    timeout: 30_000
  }
});
