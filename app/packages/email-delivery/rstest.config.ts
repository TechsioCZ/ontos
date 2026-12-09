import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { defineConfig } from '@rstest/core';

export default defineConfig({
  output: { distPath: fileURLToPath(new URL(`ontos-email-rstest-${process.pid}`, pathToFileURL(`${tmpdir()}/`))) },
  projects: [
    {
      include: ['tests/unit/**/*.test.ts'],
      name: 'unit',
      testEnvironment: 'node',
    },
    {
      include: ['tests/integration/**/*.test.ts'],
      name: 'integration',
      setupFiles: ['../../scripts/ci/integration-worker-setup.mts'],
      testEnvironment: 'node',
      testTimeout: 30_000,
    },
  ],
});
