import { defineConfig, devices } from '@playwright/test';

// Unlike the Shell integration suite, this uses the real composition started by mise run demo:up.
export default defineConfig({
  forbidOnly: true,
  outputDir: './test-results/demo',
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  reporter: 'line',
  retries: 0,
  testDir: './tests/demo-e2e',
  timeout: 45_000,
  use: {
    baseURL: 'http://localhost:3020',
    trace: 'retain-on-failure',
  },
  workers: 2,
});
