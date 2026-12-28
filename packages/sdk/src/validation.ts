import { PARADOX_CORE_VERSION, deepCloneJson } from "@paradox/core";
import { BRANCHING_LIMITS, parseAndValidateWorkspaceBundleJson } from "@paradox/branching";
import {
  MAX_IMPORT_BYTES,
  assessExperimentEngineCompatibility,
  compareSemver,
  parseSemver,
  safeParseExperimentJson,
  validateExperiment
} from "@paradox/schema";
import { normalizeToSdkError } from "./errors.js";
import type {
  SdkByteLimits,
  SdkEngineCompatibilityAssessment,
  SdkExperimentDefinitionV1,
  SdkExperimentSchemaVersion,
  SdkExperimentValidationReport,
  SdkParsedSemver,
  SdkValidationIssue,
  SdkWorkspaceBundleValidationReport
} from "./types.js";

export const ENGINE_VERSION = PARADOX_CORE_VERSION;

export const SDK_BYTE_LIMITS: SdkByteLimits = {
  maxExperimentJsonBytes: MAX_IMPORT_BYTES,
  maxWorkspaceBundleBytes: BRANCHING_LIMITS.maxWorkspaceBundleBytes,
  maxArtifactBytes: MAX_IMPORT_BYTES
};

function mapIssues(
  issues: readonly {
    readonly code: string;
    readonly severity: "error" | "warning";
    readonly message: string;
    readonly entityId?: string | undefined;
    readonly fieldPath?: string | undefined;
  }[]
): readonly SdkValidationIssue[] {
  return issues.map((issue) => ({
    severity: issue.severity,
    code: issue.code === "UNSUPPORTED_SCHEMA_VERSION" ? "INCOMPATIBLE_SCHEMA" : issue.code,
    message: issue.message,
    ...(issue.entityId !== undefined ? { entityId: issue.entityId } : {}),
    ...(issue.fieldPath !== undefined ? { fieldPath: issue.fieldPath } : {})
  }));
}

export function parseSemverString(raw: string): SdkParsedSemver | null {
  if (typeof raw !== "string") {
    return null;
  }
  const parsed = parseSemver(raw);
  return parsed ? deepCloneJson(parsed) : null;
}

export function compareSemverVersions(aRaw: string, bRaw: string): number | null {
  if (typeof aRaw !== "string" || typeof bRaw !== "string") {
    return null;
  }
  const a = parseSemver(aRaw);
  const b = parseSemver(bRaw);
  if (!a || !b) {
    return null;
  }
  return compareSemver(a, b);
}

export function assessEngineCompatibility(
  declaredRange: string,
  currentEngineVersion: string = PARADOX_CORE_VERSION
): SdkEngineCompatibilityAssessment {
  const safeRange = typeof declaredRange === "string" ? declaredRange : "";
  const safeEngine = typeof currentEngineVersion === "string" ? currentEngineVersion : "";
  const res = assessExperimentEngineCompatibility(
    { engineCompatibility: safeRange },
    safeEngine
  );
  return {
    compatible: res.compatible,
    legacyRangeMatch: res.legacyGenesisRange,
    exactRuntimeMatch: res.exactRuntimeMatch,
    declaredRange: res.declaredRange,
    currentEngineVersion: res.currentEngineVersion,
    parsedCurrentVersion: parseSemverString(safeEngine),
    ...(res.advisoryNotice !== undefined ? { advisoryNotice: res.advisoryNotice } : {})
  };
}

export function validateExperimentSpec(input: unknown): SdkExperimentValidationReport {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return {
      valid: false,
      engineVersion: PARADOX_CORE_VERSION,
      compatibility: assessEngineCompatibility("", PARADOX_CORE_VERSION),
      compatible: false,
      issues: [
        {
          severity: "error",
          code: "INVALID_EXPERIMENT",
          message: "Experiment definition must be a non-null JSON object"
        }
      ]
    };
  }

  // H-15: Single-pass validate+clone (avoids double traversal and double getter reads).
  let cloned: unknown;
  try {
    cloned = deepCloneJson(input);
  } catch (err) {
    const sdkErr = normalizeToSdkError(err, "INVALID_EXPERIMENT");
    return {
      valid: false,
      engineVersion: PARADOX_CORE_VERSION,
      compatibility: assessEngineCompatibility("", PARADOX_CORE_VERSION),
      compatible: false,
      issues: [{ severity: "error", code: sdkErr.code, message: sdkErr.message }]
    };
  }
  const res = validateExperiment(cloned);
  const rawCompat =
    typeof (cloned as { readonly engineCompatibility?: unknown }).engineCompatibility === "string"
      ? ((cloned as { readonly engineCompatibility: string }).engineCompatibility)
      : "";
  const compatibility = assessEngineCompatibility(rawCompat, PARADOX_CORE_VERSION);
  const schemaVerRaw = (cloned as { readonly schemaVersion?: unknown }).schemaVersion;
  const schemaVersion: SdkExperimentSchemaVersion | undefined =
    schemaVerRaw === "1.0.0" || schemaVerRaw === "1.1.0" || schemaVerRaw === "1.2.0" || schemaVerRaw === "1.3.0"
      ? schemaVerRaw
      : undefined;

  return {
    valid: res.valid,
    ...(schemaVersion !== undefined ? { schemaVersion } : {}),
    engineVersion: PARADOX_CORE_VERSION,
    compatibility,
    compatible: compatibility.compatible,
    ...(compatibility.advisoryNotice !== undefined ? { requiresUpgradeWarning: compatibility.advisoryNotice } : {}),
    issues: mapIssues(res.issues),
    ...(res.valid && res.experiment
      ? { normalizedExperiment: deepCloneJson(res.experiment) }
      : {})
  };
}

export function parseExperimentJson(
  jsonText: string,
  maxBytes: number = MAX_IMPORT_BYTES
): SdkExperimentValidationReport {
  if (typeof jsonText !== "string") {
    return {
      valid: false,
      engineVersion: PARADOX_CORE_VERSION,
      compatibility: assessEngineCompatibility("", PARADOX_CORE_VERSION),
      compatible: false,
      issues: [{ severity: "error", code: "INVALID_ARGUMENT", message: "Experiment JSON must be a string" }]
    };
  }

  let res: ReturnType<typeof validateExperiment>;
  try {
    const parsed = safeParseExperimentJson(jsonText, maxBytes);
    res = validateExperiment(parsed);
  } catch (error) {
    const diagErr = normalizeToSdkError(error, "INVALID_EXPERIMENT");
    return {
      valid: false,
      engineVersion: PARADOX_CORE_VERSION,
      compatibility: assessEngineCompatibility("", PARADOX_CORE_VERSION),
      compatible: false,
      issues: [{ severity: "error", code: diagErr.diagnostic.causeCode ?? diagErr.code, message: diagErr.message }]
    };
  }
  const normalized = res.experiment
    ? (deepCloneJson(res.experiment) as unknown as SdkExperimentDefinitionV1)
    : undefined;
  const compatibility = assessEngineCompatibility(
    normalized?.engineCompatibility ?? "",
    PARADOX_CORE_VERSION
  );

  return {
    valid: res.valid,
    ...(normalized !== undefined ? { schemaVersion: normalized.schemaVersion } : {}),
    engineVersion: PARADOX_CORE_VERSION,
    compatibility,
    compatible: compatibility.compatible,
    ...(compatibility.advisoryNotice !== undefined ? { requiresUpgradeWarning: compatibility.advisoryNotice } : {}),
    issues: mapIssues(res.issues),
    ...(res.valid && normalized ? { normalizedExperiment: normalized } : {})
  };
}

export function parseWorkspaceBundleJson(jsonText: string): SdkWorkspaceBundleValidationReport {
  if (typeof jsonText !== "string") {
    return {
      valid: false,
      issues: [{ severity: "error", code: "INVALID_ARGUMENT", message: "Workspace bundle JSON must be a string" }]
    };
  }
  const res = parseAndValidateWorkspaceBundleJson(jsonText);
  return {
    valid: res.valid,
    issues: mapIssues(res.issues),
    ...(res.valid && res.bundle
      ? { bundle: deepCloneJson(res.bundle) }
      : {})
  };
}
