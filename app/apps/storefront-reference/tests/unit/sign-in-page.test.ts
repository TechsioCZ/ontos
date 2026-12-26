// @rstest-environment happy-dom
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'effect-rstest';
import { Atom } from 'effect/reactivity';
import { createElement } from 'react';

import { SignInPage } from '../../src/session/sign-in-page.tsx';
import { sessionAnswer, sessionWorld, TOKEN } from '../support/session-world.ts';

const PASSWORD = 'correct horse battery staple';
const EMAIL = 'jana@example.test';

afterEach(() => {
  cleanup();
});

interface Props {
  readonly language?: string;
  readonly reason?: string | null;
  readonly returnTo?: string | null;
}

/** The page over a scripted backend; `taken` is where it sent the visitor on. */
const show = ({ language = 'en', reason = null, returnTo = null }: Props = {}) => {
  const world = sessionWorld();
  const taken: string[] = [];
  render(
    createElement(SignInPage, {
      language,
      navigate: (path: string) => {
        taken.push(path);
      },
      reason,
      returnTo,
      runtime: Atom.runtime(world.layer),
    }),
  );
  return { taken, world };
};

const fill = (email: string, password: string, submit = 'Sign in') =>
  Effect.promise(async () => {
    const user = userEvent.setup();
    if (email !== '') {
      await user.type(screen.getByLabelText(/Email|E-mail/u), email);
    }
    if (password !== '') {
      await user.type(screen.getByLabelText(/Password|Heslo/u), password);
    }
    await user.click(screen.getByRole('button', { name: submit }));
  });

const alertText = Effect.promise(() => screen.findByRole('alert')).pipe(Effect.map((alert) => alert.textContent ?? ''));

describe('the sign-in page', () => {
  it('has labelled fields, the right autocomplete hints and a submit button, in the language of the page', () => {
    show({ language: 'cs' });
    expect(screen.getByRole('heading', { name: 'Přihlášení' })).toBeTruthy();
    expect(screen.getByLabelText(/E-mail/u).getAttribute('autocomplete')).toBe('username');
    expect(screen.getByLabelText(/Heslo/u).getAttribute('type')).toBe('password');
    expect(screen.getByLabelText(/Heslo/u).getAttribute('autocomplete')).toBe('current-password');
    expect(screen.getByRole('button', { name: 'Přihlásit' })).toBeTruthy();
  });

  it.effect('asks for what is missing on the field itself and sends nothing', () =>
    Effect.gen(function* missing() {
      const { world } = show();
      yield* fill('', '');
      expect(screen.getByText('Enter your email.')).toBeTruthy();
      expect(screen.getByText('Enter your password.')).toBeTruthy();
      expect(screen.getByLabelText(/Email/u).getAttribute('aria-invalid')).toBe('true');
      expect(world.calls()).toEqual([]);
    }),
  );

  it.effect('signs in with the token and one request, and goes on to the page it was asked to return to', () =>
    Effect.gen(function* signedIn() {
      const { taken, world } = show({ returnTo: '/cart?repeat=abc' });
      world.answer(sessionAnswer(200, { outcome: 'SIGNED_IN' }));
      yield* fill(EMAIL, PASSWORD);
      yield* Effect.promise(() => waitFor(() => expect(taken).toEqual(['/cart?repeat=abc'])));
      expect(world.calls()).toEqual(['GET /_bff/token', 'POST /_bff/session']);
      const [, change] = world.seen();
      expect(change?.headers['x-csrf-token']).toBe(TOKEN);
      expect(JSON.parse(change?.body ?? '{}')).toEqual({ email: EMAIL, password: PASSWORD });
      // The page never shows the password in its text, nor a session.
      expect(document.body.textContent).not.toContain(PASSWORD);
    }),
  );

  it.effect('never follows a return address that leaves this storefront', () =>
    Effect.forEach(
      ['https://evil.example.test/', '//evil.example.test', String.raw`/\evil.example.test`, '/sign-in'],
      (hostile) =>
        Effect.gen(function* contained() {
          const { taken, world } = show({ returnTo: hostile });
          world.answer(sessionAnswer(200, { outcome: 'SIGNED_IN' }));
          yield* fill(EMAIL, PASSWORD);
          yield* Effect.promise(() => waitFor(() => expect(taken).toEqual(['/'])));
          cleanup();
        }),
      { discard: true },
    ),
  );

  it.effect('says a refusal in an alert, in its own words, and keeps the visitor on the page', () =>
    Effect.gen(function* refused() {
      const { taken, world } = show();
      world.answer(sessionAnswer(401, { outcome: 'REFUSED', reason: 'AUTHENTICATION_FAILED' }));
      yield* fill(EMAIL, PASSWORD);
      expect(yield* alertText).toContain('The email or the password is not correct.');
      expect(taken).toEqual([]);
    }),
  );

  it.effect('says how long a throttled visitor waits', () =>
    Effect.gen(function* throttled() {
      const { world } = show();
      world.answer(sessionAnswer(429, { outcome: 'REFUSED', reason: 'RATE_LIMITED', retryAfterSeconds: 30 }));
      yield* fill(EMAIL, PASSWORD);
      expect(yield* alertText).toContain('Try again in 30 seconds.');
    }),
  );

  it.effect('says an outage as an outage, and a backend that is not one as an outage, never as a wrong password', () =>
    Effect.forEach(
      [sessionAnswer(503, { outcome: 'UNAVAILABLE' }), new Response('not the backend', { status: 502 })],
      (answer) =>
        Effect.gen(function* down() {
          const { world } = show();
          world.answer(answer);
          yield* fill(EMAIL, PASSWORD);
          expect(yield* alertText).toContain('not available right now');
          cleanup();
        }),
      { discard: true },
    ),
  );

  it('says the session expired when that is why the visitor is here', () => {
    show({ reason: 'expired' });
    expect(document.body.textContent).toContain('Your session has expired.');
  });
});
