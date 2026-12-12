import { fileURLToPath } from "node:url";

// This module and both bundled entry points live one level below the package root.
export const PROJECT_ROOT = fileURLToPath(new URL("../", import.meta.url));
