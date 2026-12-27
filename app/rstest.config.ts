import { defineConfig } from '@rstest/core';

import { rstestBuildCache } from './scripts/ci/rstest-build-cache.mts';
import { jsonReportConfig } from './scripts/ci/rstest-json-report.mts';

// SWC rejects every generic arrow function in `.mts` files (even `<T,>(...)`) under its
// default mts/cts parser mode, and Rstest bundles the imported scripts through SWC.
const swc = {
  jsc: { parser: { disallowAmbiguousJsxLike: false, syntax: 'typescript' } },
} as const;

const shared = {
  ...rstestBuildCache(),
  testEnvironment: 'node',
  testTimeout: 120_000,
  tools: { swc },
} as const;

export default defineConfig({
  ...jsonReportConfig,
  projects: [
    {
      ...shared,
      exclude: ['scripts/scaffolding/**', 'scripts/integration/**'],
      include: ['scripts/**/*.test.mts'],
      name: 'scripts',
    },
    {
      ...shared,
      include: ['scripts/integration/**/*.test.mts'],
      name: 'integration',
      setupFiles: ['./scripts/ci/integration-worker-setup.mts'],
    },
    {
      ...shared,
      include: ['scripts/scaffolding/tests/**/*.test.mts'],
      name: 'generation',
    },
    {
      ...shared,
      include: ['tools/oxlint/effect-native/tests/*.test.mts'],
      name: 'lint-rules',
    },
  ],
});
