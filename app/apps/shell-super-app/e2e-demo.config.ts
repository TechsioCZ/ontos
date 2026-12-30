import { web } from '@e2e-dev/web';
import { defineConfig } from 'e2e';

import { demoShell } from './tests/support/demo/demo-config.ts';

// Unlike the Shell integration suite, this uses the real composition started by mise run demo:up.
export default defineConfig({
  output: 'test-results/demo',
  reporters: ['line'],
  retries: 0,
  targets: [{ app: { url: demoShell }, engine: web(), name: 'chromium' }],
  tests: 'tests/demo-e2e/*.spec.ts',
  timeout: 45_000,
  workers: 2,
});
