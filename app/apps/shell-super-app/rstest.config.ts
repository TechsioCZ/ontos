import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

import { withModernConfig } from '@modern-js/adapter-rstest';
import { defineConfig } from '@rstest/core';
import type { Rspack } from '@rstest/core';
import { Result, Schema } from 'effect';

import { rstestBuildCache } from '../../scripts/ci/rstest-build-cache.mts';
import { jsonReportConfig } from '../../scripts/ci/rstest-json-report.mts';

Object.assign(globalThis, { require: createRequire(import.meta.url) });

const modernConfigPath = './modern.rstest.config.ts';
const unitCache = rstestBuildCache([modernConfigPath]);
const encodedSiteUrl = Result.getOrThrow(
  Schema.encodeResult(Schema.fromJsonString(Schema.String))('http://localhost:3020'),
);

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
    resolveExternal(undefined, `module-import ${request}`);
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

export default defineConfig({
  ...jsonReportConfig,
  projects: [
    {
      ...unitCache,
      clearMocks: true,
      extends: withModernConfig({
        configPath: modernConfigPath,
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
    },
    {
      ...rstestBuildCache(),
      include: ['tests/integration/**/*.test.ts'],
      name: 'integration',
      setupFiles: ['../../scripts/ci/integration-worker-setup.mts'],
      source: {
        define: {
          ULTRAMODERN_SITE_URL: encodedSiteUrl,
        },
      },
      testEnvironment: 'node',
      testTimeout: 30_000,
      tools: { rspack: { externals: [externalizeCoreRuntime] }, swc },
    },
  ],
});
