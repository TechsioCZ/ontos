import { defineConfig, devices } from '@playwright/test';
import { Result, Schema } from 'effect';

/*
 * The browser checks of the storefront's own pages (#1574), in the shape of the composed acceptance's browser project
 * (`apps/shell-super-app/playwright-storefront.config.mts`): Chromium once with JavaScript on and once with it off. There is
 * no server: the spec renders the real page components itself and answers the browser's requests (see `tests/browser/product.spec.ts`),
 * because the application's server renders no page until its address store, host admission and disclosure gate are wired.
 */
const nodeProcess = process.getBuiltinModule('node:process');
const settings = Result.getOrThrow(
  Schema.decodeUnknownResult(Schema.Struct({ CI: Schema.optionalKey(Schema.String) }))(nodeProcess.env),
);

export default defineConfig({
  expect: { timeout: 5000 },
  forbidOnly: settings.CI !== undefined,
  fullyParallel: true,
  outputDir: './test-results/browser',
  projects: [
    { name: 'javascript', use: { ...devices['Desktop Chrome'] } },
    { name: 'no-javascript', use: { ...devices['Desktop Chrome'], javaScriptEnabled: false } },
  ],
  reporter: [['line']],
  retries: 0,
  testDir: './tests/browser',
  testMatch: '**/*.spec.ts',
  timeout: 20_000,
  workers: 2,
});
