import { GUEST_SESSION_COOKIE, REDACTED_HEADER_NAMES, redactHeaders, redactText } from '@app/storefront-foundation/bff';
import { Effect } from 'effect';
import { expect, it } from 'effect-rstest';

const UUID = '0198c000-0000-7000-8000-0000000000c1';
const REFERENCE = `ccc:guest-session:${UUID}`;
const ENCODED = encodeURIComponent(REFERENCE);

it.effect('lists the Guest session header among those no log, trace or error ever shows', () =>
  Effect.sync(() => {
    expect(REDACTED_HEADER_NAMES).toContain('ontos-guest-session');
    expect(REDACTED_HEADER_NAMES).toContain('cookie');
    expect(REDACTED_HEADER_NAMES).toContain('set-cookie');
    const shown = redactHeaders([
      ['ontos-guest-session', REFERENCE],
      ['cookie', `${GUEST_SESSION_COOKIE}=${ENCODED}`],
      ['set-cookie', `${GUEST_SESSION_COOKIE}=${ENCODED}; HttpOnly`],
    ]);
    expect(Object.values(shown).join(' ')).not.toContain(UUID);
  }),
);

it.effect(
  'withholds a Guest reference wherever a message says it, in the form of a header, a cookie or a quoted answer',
  () =>
    Effect.sync(() => {
      const messages = [
        `ontos-guest-session: ${REFERENCE}`,
        `the reference ${REFERENCE} was refused`,
        `${GUEST_SESSION_COOKIE}=${ENCODED}`,
        `Cookie: a=b; ${GUEST_SESSION_COOKIE}=${ENCODED}; c=d`,
        `{"guest":{"guestSessionRef":"${REFERENCE}"}}`,
      ];
      for (const message of messages) {
        expect(redactText(message, []), message).not.toContain(UUID);
      }
    }),
);
