#!/usr/bin/env node
import { startPartnerizeMcpStdio } from "./mcp-server.js";

try {
  startPartnerizeMcpStdio();
} catch (err: unknown) {
  console.error("Fatal error starting partnerize-kit MCP server:", err);
  process.exit(1);
}
