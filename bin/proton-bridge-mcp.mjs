#!/usr/bin/env node
import { main } from "../src/server.js";

main().catch((err) => {
  console.error(`proton-bridge-mcp: ${err.message}`);
  process.exit(1);
});
