import { expect } from 'e2e';
import { Redacted } from 'effect';

import { test } from '../shell-page.ts';
import type { ShellPage } from '../shell-page.ts';
import { demoCredential } from './demo-config.ts';
import { demoRuntime } from './demo-runtime.ts';

const LOGIN_FORM = 'form[data-hydrated]:has(input[name="login"])';

export const signIn = ({ browser, screen }: ShellPage, email: string) =>
  test.step(`Sign in as ${email}`, async () => {
    const credential = await demoRuntime.runPromise(demoCredential);
    await browser.goto('/en/login');
    await browser.locator(`${LOGIN_FORM} input[name="login"]`).fill(email);
    await browser.locator(`${LOGIN_FORM} input[name="password"]`).fill(Redacted.value(credential));
    await browser.locator(`${LOGIN_FORM} button[type="submit"]`).click();
    await expect(browser).toHaveURL(/\/en\/?$/u);
    await expect(screen.getByRole('complementary')).toBeVisible();
  });
