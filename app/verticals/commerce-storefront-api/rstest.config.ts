import { defineConfig } from '@rstest/core';

export default defineConfig({
  projects: [
    {
      include: ['tests/unit/**/*.test.ts'],
      name: 'unit',
      root: new URL('.', import.meta.url).pathname,
      testEnvironment: 'node',
      // Eight times the slowest unit test here, 308 ms measured locally and not yet in CI, instead of the
      // silent 5000 ms Rstest default.
      testTimeout: 2464,
      // Rstest synchronously decodes a chunk's map on the first failed span. The full API map stalled a
      // refusal for 1.5 s. Keep source maps and use Rstest's inspector target of 1 MiB per chunk.
      tools: {
        rspack: { optimization: { splitChunks: { chunks: 'all', maxSize: 1_048_576 } } },
        swc: { jsc: { parser: { syntax: 'typescript' } } },
      },
    },
  ],
  root: new URL('.', import.meta.url).pathname,
});
