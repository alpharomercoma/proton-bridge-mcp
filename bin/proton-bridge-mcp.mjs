#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { main } from "../src/server.js";

// Guarded so this module can be imported (e.g. by CI, to catch ESM linking
// errors) without connecting a live stdio MCP transport as a side effect.
// Compares resolved real paths, not raw strings: when this file is invoked
// via its npm-generated bin symlink (node_modules/.bin/..., which is how
// npx and every real install run it), process.argv[1] is the symlink path
// while import.meta.url resolves through the symlink to the real file — a
// naive string comparison never matches and main() silently never runs.
if (process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])) {
  main().catch((err) => {
    console.error(`proton-bridge-mcp: ${err.message}`);
    process.exit(1);
  });
}
