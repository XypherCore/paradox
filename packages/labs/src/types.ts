import type { ExperimentDefinitionV1 } from "@paradox/schema";

export type LabDifficulty = "Baseline" | "Intermediate" | "Failure Analysis";

export interface ReferenceLab {
  readonly id: string;
  readonly slug: string;
  readonly title: string;
  readonly difficulty: LabDifficulty;
  readonly summary: string;
  readonly learningObjectives: readonly string[];
  readonly expectedObservations: readonly string[];
  readonly definition: ExperimentDefinitionV1;
}
