/* Entry point: the MCP client starts this as a local process and talks to it over stdin and stdout */
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { createMcpServer } from './server';

serveStdio(createMcpServer, { onerror: e => console.error('[mcp]', e) });
