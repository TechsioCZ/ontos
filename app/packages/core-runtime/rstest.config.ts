import { defineConfig } from '@rstest/core';

import { rstestBuildCache } from '../../scripts/ci/rstest-build-cache.mts';
import { jsonReportConfig } from '../../scripts/ci/rstest-json-report.mts';

export default defineConfig({
  ...jsonReportConfig,
  projects: [
    {
      ...rstestBuildCache(),
      include: ['tests/unit/**/*.test.ts'],
      name: 'unit',
      testEnvironment: 'node',
      // Four times the slowest unit test without its own budget, 714 ms in gates runs 43616061381
      // and 43844802542, instead of the silent 5000 ms Rstest default. The few tests that spawn a
      // real child process carry their own measured budget.
      testTimeout: 2856,
    },
    {
      ...rstestBuildCache(),
      include: ['tests/component/**/*.test.tsx'],
      name: 'component',
      testEnvironment: 'happy-dom',
      testTimeout: 2856,
      tools: { swc: { jsc: { transform: { react: { runtime: 'automatic' } } } } },
    },
    {
      ...rstestBuildCache(),
      include: ['tests/integration/**/*.test.ts'],
      name: 'integration',
      setupFiles: ['../../scripts/ci/integration-worker-setup.mts'],
      testEnvironment: 'node',
      testTimeout: 30_000,
    },
  ],
});
