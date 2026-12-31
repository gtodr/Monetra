/* The MCP server (mcp/server.ts), called through a real MCP client over an in-memory connection */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { createMcpServer } from '../mcp/server';
import { MCP_TOOL_NAMES, TOOLS, TOOL_NAMES } from '../shared/tools';
import { runTool } from '../src/agent/tools';
import { DATA } from '../src/legacy/data';

const client = new Client({ name: 'test', version: '0.0.0' });
const server = createMcpServer();

beforeAll(async () => {
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
});
afterAll(() => client.close());

async function call(name: string, args: Record<string, unknown> = {}) {
  const r = await client.callTool({ name, arguments: args });
  return { isError: !!r.isError, text: (r.content[0] as { text: string }).text };
}
const data = async (name: string, args?: Record<string, unknown>) => {
  const r = await call(name, args);
  expect(r.isError, r.text).toBe(false);
  return JSON.parse(r.text);
};
const cheaperLaptop = { changes: [{ field: 'purchase_price', purchase_id: 'laptop', amount: 1500 }] };

describe('MCP server', () => {
  it('lists the five read-only tools and nothing else', async () => {
    const { tools } = await client.listTools();
    expect(tools.map(t => t.name).sort()).toEqual([...MCP_TOOL_NAMES].sort());
    for (const t of tools) expect(t.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    for (const n of MCP_TOOL_NAMES) expect(TOOLS[n].level).toBe('auto');
  });

  it('refuses the coach’s other tools', async () => {
    const hidden = TOOL_NAMES.filter(n => !(MCP_TOOL_NAMES as readonly string[]).includes(n));
    expect(hidden).toContain('propose_change');
    for (const n of hidden) await expect(call(n)).rejects.toThrow(/not found/);
  });

  it('returns the same numbers as the in-app coach', async () => {
    const inApp = runTool('get_financial_snapshot', {}, { state: DATA.initialState(), assume: null }).result;
    const snapshot = await data('get_financial_snapshot');
    expect(snapshot).toEqual(JSON.parse(JSON.stringify(inApp)));
    expect(snapshot.monthly.free_cash_flow).toBe(1500);
    expect((await data('list_purchases')).affordability.all_together.shortfall).toBe(600);
    expect((await data('get_asset_analysis')).worth.assets).toBe(48000);
  });

  it('never mentions cards or tools the agent doesn’t have', async () => {
    const { tools } = await client.listTools();
    const texts = [
      JSON.stringify(tools),
      ...await Promise.all([
        call('get_financial_snapshot'), call('list_purchases'), call('get_asset_analysis'),
        call('compare_purchase_options', { most_urgent: 'laptop' }), call('preview_change', cheaperLaptop),
      ]).then(rs => rs.map(r => r.text)),
    ];
    for (const t of texts) expect(t).not.toMatch(/propose_change|choose_option|offer_choices|open_topic|app_help|shown_to_user|\bcard\b/);
  });

  it('a preview changes nothing for later calls', async () => {
    const before = await data('list_purchases');
    const p = await data('preview_change', cheaperLaptop);
    expect(p.saved).toBe(false);
    expect(p.after.purchase_options).not.toEqual(p.before.purchase_options);
    expect(await data('list_purchases')).toEqual(before);
  });

  it('bad arguments come back as an error the agent can correct', async () => {
    const missing = await call('preview_change', { changes: [{ field: 'purchase_price', amount: 1500 }] });
    expect(missing).toMatchObject({ isError: true, text: expect.stringContaining('purchase_id') });
    const unknown = await call('compare_purchase_options', { most_urgent: 'boat' });
    expect(unknown).toMatchObject({ isError: true, text: expect.stringContaining('"laptop"') });
  });
});
