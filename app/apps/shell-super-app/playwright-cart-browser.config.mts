/// <reference types="node" />
import { defineConfig, devices } from '@playwright/test';
import { Result, Schema } from 'effect';

/*
 * The browser project of the Cart journeys (E29 #1906): Chromium reaches the reference Storefront at `https://localhost` (or,
 * for a plain deployment, `http://localhost`), which it maps to the loopback port the run listens on. The harness starts this project itself, one
 * spec at a time, over the world its own run has up (`commerce-storefront-cart-browser.test.ts`): there is no web server
 * here.
 */

const nodeProcess = process.getBuiltinModule('node:process');
const settings = Result.getOrThrow(
  Schema.decodeUnknownResult(
    Schema.Struct({
      ONTOS_CART_BROWSER_ORIGIN: Schema.optionalKey(Schema.String),
      ONTOS_CART_BROWSER_PORT: Schema.NumberFromString,
      ONTOS_CART_BROWSER_SPKI: Schema.optionalKey(Schema.String),
    }),
  )(nodeProcess.env),
);
const port = String(settings.ONTOS_CART_BROWSER_PORT);
/*
 * A world that serves over https gives the fingerprint of its certificate's public key: the origin `https://localhost`
 * (port 443) is mapped to the harness's TLS terminator, and Chromium trusts exactly that key and no other certificate it
 * would refuse. Without a fingerprint the origin is plain http on port 80 (the Market choice deployment).
 */
const fingerprint = settings.ONTOS_CART_BROWSER_SPKI;
const host = new URL(settings.ONTOS_CART_BROWSER_ORIGIN ?? 'http://localhost').hostname;
const launchArgs =
  fingerprint === undefined
    ? [`--host-resolver-rules=MAP localhost:80 127.0.0.1:${port}`]
    : [
        `--host-resolver-rules=MAP ${host}:443 127.0.0.1:${port}`,
        `--ignore-certificate-errors-spki-list=${fingerprint}`,
      ];

export default defineConfig({
  expect: { timeout: 20_000 },
  fullyParallel: false,
  outputDir: nodeProcess.env['ONTOS_CART_BROWSER_TRACES'] ?? './test-results/cart-browser',
  projects: [
    {
      name: 'cart-javascript',
      use: {
        ...devices['Desktop Chrome'],
        launchOptions: { args: launchArgs },
      },
    },
  ],
  reporter: [['line']],
  retries: 0,
  testDir: './tests/cart-browser',
  testMatch: '**/*.spec.ts',
  timeout: 120_000,
  workers: 1,
});
