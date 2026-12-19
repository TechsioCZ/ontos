import { htmlReporter } from '@e2e-dev/html-reporter';
import { web } from '@e2e-dev/web';
import type { E2EConfig } from 'e2e';
import { shopUrl } from './lib/env.ts';

const app = { url: shopUrl() };
const shared = { locale: 'cs-CZ', timezoneId: 'Europe/Prague' } as const;

export default {
  tests: 'tests/**/*.e2e.ts',
  targets: [
    { name: 'desktop', engine: web({ ...shared, viewport: { width: 1280, height: 720 } }), app },
    {
      // iPhone-sized viewport with an iPhone user agent. web() has no touch emulation; the layout is what is tested.
      name: 'mobile',
      engine: web({
        ...shared,
        viewport: { width: 390, height: 844 },
        deviceScaleFactor: 3,
        userAgent:
          'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
      }),
      app,
    },
  ],
  // A failed attempt keeps one screenshot. No video and no trace: the HTML report and the failure message are the evidence.
  video: 'off',
  trace: 'off',
  retries: 0,
  timeout: 120_000,
  // Both targets share one verified account and therefore one active cart.
  workers: 1,
  reporters: ['list', htmlReporter()],
} satisfies E2EConfig;
