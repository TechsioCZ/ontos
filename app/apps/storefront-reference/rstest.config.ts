import { defineConfig } from '@rstest/core';

export default defineConfig({
  projects: [
    {
      include: ['tests/unit/**/*.test.ts'],
      name: 'unit',
      testEnvironment: 'node',
      tools: { swc: { jsc: { transform: { react: { runtime: 'automatic' } } } } },
    },
    {
      // Needs the build: it starts the real server from `dist` and never passes without it.
      include: ['tests/served/**/*.test.ts'],
      name: 'served',
      testEnvironment: 'node',
    },
  ],
});
