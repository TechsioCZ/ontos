// @rstest-environment happy-dom
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'effect-rstest';
import { createElement } from 'react';

import { failureOfProblem } from '../../src/cart/cart-bff-port.ts';
import { CartAccessDenied } from '../../src/cart/cart-access-denied-error.ts';
import { screenOfFailure } from '../../src/cart/cart-model.ts';
import { SessionBar } from '../../src/session/session-bar.tsx';
import { SignInPrompt } from '../../src/session/sign-in-prompt.tsx';
import { sessionAnswer, sessionWorld, TOKEN } from '../support/session-world.ts';

afterEach(() => {
  cleanup();
  globalThis.history.replaceState(null, '', '/');
  globalThis.sessionStorage.clear();
});

const show = (language: string, onSignedOut?: () => void) => {
  const world = sessionWorld();
  const props = onSignedOut === undefined ? { language } : { language, onSignedOut };
  return { render: () => render(world.inside(createElement(SessionBar, props))), world };
};

const find = <T>(look: () => Promise<T>) => Effect.promise(look);
const press = (name: string) =>
  Effect.promise(async () => {
    await userEvent.setup().click(await screen.findByRole('button', { name }));
  });

describe('the account link of a page', () => {
  it.effect('offers the sign-in page that returns here when the browser holds no session', () =>
    Effect.gen(function* signedOut() {
      globalThis.history.replaceState(null, '', '/cs/cs-p/kladivo?variant=v1');
      const { render: mount, world } = show('cs');
      world.answer(sessionAnswer(200, { signedIn: false }));
      mount();
      const link = yield* find(() => screen.findByRole('link', { name: 'Přihlásit' }));
      yield* find(() =>
        waitFor(() => expect(link.getAttribute('href')).toBe('/sign-in?return=%2Fcs%2Fcs-p%2Fkladivo%3Fvariant%3Dv1')),
      );
      expect(screen.queryByRole('button', { name: 'Odhlásit' })).toBeNull();
    }),
  );

  it.effect('offers to sign out once it knows a session is held, and signs out with the token and one request', () =>
    Effect.gen(function* signingOut() {
      const taken: string[] = [];
      const { render: mount, world } = show('en', () => {
        taken.push('signed-out');
      });
      world.answer(
        sessionAnswer(200, { signedIn: true }),
        sessionAnswer(200, { outcome: 'SIGNED_OUT', revoked: true }),
      );
      mount();
      yield* press('Sign out');
      yield* find(() => waitFor(() => expect(taken).toEqual(['signed-out'])));
      expect(world.calls()).toEqual(['GET /_bff/session', 'GET /_bff/token', 'DELETE /_bff/session']);
      const change = world.seen().at(2);
      expect(change?.headers['x-csrf-token']).toBe(TOKEN);
      expect(yield* find(() => screen.findByText('You have been signed out.'))).toBeTruthy();
      expect(screen.getByRole('link', { name: 'Sign in' })).toBeTruthy();
    }),
  );

  it.effect('says when the account service did not confirm the sign-out', () =>
    Effect.gen(function* unconfirmed() {
      const { render: mount, world } = show('en', () => {});
      world.answer(
        sessionAnswer(200, { signedIn: true }),
        sessionAnswer(200, { outcome: 'SIGNED_OUT', revoked: false }),
      );
      mount();
      yield* press('Sign out');
      const status = yield* find(() => screen.findByRole('status'));
      expect(status.textContent).toContain('did not confirm');
    }),
  );

  it.effect('says when signing out failed altogether, and keeps the button', () =>
    Effect.gen(function* failed() {
      const { render: mount, world } = show('en', () => {});
      world.answer(sessionAnswer(200, { signedIn: true }), new Response('x', { status: 502 }));
      mount();
      yield* press('Sign out');
      const status = yield* find(() => screen.findByRole('status'));
      expect(status.textContent).toContain('Signing out failed');
      expect(screen.getByRole('button', { name: 'Sign out' })).toBeTruthy();
    }),
  );

  it.effect('shows a link when the read of the session fails: a failed read is no session', () =>
    Effect.gen(function* unread() {
      const { render: mount, world } = show('en');
      world.answer(new Response('x', { status: 502 }));
      mount();
      expect(yield* find(() => screen.findByRole('link', { name: 'Sign in' }))).toBeTruthy();
    }),
  );
});

describe('the sign-in prompt of a refused request', () => {
  it.effect('asks for a sign-in that returns to this page and keeps the intent of the visitor', () =>
    Effect.gen(function* prompted() {
      globalThis.history.replaceState(null, '', '/cart?repeat=abc');
      render(createElement(SignInPrompt, { expired: false, language: 'en' }));
      const link = yield* find(() => screen.findByRole('link', { name: 'Sign in' }));
      yield* find(() =>
        waitFor(() => expect(link.getAttribute('href')).toBe('/sign-in?return=%2Fcart%3Frepeat%3Dabc')),
      );
      expect(screen.getByText(/Sign in to continue/u)).toBeTruthy();
    }),
  );

  it.effect('says the session expired, and the sign-in page is told so', () =>
    Effect.gen(function* expired() {
      globalThis.history.replaceState(null, '', '/cart');
      render(createElement(SignInPrompt, { expired: true, language: 'en' }));
      const link = yield* find(() => screen.findByRole('link', { name: 'Sign in' }));
      yield* find(() =>
        waitFor(() => expect(link.getAttribute('href')).toBe('/sign-in?return=%2Fcart&reason=expired')),
      );
      expect(screen.getByText(/session has expired/u)).toBeTruthy();
    }),
  );

  it('is what the Cart reads from the owner: an ended session is expired, no session at all is a first sign-in', () => {
    expect(failureOfProblem(401, 'CUSTOMER_SESSION_EXPIRED', false)).toEqual(new CartAccessDenied({ expired: true }));
    expect(failureOfProblem(401, 'CUSTOMER_SESSION_INVALID', false)).toEqual(new CartAccessDenied({ expired: true }));
    expect(failureOfProblem(401, 'CUSTOMER_SESSION_REQUIRED', false)).toEqual(new CartAccessDenied());
    expect(screenOfFailure(new CartAccessDenied({ expired: true }))).toEqual({ expired: true, kind: 'FORBIDDEN' });
    expect(screenOfFailure(new CartAccessDenied())).toEqual({ kind: 'FORBIDDEN' });
  });
});
