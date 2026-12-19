import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import { appTools, defineConfig } from '@modern-js/app-tools';
import { getBuildConfigEnvironment } from '@modern-js/app-tools-extensions/config';
import { i18nPlugin } from '@modern-js/plugin-i18n';
import { tanstackRouterPlugin } from '@modern-js/plugin-tanstack';
import { runtimePlugin } from '@modern-js/runtime/cli';
import { getOrElse as getOptionOrElse } from 'effect/Option';
import { getOrThrow as getResultOrThrow } from 'effect/Result';
import { Literal, is } from 'effect/Schema';

import { readStorefrontPort } from './server/storefront-port.ts';

const BROWSER_TARGETS = ['Chrome >= 144', 'Safari >= 27', 'iOS >= 27'];
const DEFAULT_PORT = 4180;

const port = readStorefrontPort(getBuildConfigEnvironment('STOREFRONT_PORT')).pipe(
  getResultOrThrow,
  getOptionOrElse(() => DEFAULT_PORT),
);
const separateTypecheck = is(Literal('1'))(getBuildConfigEnvironment('ONTOS_CI_TYPECHECK_SEPARATE'));
const development = is(Literal('development'))(getBuildConfigEnvironment('NODE_ENV'));

// The app renders without React Server Components. Outside the UltraModern preset, which requires a
// Shell or vertical topology identity, the runtime's disabled-RSC stubs have to be aliased here.
const require = createRequire(import.meta.url);
const fromApp = { paths: [fileURLToPath(new URL('package.json', import.meta.url))] };

export default defineConfig({
  output: {
    disableTsChecker: separateTypecheck || development,
    overrideBrowserslist: BROWSER_TARGETS,
    ...(separateTypecheck ? { sourceMap: { js: false } } : undefined),
  },
  plugins: [
    appTools(),
    runtimePlugin(),
    tanstackRouterPlugin(),
    // Registry owns public addresses, so the framework never detects or redirects by language.
    i18nPlugin({
      localeDetection: {
        fallbackLanguage: 'en',
        i18nextDetector: false,
        languages: ['en', 'cs'],
        localePathRedirect: false,
      },
      reactI18next: false,
    }),
  ],
  resolve: {
    alias: {
      'react-server-dom-rspack/client.browser$': require.resolve(
        '@modern-js/runtime-extensions/rsc-disabled/rscDisabledClientBrowserRuntime',
        fromApp,
      ),
      'react-server-dom-rspack/client.edge$': require.resolve(
        '@modern-js/runtime-extensions/rsc-disabled/rscDisabledClientEdgeRuntime',
        fromApp,
      ),
      'react-server-dom-rspack/client.node$': require.resolve(
        '@modern-js/runtime-extensions/rsc-disabled/rscDisabledClientNodeRuntime',
        fromApp,
      ),
      'react-server-dom-rspack/server.edge$': require.resolve(
        '@modern-js/runtime-extensions/rsc-disabled/rscDisabledServerEdgeRuntime',
        fromApp,
      ),
      'react-server-dom-rspack/server.node$': require.resolve(
        '@modern-js/runtime-extensions/rsc-disabled/rscDisabledServerNodeRuntime',
        fromApp,
      ),
    },
  },
  // Streaming is required: only there does a failed server render reach the render-failure guard.
  server: { port, ssr: { mode: 'stream' } },
  tools: {
    // A function replaces the framework's ['defaults'] list, so CSS gets the same targets as JavaScript.
    autoprefixer: (config) => ({ ...config, overrideBrowserslist: BROWSER_TARGETS }),
    // As in the workspace preset: the build-time checker reads referenced packages instead of building them.
    tsChecker: { typescript: { build: false } },
  },
});
