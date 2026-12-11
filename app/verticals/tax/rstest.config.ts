import { defineConfig } from '@rstest/core';

const swc = {
  jsc: { parser: { disallowAmbiguousJsxLike: false, syntax: 'typescript' } },
} as const;

export default defineConfig({
  projects: [
    {
      include: ['tests/integration/**/*.test.ts'],
      name: 'integration',
      root: import.meta.dirname,
      setupFiles: ['../../scripts/ci/integration-worker-setup.mts'],
      testEnvironment: 'node',
      testTimeout: 30_000,
      tools: { swc },
    },
    {
      include: ['tests/unit/**/*.test.ts'],
      name: 'unit',
      root: import.meta.dirname,
      testEnvironment: 'node',
      // Four times the slowest unit test measured here, 615 ms in gates runs 43616061381 and
      // 43844802542, instead of the silent 5000 ms Rstest default.
      testTimeout: 2460,
      tools: { swc },
    },
  ],
  root: import.meta.dirname,
});
