import { localChromium, SCRIPTS_OFF } from '../../e2e/tests/local-chromium.ts';
import { web } from '@e2e-dev/web';
import type { E2EConfig } from 'e2e';

/*
 * The browser checks of the storefront's own pages (#1574): Chromium once with JavaScript on and once with it off. There is
 * no server: the tests render the real page components themselves and answer the browser's requests (see
 * `tests/browser/product.spec.ts`), because the application's server renders no page until its address store, host admission
 * and disclosure gate are wired. A test tagged `scripts-off` runs with JavaScript off as well, one
 * tagged `scripts-off-only` runs only so; `test:browser` selects them by target.
 */
const app = { url: 'https://storefront.harness.test' };

export default {
  fullyParallel: true,
  output: 'test-results/browser',
  reporters: ['list'],
  retries: 0,
  targets: [
    { app, engine: web(), name: 'javascript' },
    { app, engine: web({ browser: localChromium([SCRIPTS_OFF]) }), name: 'no-javascript' },
  ],
  tests: 'tests/browser/*.spec.ts',
  timeout: 20_000,
  trace: 'off',
  workers: 2,
} satisfies E2EConfig;
