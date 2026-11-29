import { z } from "zod";
import { PARADOX_CORE_VERSION } from "@paradox/core";

export const SCHEMA_VERSION_SMOKE = z.literal("1.0.0");

export const SCHEMA_PACKAGE_INFO = {
  packageName: "@paradox/schema",
  coreVersion: PARADOX_CORE_VERSION
} as const;
