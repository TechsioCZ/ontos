import { expect, mergeTests, test } from '@playwright/test';
import { Redacted } from 'effect';

import { demoCredential } from './demo-config';
import { demoTest } from './demo-runtime';
import type { DemoWorkerFixtures } from './demo-runtime';

export const demoUiTest = mergeTests(
  demoTest,
  test.extend<{ signIn: (email: string) => ReturnType<typeof test.step> }, DemoWorkerFixtures>({
    signIn: async ({ demoRuntime, page }, runTest) => {
      await runTest(
        async (email) =>
          await test.step(`Sign in as ${email}`, async () => {
            await page.goto('/en/login');
            const form = page.locator('form[data-hydrated]').filter({ has: page.locator('input[name="login"]') });
            await form.getByRole('textbox', { name: /^Login \(required\)$/u }).fill(email);
            await form.getByLabel(/^Password/u).fill(Redacted.value(await demoRuntime.runPromise(demoCredential)));
            await form.getByRole('button', { exact: true, name: 'Login' }).click();
            await expect(page).toHaveURL(/\/en\/?$/u);
            await expect(page.getByRole('complementary', { name: 'Dashboard sidebar' })).toBeVisible();
          }),
      );
    },
  }),
);
