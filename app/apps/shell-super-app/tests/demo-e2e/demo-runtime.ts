import { test } from '@playwright/test';
import { ConfigProvider, ManagedRuntime } from 'effect';

export interface DemoWorkerFixtures {
  readonly demoConfigProvider: ConfigProvider.ConfigProvider;
  readonly demoRuntime: ManagedRuntime.ManagedRuntime<never, never>;
}

export const demoTest = test.extend<object, DemoWorkerFixtures>({
  demoConfigProvider: [ConfigProvider.fromEnv(), { option: true, scope: 'worker' }],
  demoRuntime: [
    async ({ demoConfigProvider }, runWorker) => {
      const runtime = ManagedRuntime.make(ConfigProvider.layer(demoConfigProvider));
      try {
        await runWorker(runtime);
      } finally {
        await runtime.dispose();
      }
    },
    { scope: 'worker' },
  ],
});
