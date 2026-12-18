import { clearCookie, MARKET_SELECTION_COOKIE } from '@app/storefront-foundation/bff';
import { Effect, Result } from 'effect';
import { expect, it } from 'effect-rstest';

import { clearingStaleSelection } from '../../src/bff/stale-market-selection.ts';

const choice = () => new Response('Market selection required', { headers: { 'x-robots-tag': 'noindex' }, status: 409 });

it.effect('clears the cookie of a choice the owner did not accept when the visitor is asked to choose again', () =>
  Effect.gen(function* stale() {
    const answered = yield* clearingStaleSelection('ontos-market=stale:gone', choice());
    expect(answered.status).toBe(409);
    expect(answered.headers.get('x-robots-tag')).toBe('noindex');
    const cookie = answered.headers.get('set-cookie') ?? '';
    expect(cookie).toContain('ontos-market=');
    expect(cookie).toContain('Max-Age=0');
    expect(cookie).toContain('Secure');
    expect(cookie).toContain('HttpOnly');
  }),
);

// A removal is by name, host and path: the attributes that decide a match are the ones the backend wrote the cookie with.
const matching = (setCookie: string): readonly string[] =>
  setCookie
    .split(';')
    .slice(1)
    .map((attribute) => attribute.trim().toLowerCase())
    .filter((attribute) => !attribute.startsWith('expires='))
    .toSorted();

it.effect('removes the cookie with the attributes the backend’s own cookie definition writes', () =>
  Effect.gen(function* sameDefinition() {
    const answered = yield* clearingStaleSelection('ontos-market=stale:gone', choice());
    // review m2: one definition of the attributes, the foundation's: a browser removes a cookie only when they match
    const written = Result.getOrThrow(clearCookie(MARKET_SELECTION_COOKIE));
    expect(answered.headers.getSetCookie()).toHaveLength(1);
    expect(matching(answered.headers.getSetCookie()[0] ?? '')).toEqual(matching(written));
  }),
);

it.effect('leaves a request with no such cookie, and every other answer, as they are', () =>
  Effect.gen(function* untouched() {
    expect((yield* clearingStaleSelection(null, choice())).headers.get('set-cookie')).toBeNull();
    expect((yield* clearingStaleSelection('other=1', choice())).headers.get('set-cookie')).toBeNull();
    const refused = new Response('Not found', { status: 404 });
    expect(yield* clearingStaleSelection('ontos-market=a:b', refused)).toBe(refused);
  }),
);
