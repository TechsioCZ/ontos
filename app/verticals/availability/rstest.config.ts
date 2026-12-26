import { defineConfig } from '@rstest/core';

export default defineConfig({
  projects: [
    {
      include: ['tests/integration/**/*.test.ts'],
      name: 'integration',
      root: new URL('.', import.meta.url).pathname,
      setupFiles: ['../../scripts/ci/integration-worker-setup.mts'],
      testEnvironment: 'node',
      testTimeout: 300_000,
      tools: { swc: { jsc: { parser: { syntax: 'typescript' } } } },
    },
    {
      include: ['tests/unit/**/*.test.ts'],
      name: 'unit',
      root: new URL('.', import.meta.url).pathname,
      testEnvironment: 'node',
      // Four times the slowest unit test measured here, 635 ms in gates runs 43616061381 and
      // 43844802542, instead of the silent 5000 ms Rstest default.
      testTimeout: 2540,
      tools: { swc: { jsc: { parser: { syntax: 'typescript' } } } },
    },
  ],
  root: new URL('.', import.meta.url).pathname,
});
