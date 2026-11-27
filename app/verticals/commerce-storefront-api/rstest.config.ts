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
      tools: { swc: { jsc: { parser: { syntax: 'typescript' } } } },
    },
  ],
  root: new URL('.', import.meta.url).pathname,
});
