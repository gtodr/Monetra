import { defineConfig } from 'vite';

// Bundles the MCP server into one file that plain Node can run: npm run build:mcp
export default defineConfig({
  publicDir: false,
  ssr: { noExternal: true },
  build: { ssr: 'mcp/stdio.ts', outDir: 'dist-mcp', target: 'node22', rolldownOptions: { output: { entryFileNames: 'monetra-mcp.js' } } },
});
