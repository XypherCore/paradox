/**
 * Zero-import version constants for fast CLI startup (--version / --help)
 * without loading @paradox/sdk + zod + protocol modules.
 * Verified strictly equal to @paradox/sdk exports in tests/v070-p74-version-meta.test.ts.
 */
export const CLI_VERSION_META = "0.8.0" as const;
export const SDK_VERSION_META = "0.8.0" as const;
export const ENGINE_VERSION_META = "0.8.0" as const;
export const SUPPORTED_EXPERIMENT_SCHEMA_VERSIONS_META = [
  "1.0.0",
  "1.1.0",
  "1.2.0",
  "1.3.0"
] as const;
