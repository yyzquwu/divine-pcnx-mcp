import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { buildServer, resolveToolset } from './mcp-server.mjs';

// stdio entry point for the PCNX MCP connector (compact tool surface). An unsupported PCNX_TOOLSET value, including the
// removed "legacy", stops the server at start with one plain line on stderr and exit code 1.
try { resolveToolset(); } catch (e) { process.stderr.write(`divine-pcnx MCP server not started: ${e.message}\n`); process.exit(1); }
const server = buildServer();
await server.connect(new StdioServerTransport());
