import { defineConfig } from '@rstest/core';

// SWC rejects every generic arrow function in `.mts` files (even `<T,>(...)`) under its
// default mts/cts parser mode, and Rstest bundles the imported scripts through SWC.
const swc = {
  jsc: { parser: { disallowAmbiguousJsxLike: false, syntax: 'typescript' } },
} as const;

const shared = {
  testEnvironment: 'node',
  testTimeout: 120_000,
  tools: { swc },
} as const;

// Operator acceptance needs an environment no gate provisions: the reset Nájempark stack serving on
// localhost:3020. `pnpm test:operator` runs it; scripts/demo/README.md describes its preparation.
const operatorTests = ['scripts/integration/siampark-demo-http.test.mts'];

// These migration tests create their own databases and fixture roles on a PostgreSQL 18 cluster their job owns and
// names (MIGRATION_EQUIVALENCE_TEST_DATABASE_URL). An integration lane's cluster holds the shared baseline and no
// such endpoint, so the deployment bootstrap row runs this project on the cluster it migrates itself.
const ownedClusterTests = [
  'scripts/integration/migration-equivalence.test.mts',
  'scripts/integration/migration-lock.test.mts',
];
// Local throughput benchmarks take minutes to hours at their default scale; ordinary CI rows never collect them.
const localBenchmarkTests = [
  'scripts/integration/symmy-customer-import-benchmark.test.mts',
  'scripts/integration/symmy-product-import-benchmark.test.mts',
  'scripts/integration/symmy-price-import-benchmark.test.mts',
];
// Negated include patterns, not `exclude`: a command-line --exclude (the root tasks of
// scripts/ci/run-integration-suites.sh) replaces a project's exclude list, so these files would rejoin the suite.
const elsewhere = [...operatorTests, ...ownedClusterTests, ...localBenchmarkTests].map((file) => `!${file}`);

// These use Node's test context (including t.mock), and run through the demo matrix's native CI row.
export const nativeScriptTests = [
  'scripts/demo/symmy-demo-source-policies.test.mts',
  'scripts/ops/stage-symmy-full-function-proof.test.mts',
  'scripts/ops/stage-symmy-negative-proof.test.mts',
  'scripts/ops/stage-symmy-storefront-proof.test.mts',
  'scripts/tests/inventory-on-hand-exports.test.mts',
  'scripts/zerops/production-declarations.test.mts',
  'e2e/akros/page-times/verdict.test.mts',
  'scripts/demo/akros-currency-authority.test.mjs',
  'scripts/demo/akros-currency-preflight.test.mjs',
  'e2e/akros/acceptance/carts-answer.test.mjs',
  'e2e/akros/acceptance/draft-carts.test.mjs',
  'e2e/akros/acceptance/draft-name.test.mjs',
  'e2e/akros/acceptance/ledger.test.mjs',
  'scripts/zerops/prove-storefront-artifact.test.mjs',
];

export default defineConfig({
  projects: [
    {
      ...shared,
      exclude: ['scripts/scaffolding/**', 'scripts/integration/**'],
      include: ['scripts/**/*.test.mts', ...nativeScriptTests.map((file) => `!${file}`)],
      name: 'scripts',
    },
    {
      ...shared,
      include: ['scripts/integration/**/*.test.mts', ...elsewhere],
      name: 'integration',
      setupFiles: ['./scripts/ci/integration-worker-setup.mts'],
    },
    {
      ...shared,
      include: localBenchmarkTests,
      name: 'benchmarks',
      setupFiles: ['./scripts/ci/integration-worker-setup.mts'],
    },
    {
      ...shared,
      include: operatorTests,
      name: 'operator',
    },
    {
      ...shared,
      include: ownedClusterTests,
      name: 'owned-cluster',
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
