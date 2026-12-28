import { expect } from '@playwright/test';
import { Effect, Layer, ManagedRuntime } from 'effect';
import type { Page } from '@playwright/test';

/*
 * Signs a visitor in through the sign-in page of the reference storefront, the way a person does: the real form, its real
 * fields and its real button, then the page the visitor was sent back to. Nothing is injected into the browser: the
 * HttpOnly session cookie is whatever the storefront's own backend set. The composed acceptance reuses this helper
 * against the real world (E29 #1998, S3); it needs only a Playwright `Page` whose context reaches the storefront.
 *
 * It finds the fields by their labels and the button by its name, in Czech or in English, so it does not depend on the
 * wording being final. The page the visitor lands on is up to the caller to prove.
 */
export interface PortalCredentials {
  readonly email: string;
  readonly password: string;
}

export interface SignInOptions {
  /** The origin of the storefront (`https://shop.example.test`); omit only when the page is already on it. */
  readonly origin?: string;
  /** The page to return to after signing in, as the storefront's own path. Default: the homepage. */
  readonly returnTo?: string;
}

const EMAIL = /e-?mail/iu;
const PASSWORD = /heslo|password/iu;
const SUBMIT = /^(?:přihlásit|sign in)$/iu;
const SIGN_IN_PATH = '/sign-in';

const originOf = (page: Page, options: SignInOptions): string => {
  if (options.origin !== undefined) {
    return options.origin;
  }
  const here = new URL(page.url(), 'about:blank');
  if (here.protocol !== 'https:' && here.protocol !== 'http:') {
    throw new Error('signInThroughPage needs the origin of the storefront: the page is not on one yet');
  }
  return here.origin;
};

const addressOf = (page: Page, options: SignInOptions): string => {
  const query = new URLSearchParams();
  if (options.returnTo !== undefined) {
    query.set('return', options.returnTo);
  }
  const search = query.size === 0 ? '' : `?${query.toString()}`;
  return `${originOf(page, options)}${SIGN_IN_PATH}${search}`;
};

/** Runs the steps below in a spec: a runtime with no services, the form the repository's Playwright specs run Effects in. */
export const steps = ManagedRuntime.make(Layer.empty);

/**
 * Opens the sign-in page, fills the form with the credentials and submits it. Resolves once the browser has left the
 * sign-in page for the page it was told to return to. A refusal leaves the visitor on the sign-in page, so it fails
 * there with what the page says, instead of timing out silently. An `Effect` over the foreign Playwright API, as the
 * repository's own code is; a plain Playwright spec runs it with `await steps.runPromise(signInThroughPage(page, credentials))`.
 */
export const signInThroughPage = Effect.fn('SignInThroughPage.signIn')(function* signIn(
  page: Page,
  credentials: PortalCredentials,
  options: SignInOptions = {},
) {
  yield* Effect.promise(async () => await page.goto(addressOf(page, options)));
  yield* Effect.promise(async () => await page.getByLabel(EMAIL).fill(credentials.email));
  yield* Effect.promise(async () => await page.getByLabel(PASSWORD).fill(credentials.password));
  yield* Effect.promise(async () => await page.getByRole('button', { name: SUBMIT }).click());
  yield* Effect.promise(async () => await expect(page).not.toHaveURL(new RegExp(`${SIGN_IN_PATH}(?:\\?|$)`, 'u')));
});

/** Presses the sign-out button of the account link of the page the visitor is on. */
export const signOutThroughPage = Effect.fn('SignInThroughPage.signOut')(function* signOut(page: Page) {
  yield* Effect.promise(async () => await page.getByRole('button', { name: /^(?:odhlásit|sign out)$/iu }).click());
});
