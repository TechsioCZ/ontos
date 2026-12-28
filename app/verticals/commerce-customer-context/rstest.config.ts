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
      root: new URL('.', import.meta.url).pathname,
      setupFiles: ['../../scripts/ci/integration-worker-setup.mts'],
      testEnvironment: 'node',
      testTimeout: 30_000,
      // Rstest decodes a chunk's source map synchronously on the first failed span. A single API-sized map
      // stalled the first 429 for 1.5 s, starving concurrent sends of their 1 s database checkout. Keep full
      // source maps, split at the same 1 MiB target Rstest uses for its inspector.
      tools: { rspack: { optimization: { splitChunks: { chunks: 'all', maxSize: 1_048_576 } } }, swc },
    },
    {
      include: ['tests/unit/**/*.test.ts'],
      name: 'unit',
      root: new URL('.', import.meta.url).pathname,
      testEnvironment: 'node',
      // Four times the slowest unit test without its own budget, 3_530 ms in gates runs 43616061381
      // and 43844802542. The silent 5000 ms Rstest default left that test only 1.4x headroom.
      testTimeout: 14_120,
      tools: { swc },
    },
  ],
  root: new URL('.', import.meta.url).pathname,
});
/* jscpd:ignore-end */
