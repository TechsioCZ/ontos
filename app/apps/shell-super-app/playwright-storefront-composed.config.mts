/// <reference types="node" />
import { defineConfig, devices } from '@playwright/test';
import { Result, Schema } from 'effect';

/*
 * The browser rows of the composed D25 acceptance (#1577). The harness starts this project itself, over the
 * deployments its own run has up (`tests/support/storefront-acceptance/browser-session.ts`): there is no web server
 * here. A title starts with the id of the row it answers. Every test leaves a trace, which is what the row cites.
 */

const nodeProcess = process.getBuiltinModule('node:process');
const settings = Result.getOrThrow(
  Schema.decodeUnknownResult(
    Schema.Struct({
      ONTOS_STOREFRONT_HOST_RULES: Schema.String,
      ONTOS_STOREFRONT_PLAYWRIGHT_JSON: Schema.String,
      ONTOS_STOREFRONT_PLAYWRIGHT_OUTPUT: Schema.String,
    }),
  )(nodeProcess.env),
);

/** Every `*.localhost` name resolves to loopback in the browser, so a deployment is told apart by its Host header alone. */
const browser = {
  ...devices['Desktop Chrome'],
  launchOptions: {
    args: [`--host-resolver-rules=${settings.ONTOS_STOREFRONT_HOST_RULES}`],
  },
  // No screenshots or sources: the trace holds what the browser was sent and did, and no file of this machine.
  trace: { mode: 'on' as const, screenshots: false, snapshots: true, sources: false },
};

export default defineConfig({
  // An ask in place reads the owners, which takes seconds on a loaded machine.
  expect: { timeout: 20_000 },
  fullyParallel: false,
  outputDir: settings.ONTOS_STOREFRONT_PLAYWRIGHT_OUTPUT,
  projects: [
    { name: 'composed-javascript', testMatch: '**/*-js-on.spec.ts', use: browser },
    { name: 'composed-no-javascript', testMatch: '**/*-js-off.spec.ts', use: { ...browser, javaScriptEnabled: false } },
  ],
  reporter: [['json', { outputFile: settings.ONTOS_STOREFRONT_PLAYWRIGHT_JSON }]],
  retries: 0,
  testDir: './tests/storefront-composed',
  timeout: 120_000,
  workers: 1,
});
