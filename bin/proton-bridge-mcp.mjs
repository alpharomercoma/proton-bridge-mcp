#!/usr/bin/env node
import { main } from "../src/server.js";

// Guarded so this module can be imported (e.g. by CI, to catch ESM linking
// errors) without connecting a live stdio MCP transport as a side effect.
if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(`proton-bridge-mcp: ${err.message}`);
    process.exit(1);
  });
}
