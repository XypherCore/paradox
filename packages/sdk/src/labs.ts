import { deepCloneJson } from "@paradox/core";
import { REFERENCE_LABS, getReferenceLabById, type ReferenceLab } from "@paradox/labs";
import { runBatch, runBatchAsync } from "./batch.js";
import { ParadoxSdkError } from "./errors.js";
import {
  runExperiment,
  runExperimentAsync,
  type CreateSimulationSessionOptions
} from "./session.js";
import type {
  BatchExperimentSpecV1,
  BatchReportV1,
  RunBatchOptions,
  RunExecutionOptions,
  SdkExperimentDefinitionV1,
  SdkExperimentSchemaVersion,
  SdkReferenceLabDescriptor,
  SdkRunResultV1
} from "./types.js";

function toDescriptor(lab: ReferenceLab): SdkReferenceLabDescriptor {
  return {
    id: lab.id,
    slug: lab.slug,
    title: lab.title,
    difficulty: lab.difficulty,
    schemaVersion: lab.definition.schemaVersion,
    summary: lab.summary,
    learningObjectives: [...lab.learningObjectives],
    expectedObservations: [...lab.expectedObservations]
  };
}

export interface ListLabsFilter {
  readonly difficulty?: SdkReferenceLabDescriptor["difficulty"] | undefined;
  readonly schemaVersion?: SdkExperimentSchemaVersion | undefined;
}

/**
 * Returns deep-cloned read-only metadata descriptors for all curated PARADOX reference laboratories.
 * Exposed solely via `@paradox/sdk/labs` so the primary SDK entrypoint remains free of scenario bloat.
 */
export function listLabs(filter: ListLabsFilter = {}): readonly SdkReferenceLabDescriptor[] {
  return REFERENCE_LABS
    .filter(
      (lab) =>
        (filter.difficulty === undefined || lab.difficulty === filter.difficulty) &&
        (filter.schemaVersion === undefined || lab.definition.schemaVersion === filter.schemaVersion)
    )
    .map((lab) => toDescriptor(lab));
}

export function getLab(idOrSlug: string):
  | {
      readonly descriptor: SdkReferenceLabDescriptor;
      readonly definition: SdkExperimentDefinitionV1;
    }
  | undefined {
  if (typeof idOrSlug !== "string" || idOrSlug.trim().length === 0) {
    return undefined;
  }
  const found = getReferenceLabById(idOrSlug.trim());
  if (!found) {
    return undefined;
  }
  return {
    descriptor: toDescriptor(found),
    definition: deepCloneJson(found.definition) as unknown as SdkExperimentDefinitionV1
  };
}

export function runLab(
  idOrSlug: string,
  options?: Omit<RunExecutionOptions, "scheduler" | "maxSliceWallMs" | "maxSliceEvents"> & CreateSimulationSessionOptions
): SdkRunResultV1 {
  const lab = getLab(idOrSlug);
  if (!lab) {
    throw new ParadoxSdkError("INVALID_ARGUMENT", `Unknown reference laboratory: "${idOrSlug}"`);
  }
  return runExperiment(lab.definition, options);
}

export async function runLabAsync(
  idOrSlug: string,
  options?: RunExecutionOptions & CreateSimulationSessionOptions
): Promise<SdkRunResultV1> {
  const lab = getLab(idOrSlug);
  if (!lab) {
    throw new ParadoxSdkError("INVALID_ARGUMENT", `Unknown reference laboratory: "${idOrSlug}"`);
  }
  return runExperimentAsync(lab.definition, options);
}

export function runLabBatch(
  spec: BatchExperimentSpecV1,
  options: Omit<RunBatchOptions, "scheduler" | "maxSliceWallMs" | "maxSliceEvents" | "resolveLab"> = {}
): BatchReportV1 {
  return runBatch(spec, {
    ...options,
    resolveLab: (idOrSlug) => getLab(idOrSlug)?.definition
  });
}

export async function runLabBatchAsync(
  spec: BatchExperimentSpecV1,
  options: Omit<RunBatchOptions, "resolveLab"> = {}
): Promise<BatchReportV1> {
  return runBatchAsync(spec, {
    ...options,
    resolveLab: (idOrSlug) => getLab(idOrSlug)?.definition
  });
}

export type { SdkReferenceLabDescriptor };
