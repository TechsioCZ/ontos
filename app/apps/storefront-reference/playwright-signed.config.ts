import { fileURLToPath } from 'node:url';
import { defineConfig } from '@playwright/test';
import { prepareSignedRun } from './tests/browser/signed-inputs.ts';

const listOnly = prepareSignedRun();
export default defineConfig({
  expect: { timeout: 15_000 },
  forbidOnly: true,
  outputDir: './test-results/signed',
  quiet: true,
  reporter: listOnly ? [['list']] : [[fileURLToPath(import.meta.resolve('./tests/browser/signed-reporter.ts'))]],
  retries: 0,
  testDir: './tests/browser',
  testMatch: fileURLToPath(import.meta.resolve('./tests/browser/signed.proof.ts')),
  timeout: 120_000,
  use: { screenshot: 'off', serviceWorkers: 'block', trace: 'off', video: 'off' },
  workers: 1,
});
