import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { withModernConfig } from '@modern-js/adapter-rstest';
import { defineConfig } from '@rstest/core';
import type { Rspack } from '@rstest/core';
import { Result, Schema } from 'effect';

Object.assign(globalThis, { require: createRequire(import.meta.url) });

const encodedSiteUrl = Result.getOrThrow(
  Schema.encodeResult(Schema.fromJsonString(Schema.String))('http://localhost:3020'),
);

// Better Auth's ESM graph uses top-level await; keep it native instead of lowering it into
// the CommonJS unit bundle (Rspack otherwise emits invalid async dependency wrappers).
const externalizeRuntimeDependencies = (
  { request }: Rspack.ExternalItemFunctionData,
  resolveExternal: (error?: Error, external?: string) => void,
): void => {
  resolveExternal(
    undefined,
    request !== undefined && /^(?:@better-auth\/|better-auth(?:\/|$))/u.test(request)
      ? `module-import ${pathToFileURL(createRequire(import.meta.url).resolve(request)).href}`
      : undefined,
  );
};

const coreRuntimeRoot = new URL('../../packages/core-runtime/', import.meta.url).href;
// Generated owner modules are imported natively from disk, so core-runtime must be one Node
// instance shared by the test bundle and those modules (brand symbols, private fields).
const externalizeCoreRuntime = (
  { context, request }: Rspack.ExternalItemFunctionData,
  resolveExternal: (error?: Error, external?: string) => void,
): void => {
  if (request === undefined || context === undefined) {
    resolveExternal();
    return;
  }
  if (/^@app\/core-runtime(?:\/|$)/u.test(request)) {
    resolveExternal(undefined, `module-import ${pathToFileURL(createRequire(import.meta.url).resolve(request)).href}`);
    return;
  }
  const resolved = request.startsWith('.') ? pathToFileURL(`${context}/${request}`).href : undefined;
  if (resolved !== undefined && resolved.startsWith(coreRuntimeRoot)) {
    resolveExternal(undefined, `module-import ${resolved}`);
    return;
  }
  resolveExternal();
};

// SWC rejects every generic arrow function in the imported `scripts/**/*.mts` files (even
// `<T,>(...)`) under its default mts/cts parser mode. The parser key is missing from the
// bundled swc types, so the object is declared here instead of inline.
const swc = {
  jsc: { parser: { disallowAmbiguousJsxLike: false, syntax: 'typescript' } },
} as const;

// The person-invitation proof needs a migrated people_model_scratch_* database and a local SpiceDB whose schema it
// rewrites; no gate provisions one. `pnpm test:operator` runs it (app/scripts/demo/README.md).
const operatorTests = ['tests/integration/person-invitation-runtime.test.ts'];
const replayTests = [
  'tests/integration/agent-entities-replay.test.ts',
  'tests/integration/agent-entities-replay-authority.test.ts',
  'tests/integration/agent-entities-replay-targets.test.ts',
  'tests/integration/agent-entities-replay-withdrawal.test.ts',
];
const integration = {
  source: {
    define: {
      ULTRAMODERN_SITE_URL: encodedSiteUrl,
    },
  },
  testEnvironment: 'node' as const,
  testTimeout: 30_000,
  tools: { rspack: { externals: [externalizeRuntimeDependencies, externalizeCoreRuntime] }, swc },
};

export default defineConfig({
  output: { distPath: fileURLToPath(new URL(`ontos-shell-rstest-${process.pid}`, pathToFileURL(`${tmpdir()}/`))) },
  performance: { buildCache: false },
  projects: [
    {
      clearMocks: true,
      extends: withModernConfig({
        configPath: './modern.rstest.config.ts',
      }),
      include: ['tests/unit/**/*.{test,spec}.?(c|m)[jt]s?(x)'],
      name: 'unit',
      // The .14 TanStack runtime has async SSR dependencies that require ESM test output.
      output: {
        module: true,
      },
      plugins: [
        {
          name: 'ontos:unit-without-ssr-compilation',
          remove: ['@modern-js/builder-plugin-ssr'],
          setup() {
            // This plugin only removes SSR compilation from browser lifecycle tests.
          },
        },
      ],
      restoreMocks: true,
      source: {
        define: {
          'import.meta.env.MODERN_TARGET': "'browser'",
          ULTRAMODERN_SITE_URL: encodedSiteUrl,
        },
      },
      testEnvironment: 'happy-dom',
      tools: { rspack: { externals: [externalizeRuntimeDependencies] } },
    },
    {
      ...integration,
      exclude: [...operatorTests, ...replayTests],
      include: ['tests/integration/**/*.test.ts'],
      name: 'integration',
      setupFiles: ['../../scripts/ci/integration-worker-setup.mts'],
    },
    {
      ...integration,
      include: replayTests,
      name: 'integration-replay',
      setupFiles: ['../../scripts/ci/integration-worker-setup.mts'],
    },
    {
      ...integration,
      include: operatorTests,
      name: 'operator',
    },
  ],
});
