import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["packages/*/tests/**/*.test.ts", "packages/*/tests/**/*.test.tsx"],
    setupFiles: ["@vitest/web-worker"],
    environment: "node"
  }
});
