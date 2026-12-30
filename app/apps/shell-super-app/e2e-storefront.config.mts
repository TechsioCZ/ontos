/// <reference types="node" />
import { fileURLToPath } from 'node:url';

import { web } from '@e2e-dev/web';
import { defineConfig } from 'e2e';
import { Result, Schema } from 'effect';

import { localChromium, SCRIPTS_OFF } from '../../e2e/tests/local-chromium.ts';
import { devServers } from './tests/e2e/dev-servers.ts';

/*
 * The browser project of the D25 storefront acceptance (#1577): the reference Storefront Application, reached under
 * `*.localhost` host names that Chromium maps to loopback (never `127.0.0.1` and never a host with a port, because a
 * NormalizedHost drops the port), once with JavaScript on and once with it off. A deployment's first HTML must hold up
 * without a single script running, so the second target is the one that proves server rendering.
 *
 * The application is the built one, served by `modern serve` as the composed acceptance serves it, with the deployment
 * profile of the first deployment of the world (`tests/storefront-e2e/serve-storefront.mts`). The composed acceptance
 * reads nothing of this configuration: its browser rows are `e2e-storefront-composed.config.mts`.
 */

const nodeProcess = process.getBuiltinModule('node:process');
const settings = Result.getOrThrow(
  Schema.decodeUnknownResult(
    Schema.Struct({
      STOREFRONT_PORT: Schema.optionalKey(
        Schema.NumberFromString.pipe(Schema.check(Schema.isInt(), Schema.isBetween({ maximum: 65_535, minimum: 1 }))),
      ),
    }),
  )(nodeProcess.env),
);
const port = settings.STOREFRONT_PORT ?? 4180;

/** Every `*.localhost` name resolves to loopback in the browser, so a deployment is told apart by its Host header alone. */
const LOOPBACK = `--host-resolver-rules=MAP *.localhost:80 127.0.0.1:${port}`;

/** A host no deployment approves is answered 404: the server is up, whatever the state of its Market. */
const app = { url: `http://127.0.0.1:${port}` };

export default defineConfig({
  fullyParallel: true,
  output: 'test-results/storefront',
  reporters: ['list'],
  retries: 0,
  services: {
    storefront: devServers(
      [
        {
          args: [fileURLToPath(new URL('tests/storefront-e2e/serve-storefront.mts', import.meta.url))],
          cwd: fileURLToPath(new URL('.', import.meta.url)),
          env: { STOREFRONT_PORT: String(port) },
          executable: 'node',
          notReadyFrom: 500,
          readyUrl: app.url,
        },
      ],
      { shutdownTimeout: 20_000, startupTimeout: 600_000 },
    ),
  },
  targets: [
    { app, engine: web({ browser: localChromium([LOOPBACK]) }), name: 'storefront-javascript' },
    { app, engine: web({ browser: localChromium([LOOPBACK, SCRIPTS_OFF]) }), name: 'storefront-no-javascript' },
  ],
  tests: 'tests/storefront-e2e/*.spec.ts',
  timeout: 30_000,
  workers: 2,
});
