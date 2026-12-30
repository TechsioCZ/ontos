/// <reference types="node" />
import { web } from '@e2e-dev/web';
import { defineConfig } from 'e2e';
import { Result, Schema } from 'effect';

import { localChromium, SCRIPTS_OFF } from '../../e2e/tests/local-chromium.ts';
import { browserResultReporter } from './tests/support/storefront-acceptance/browser-result.ts';

/*
 * The browser rows of the composed D25 acceptance (#1577). The harness starts this project itself, over the
 * deployments its own run has up (`tests/support/storefront-acceptance/browser-session.ts`): it starts no server
 * here. A title starts with the id of the row it answers. Every test leaves a trace, which is what the row cites.
 */

const nodeProcess = process.getBuiltinModule('node:process');
const settings = Result.getOrThrow(
  Schema.decodeUnknownResult(
    Schema.Struct({
      ONTOS_STOREFRONT_APP_URL: Schema.String,
      ONTOS_STOREFRONT_BROWSER_OUTPUT: Schema.String,
      ONTOS_STOREFRONT_BROWSER_RESULT: Schema.String,
      ONTOS_STOREFRONT_HOST_RULES: Schema.String,
    }),
  )(nodeProcess.env),
);

/** Every `*.localhost` name resolves to loopback in the browser, so a deployment is told apart by its Host header alone. */
const LOOPBACK = `--host-resolver-rules=${settings.ONTOS_STOREFRONT_HOST_RULES}`;

const app = { url: settings.ONTOS_STOREFRONT_APP_URL };

export default defineConfig({
  // An ask in place reads the owners, which takes seconds on a loaded machine.
  assertionTimeout: 20_000,
  output: settings.ONTOS_STOREFRONT_BROWSER_OUTPUT,
  reporters: ['line', browserResultReporter(settings.ONTOS_STOREFRONT_BROWSER_RESULT)],
  retries: 0,
  targets: [
    { app, engine: web({ browser: localChromium([LOOPBACK]) }), name: 'composed-javascript' },
    { app, engine: web({ browser: localChromium([LOOPBACK, SCRIPTS_OFF]) }), name: 'composed-no-javascript' },
  ],
  tests: 'tests/storefront-composed/*.spec.ts',
  timeout: 120_000,
  trace: 'on',
  workers: 1,
});
