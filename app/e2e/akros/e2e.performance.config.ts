import { web } from '@e2e-dev/web';
import type { E2EConfig } from 'e2e';
import { shopUrl } from './lib/env.ts';

const externalChromium = process.env.ONTOS_E2E_LOOPBACK_CDP;
if (externalChromium && !/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/.test(externalChromium)) {
  throw new Error('ONTOS_E2E_LOOPBACK_CDP must name a local dedicated test browser.');
}
export default {
  tests: 'performance/**/*.e2e.ts',
  targets: [
    {
      name: 'desktop',
      engine: web({
        locale: 'cs-CZ',
        timezoneId: 'Europe/Prague',
        viewport: { width: 1280, height: 800 },
        ...(externalChromium ? { connect: { cdpEndpoint: async () => externalChromium } } : {}),
      }),
      app: { url: shopUrl() },
    },
  ],
  secrets: { staffPassword: () => process.env.AKROS_STAFF_PASSWORD ?? '' },
  output: '.e2e/performance',
  video: 'off',
  trace: 'off',
  retries: 0,
  timeout: 240_000,
  workers: 1,
  reporters: ['list'],
} satisfies E2EConfig;
