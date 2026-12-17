// fallow-ignore-file code-duplication -- Owner-local protocol code intentionally mirrors its peer owner while preserving separate deployment and persistence authority.
/* jscpd:ignore-start -- Owner-local protocol code intentionally mirrors its peer owner while preserving separate deployment and persistence authority. */
import { defineConfig } from '@rstest/core';

const swc = { jsc: { parser: { disallowAmbiguousJsxLike: false, syntax: 'typescript' } } } as const;

export default defineConfig({
  projects: [
    {
      include: ['tests/integration/**/*.test.ts'],
      maxConcurrency: 2,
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
      // Four times the slowest unit test without its own budget, 3_530 ms in gates runs 43616061381
      // and 43844802542. The silent 5000 ms Rstest default left that test only 1.4x headroom.
      testTimeout: 14_120,
      tools: { swc },
    },
  ],
  root: import.meta.dirname,
});
/* jscpd:ignore-end */
