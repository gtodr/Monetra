import { loadEnv } from 'vite';
import { defineConfig } from 'vitest/config';
import { coachApi } from './server/vite-plugin.ts';

// LLM_*, KV_* and COACH_* are for the server only: without the VITE_ prefix, Vite never bundles it into the frontend
export default defineConfig(({ mode }) => ({
  plugins: [coachApi(loadEnv(mode, process.cwd(), ['LLM_', 'KV_', 'COACH_']))],
  server: { host: '127.0.0.1', port: 5173, strictPort: true },
  test: { environment: 'node', include: ['tests/**/*.test.ts'] },
}));
