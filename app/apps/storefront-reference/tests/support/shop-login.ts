import type { PageResponse } from '@e2e-dev/web';
import { expect } from 'e2e';
import type { Credential } from 'e2e';
import { accountPath } from '../../src/search/account-wire.ts';
import { test } from './shop-page.ts';
import type { ShopPage } from './shop-page.ts';

const FORM = 'form:has(input[type=email]):has(input[type=password])';

export const chooser = (page: ShopPage) => page.browser.locator('select[name="company"]');
/** The answer of the shop's account endpoint to one action. */
const accountReply = (action: string) => (reply: PageResponse) =>
  new URL(reply.url).pathname === accountPath &&
  reply.request.method === 'POST' &&
  new URLSearchParams(reply.request.postData ?? '').get('action') === action;
const loginUrl = (origin: string, path: string) => {
  const login = new URL(path, origin);
  if (login.origin !== origin || login.protocol !== 'https:' || login.pathname !== '/search') {
    throw new Error('Expected the HTTPS shop search sign-in page');
  }
  return login.href;
};
const signInButton = (page: ShopPage) => page.screen.getByRole('button', { name: /přihlásit|sign in/iu });
const signOutButton = (page: ShopPage) => page.screen.getByRole('button', { name: /odhlásit|sign out/iu });
export const signedOut = (page: ShopPage) =>
  test.step('The shop offers sign-in', async () => {
    await expect(signInButton(page)).toBeVisible();
  });

/** Signs in through the shop's own form, once the form is known to post to this shop's account endpoint. */
export const loginAt = (page: ShopPage, origin: string, path: string, shopper: Credential) =>
  test.step('Sign in', async () => {
    await page.browser.goto(loginUrl(origin, path));
    await signedOut(page);
    const local = await page.browser.evaluate(
      ({ expected, selector }) => {
        const form = document.querySelector<HTMLFormElement>(selector);
        return (
          location.origin === expected &&
          form !== null &&
          form.method === 'post' &&
          new URL(form.action).origin === location.origin &&
          new URL(form.action).pathname === '/search/account'
        );
      },
      { expected: origin, selector: FORM },
    );
    if (!local) {
      throw new Error('Expected a local sign-in form');
    }
    await page.browser.locator(`${FORM} input[type=email]`).fill(shopper.username);
    await page.browser.locator(`${FORM} input[type=password]`).fill(shopper.password);
    const answered = page.browser.waitForResponse(accountReply('login'));
    const [reply] = await Promise.all([answered, signInButton(page).click()]);
    expect(reply.status).toBe(204);
    await expect(signOutButton(page)).toBeVisible();
  });
export const signOut = (page: ShopPage) =>
  test.step('Sign out', async () => {
    const answered = page.browser.waitForResponse(accountReply('logout'));
    const [reply] = await Promise.all([answered, signOutButton(page).click()]);
    expect(reply.status).toBe(204);
    await signedOut(page);
  });
const submitCompany = (page: ShopPage, status: number) =>
  test.step('Choose the company', async () => {
    const answered = page.browser.waitForResponse(accountReply('company'));
    const button = page.screen.getByRole('button', { name: /vybrat firmu|select company/iu });
    const [reply] = await Promise.all([answered, button.click()]);
    expect(reply.status).toBe(status);
  });
/** Submits a company the chooser does not offer, as a forged form would, and expects the shop to refuse it. */
export const companyDenied = (page: ShopPage, foreign: string) =>
  test.step('Submit a company the shop does not offer', async () => {
    const added = await page.browser.evaluate((value) => {
      const select = document.querySelector<HTMLSelectElement>('select[name="company"]');
      if (select === null || [...select.options].some((option) => option.value === value)) {
        return false;
      }
      select.append(new Option('Unauthorized', value, true, true));
      return true;
    }, foreign);
    if (!added) {
      throw new Error('Expected a company chooser that does not offer the foreign company');
    }
    await submitCompany(page, 403);
  });
export const company = (page: ShopPage, label: string) =>
  test.step('Open the company', async () => {
    await page.screen.getByRole('combobox', { name: /firma|společnost|company/iu }).click();
    await page.screen.getByRole('option', { name: label }).click();
    await expect(chooser(page)).toHaveValue(label);
    await submitCompany(page, 204);
    await expect(chooser(page)).toHaveValue(label);
    return label;
  });
