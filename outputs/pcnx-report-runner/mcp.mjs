import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { buildServer } from './mcp-server.mjs';

// stdio entry point for the PCNX MCP connector. Tool surface is chosen by PCNX_TOOLSET (compact by default).
const server = buildServer();
await server.connect(new StdioServerTransport());
