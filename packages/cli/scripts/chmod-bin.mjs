import { chmodSync } from "node:fs";
import { join } from "node:path";

chmodSync(join(import.meta.dirname, "..", "dist", "bin.js"), 0o755);
