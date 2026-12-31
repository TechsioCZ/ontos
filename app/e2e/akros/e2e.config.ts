import { htmlReporter } from '@e2e-dev/html-reporter';
import { web } from '@e2e-dev/web';
import type { E2EConfig } from 'e2e';
import { shopUrl } from './lib/env.ts';
import { LAYOUTS } from './lib/layouts.ts';
import { pageTimesReporter } from './page-times/report.ts';

const app = { url: shopUrl() };
export default {
  tests: ['setup/**/*.e2e.ts', 'page-times/**/*.e2e.ts', 'tests/**/*.e2e.ts'],
  targets: [
    { name: 'desktop', engine: web(LAYOUTS.desktop), app },
    { name: 'mobile', engine: web(LAYOUTS.mobile), app },
  ],
  // A failed attempt keeps one screenshot. No video and no trace: the HTML report and the failure message are the evidence.
  video: 'off',
  trace: 'off',
  retries: 0,
  timeout: 120_000,
  // Both targets share one verified account and therefore one active cart.
  workers: 1,
  reporters: ['list', htmlReporter(), pageTimesReporter()],
} satisfies E2EConfig;
