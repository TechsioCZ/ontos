import { localChromium, SCRIPTS_OFF } from '../../e2e/tests/local-chromium.ts';
import { web } from '@e2e-dev/web';
import type { E2EConfig } from 'e2e';
import { settings } from './tests/support/live-inputs.ts';

/*
 * The search and catalogue journeys on a deployed shop, run by an operator (`scripts/search-dev-proof/README.md`). A journey
 * whose own input is not set is reported as skipped with the variable it needs.
 */
const { STOREFRONT_LIVE_EMAIL: username, STOREFRONT_LIVE_PASSWORD: password } = settings;
const app = { url: settings.STOREFRONT_LIVE_BASE_URL };
const credentials = username === undefined || password === undefined ? {} : { shopper: { password, username } };

export default {
  credentials,
  output: 'test-results/live',
  reporters: ['list'],
  retries: 0,
  targets: [
    { app, engine: web(), name: 'javascript' },
    { app, engine: web({ browser: localChromium([SCRIPTS_OFF]) }), name: 'no-javascript' },
  ],
  tests: 'tests/live/*.spec.ts',
  timeout: 60_000,
  trace: 'off',
  workers: 1,
} satisfies E2EConfig;
