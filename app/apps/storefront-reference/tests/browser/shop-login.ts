import type { Page, Response } from '@playwright/test';
import { accountPath } from '../../src/search/account-wire.ts';

export const submitLogin = (button: Element, credentials: { email: string; origin: string; password: string }) => {
  const form = button.closest('form');
  const user = form?.querySelector<HTMLInputElement>('input[type=email]');
  const secret = form?.querySelector<HTMLInputElement>('input[type=password]');
  if (
    location.origin !== credentials.origin ||
    !form ||
    new URL(form.action).origin !== location.origin ||
    new URL(form.action).pathname !== '/search/account' ||
    form.method !== 'post' ||
    !user ||
    !secret
  ) {
    throw new Error('Expected a local sign-in form');
  }
  user.value = credentials.email;
  secret.value = credentials.password;
  form.requestSubmit();
};

export const chooser = (page: Page) => page.locator('select[name="company"]');
export const accountReply = (page: Page, action: string) => {
  const endpoint = new URL(accountPath, page.url()).href;
  return (reply: Response) =>
    reply.url() === endpoint &&
    reply.request().method() === 'POST' &&
    new URLSearchParams(reply.request().postData() ?? '').get('action') === action;
};
export const loginUrl = (origin: string, path: string) => {
  const login = new URL(path, origin);
  if (login.origin !== origin || login.protocol !== 'https:' || login.pathname !== '/search') {
    throw new Error('Expected the HTTPS shop search sign-in page');
  }
  return login.href;
};
export const signInButton = (page: Page) => page.getByRole('button', { name: /přihlásit|sign in/iu });
export const signOutButton = (page: Page) => page.getByRole('button', { name: /odhlásit|sign out/iu });
export const companyButton = (page: Page) => page.getByRole('button', { name: /vybrat firmu|select company/iu });
export const companyTrigger = (page: Page) => page.getByRole('combobox', { name: /firma|společnost|company/iu });
