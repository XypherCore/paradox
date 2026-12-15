import js from "@eslint/js";
import reactHooks from "eslint-plugin-react-hooks";
import reactRefresh from "eslint-plugin-react-refresh";
import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    ignores: ["**/dist/**", "**/node_modules/**", "**/.vite/**", "**/coverage/**"]
  },
  js.configs.recommended,
  ...tseslint.configs.recommendedTypeChecked,
  {
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname
      }
    },
    rules: {
      "@typescript-eslint/consistent-type-imports": [
        "error",
        { prefer: "type-imports", fixStyle: "inline-type-imports" }
      ],
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_" }
      ]
    }
  },
  {
    files: [
      "packages/core/src/**/*.ts",
      "packages/trace/src/**/*.ts",
      "packages/metrics/src/**/*.ts",
      "packages/faults/src/**/*.ts",
      "packages/resilience/src/**/*.ts",
      "packages/components/src/**/*.ts",
      "packages/protocols/src/**/*.ts",
      "packages/schema/src/**/*.ts",
      "packages/branching/src/**/*.ts",
      "packages/labs/src/**/*.ts",
      "packages/sdk/src/**/*.ts"
    ],
    rules: {
      "no-restricted-globals": [
        "error",
        "window",
        "document",
        "localStorage",
        "sessionStorage",
        "indexedDB",
        "fetch",
        "XMLHttpRequest",
        "WebSocket",
        "EventSource",
        "navigator",
        "setTimeout",
        "setInterval"
      ],
      "no-restricted-properties": [
        "error",
        {
          object: "Math",
          property: "random",
          message: "Use deterministic SFC32 PRNG streams from @paradox/core instead of Math.random()."
        },
        {
          object: "Date",
          property: "now",
          message: "Use deterministic SimTimeUs virtual clock instead of Date.now()."
        },
        {
          object: "performance",
          property: "now",
          message: "Use deterministic SimTimeUs virtual clock instead of performance.now()."
        },
        {
          object: "crypto",
          property: "randomUUID",
          message: "Use deterministic sequence IDs instead of crypto.randomUUID()."
        }
      ]
    }
  },
  {
    files: ["packages/sdk/src/scheduler.ts"],
    rules: {
      "no-restricted-globals": [
        "error",
        "window",
        "document",
        "localStorage",
        "sessionStorage",
        "indexedDB",
        "fetch",
        "XMLHttpRequest",
        "WebSocket",
        "EventSource",
        "navigator"
      ],
      "no-restricted-properties": [
        "error",
        {
          object: "Math",
          property: "random",
          message: "Use deterministic SFC32 PRNG streams from @paradox/core instead of Math.random()."
        },
        {
          object: "crypto",
          property: "randomUUID",
          message: "Use deterministic sequence IDs instead of crypto.randomUUID()."
        }
      ]
    }
  },
  {
    files: ["packages/studio/src/**/*.{ts,tsx}"],
    plugins: {
      "react-hooks": reactHooks,
      "react-refresh": reactRefresh
    },
    rules: {
      ...reactHooks.configs.recommended.rules,
      "react-refresh/only-export-components": ["warn", { allowConstantExport: true }]
    }
  },
  {
    files: ["**/*.{mjs,js}"],
    ...tseslint.configs.disableTypeChecked
  }
);
