/* Monetra — MCP server: the coach's read-only tools for external agents (ARCHITECTURE 2.9)
 * Same definitions (shared/tools.ts), handlers (src/agent/tools.ts) and engine as the in-app coach, so the numbers match.
 * It only knows the fictional sample household. Each call gets a fresh copy, so nothing is saved or carried over.
 */
import { McpServer } from '@modelcontextprotocol/server';
import pkg from '../package.json' with { type: 'json' };
import { TOOLS, mcpTools, parseToolInput, type McpToolName } from '../shared/tools';
import { ToolError, runTool } from '../src/agent/tools';
import { DATA } from '../src/legacy/data';

const INSTRUCTIONS = 'Monetra is a personal finance coach. These tools read a fictional Canadian sample household, not the user’s '
  + 'real finances; say so when you present results. Amounts are whole Canadian dollars. Every amount, date and shortfall comes from '
  + 'Monetra’s calculator: quote them, and don’t work out new ones yourself. To see what a change would do, call preview_change. '
  + 'Nothing can be saved from here. Not investment advice.';

/** Handler results are written for the in-app coach; drop the notes about cards and tools that don't exist here */
function forAgent(result: unknown) {
  const out = { ...(result as Record<string, unknown>) };
  delete out.shown_to_user;
  delete out.next;
  return out;
}

export function callTool(name: McpToolName, args: unknown): { content: { type: 'text'; text: string }[]; isError?: boolean } {
  const fail = (text: string) => ({ content: [{ type: 'text' as const, text }], isError: true });
  const parsed = parseToolInput(name, args);
  if ('error' in parsed) return fail(parsed.error);
  try {
    const { result } = runTool(name, parsed.input, { state: DATA.initialState(), assume: null });
    return { content: [{ type: 'text', text: JSON.stringify(forAgent(result)) }] };
  } catch (e) {
    // The agent can correct a ToolError. Anything else is a bug: log it to stderr, since stdout carries the protocol
    if (e instanceof ToolError) return fail(e.message);
    console.error(`[mcp] ${name} failed`, e);
    return fail('The tool failed unexpectedly.');
  }
}

export function createMcpServer(): McpServer {
  const server = new McpServer({ name: 'monetra', version: pkg.version }, { instructions: INSTRUCTIONS });
  for (const { name, description, annotations } of mcpTools()) {
    server.registerTool(name, { description, inputSchema: TOOLS[name].input, annotations }, (args: unknown) => callTool(name, args));
  }
  return server;
}
