import {
  CUSTOMER_SESSION_COOKIE,
  sessionOfCookie,
  withCustomerSession,
  withoutCustomerSession,
} from '@app/storefront-foundation/bff';
import { DateTime, Effect, Option, Redacted } from 'effect';
import { expect, it } from 'effect-rstest';

const SESSION = 'commerce-portal.session_token=token-value.signature+part=';

const setCookieOf = (response: Response): string => response.headers.getSetCookie().join('\n');

it.effect(
  'keeps the customer session in a Secure, HttpOnly, host-only, Lax cookie for no longer than the portal says',
  () =>
    Effect.gen(function* kept() {
      const response = yield* withCustomerSession(
        new Response(null),
        Redacted.make(SESSION),
        DateTime.makeUnsafe('2099-01-01T00:00:00.000Z'),
      );
      const written = setCookieOf(response);
      expect(written).toContain(`${CUSTOMER_SESSION_COOKIE}=`);
      expect(written).toContain('HttpOnly');
      expect(written).toContain('Secure');
      expect(written).toContain('SameSite=Lax');
      expect(written).toContain('Path=/');
      expect(written).not.toContain('Domain');
      // At most 30 days, whatever the portal states.
      const maxAge = Number(/Max-Age=(?<seconds>\d+)/u.exec(written)?.groups?.['seconds']);
      expect(maxAge).toBeGreaterThan(0);
      expect(maxAge).toBeLessThanOrEqual(30 * 24 * 60 * 60);
    }),
);

it.effect('keeps a session cookie with no lifetime when the portal states none, and reads back what it wrote', () =>
  Effect.gen(function* roundTrip() {
    const response = yield* withCustomerSession(new Response(null), Redacted.make(SESSION));
    const written = setCookieOf(response);
    expect(written).not.toContain('Max-Age');
    const pair = written.split(';')[0] ?? '';
    const read = sessionOfCookie(pair);
    expect(read.pipe(Option.map((session) => Redacted.value(session)))).toEqual(Option.some(SESSION));
  }),
);

it.effect('writes nothing for a value that is not shaped like a session reference', () =>
  Effect.gen(function* refused() {
    for (const value of ['', 'short', 'with space inside=1234567', 'line\nbreak=1234567', `x=${'a'.repeat(2000)}`]) {
      const response = yield* withCustomerSession(new Response(null), Redacted.make(value));
      expect(response.headers.getSetCookie()).toEqual([]);
    }
  }),
);

it.effect('removes the cookie with the attributes it was set with, and nothing else', () =>
  Effect.gen(function* removed() {
    const response = yield* withoutCustomerSession(new Response(null));
    const [only, ...more] = response.headers.getSetCookie();
    expect(more).toEqual([]);
    expect(only).toContain(`${CUSTOMER_SESSION_COOKIE}=;`);
    expect(only).toContain('Max-Age=0');
    expect(only).toContain('HttpOnly');
    expect(only).toContain('Secure');
  }),
);
