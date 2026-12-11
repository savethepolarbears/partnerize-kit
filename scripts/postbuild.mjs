import { chmodSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
for (const rel of ["dist/cli.js", "dist/mcp.js"]) {
  try {
    chmodSync(resolve(root, rel), 0o755);
  } catch {
    // Non-POSIX mounts may reject chmod; `node dist/cli.js` still works.
  }
}
