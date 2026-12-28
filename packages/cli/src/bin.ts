#!/usr/bin/env node
import { runCli } from "./cli.js";
import { EXIT_CODES } from "./exit-codes-core.js";

runCli(process.argv.slice(2))
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`[INTERNAL_ERROR] (INTERNAL, exit 1) ${message}\n`);
    process.exitCode = EXIT_CODES.RUNTIME_IO_ERROR;
  });
