#!/usr/bin/env node

import { config } from "dotenv";
import { resolve } from "path";
import { startFastMCPServer } from "./fastmcp-server.js";

// Load .env from the current working directory
config({ path: resolve(process.cwd(), ".env") });

// Start the FastMCP server immediately - this file is only for execution
startFastMCPServer().catch((error) => {
  console.error("Failed to start server:", error);
  process.exit(1);
});
