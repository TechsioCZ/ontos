/// <reference types="node" />
import { defineConfig, devices } from '@playwright/test';
import { Result, Schema } from 'effect';

/*
 * The browser project of the D25 storefront acceptance (#1577): the reference Storefront Application, reached under
 * `*.localhost` host names that Chromium maps to loopback (never `127.0.0.1` and never a host with a port, because a
 * NormalizedHost drops the port), once with JavaScript on and once with it off. A deployment's first HTML must hold up
 * without a single script running, so the second project is the one that proves server rendering.
 *
 * The application is the built one, served by `modern serve` as the composed acceptance serves it, with the deployment
 * profile of the first deployment of the world (`tests/storefront-e2e/serve-storefront.mts`). The composed acceptance
 * reads nothing of this project: its browser rows are `playwright-storefront-composed.config.mts`.
 */

const nodeProcess = process.getBuiltinModule('node:process');
const PortSchema = Schema.NumberFromString.pipe(
  Schema.check(Schema.isInt(), Schema.isBetween({ maximum: 65_535, minimum: 1 })),
);
const settings = Result.getOrThrow(
  Schema.decodeUnknownResult(
    Schema.Struct({
      CI: Schema.optionalKey(Schema.String),
      ONTOS_STOREFRONT_PLAYWRIGHT_JSON: Schema.optionalKey(Schema.String),
      STOREFRONT_PORT: Schema.optionalKey(PortSchema),
    }),
  )(nodeProcess.env),
);
const port = settings.STOREFRONT_PORT ?? 4180;
const resultFile = settings.ONTOS_STOREFRONT_PLAYWRIGHT_JSON ?? './test-results/storefront-results.json';

/** Every `*.localhost` name resolves to loopback in the browser, so a deployment is told apart by its Host header alone. */
const loopbackMapping = `--host-resolver-rules=MAP *.localhost:80 127.0.0.1:${port}`;

/** Spelled from this file, so the server the browser tests start has a reader the dead-code audit can see. */
const server = nodeProcess
  .getBuiltinModule('node:url')
  .fileURLToPath(new URL('tests/storefront-e2e/serve-storefront.mts', import.meta.url));

const browser = {
  ...devices['Desktop Chrome'],
  launchOptions: { args: [loopbackMapping] },
  trace: 'on' as const,
};

export default defineConfig({
  forbidOnly: settings.CI !== undefined,
  fullyParallel: true,
  // Beside the other browser traces, so the failure diagnostics upload finds them, and apart from them so neither run clears the other's.
  outputDir: './test-results/storefront',
  projects: [
    { name: 'storefront-javascript', use: browser },
    { name: 'storefront-no-javascript', use: { ...browser, javaScriptEnabled: false } },
  ],
  reporter: [['line'], ['json', { outputFile: resultFile }]],
  retries: 0,
  testDir: './tests/storefront-e2e',
  // The server's output reaches the job log, so a failed browser test is traced to the server's logged cause. The port is
  // the readiness probe: the application answers 503 or 404 by design, which a URL probe would not count as ready.
  webServer: {
    command: `node "${server}"`,
    env: { STOREFRONT_PORT: String(port) },
    port,
    reuseExistingServer: false,
    stdout: 'pipe',
    timeout: 600_000,
  },
  workers: 2,
});
