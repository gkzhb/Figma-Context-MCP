// Re-export server-related functionality for users who want MCP server capabilities
export { createFastMCPServer } from "./fastmcp-server.js";
export type { FigmaService } from "./services/figma.js";
export { getServerConfig } from "./config.js";
export { startFastMCPServer } from "./fastmcp-server.js";
