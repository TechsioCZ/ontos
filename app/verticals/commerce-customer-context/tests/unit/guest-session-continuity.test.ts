import { Effect, Option } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect, it } from 'effect-rstest';

import { guestSessionRefOf } from '../../shared/domain/guest-session.ts';
import { IssueGuestSessionResultSchema } from '../../shared/actions/issue-guest-session.ts';
import type { GuestSessionRecord } from '../../src/persistence/guest-session-persistence.ts';
import { verifyPresentedGuestSession } from '../../src/services/guest-session.service.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const SESSION_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_ID = '22222222-2222-4222-8222-222222222222';
const STOREFRONT = 'storefront-a';
const OTHER_STOREFRONT = 'storefront-b';
const now = 1_800_000_000_000;
const current: GuestSessionRecord = { expiresAt: now + 60_000, issuedAt: now - 1000, revision: 1, revoked: false };

/** One owner record, readable only by the Storefront that recorded it, as the routine answers. */
const reader =
  (record: GuestSessionRecord, id = SESSION_ID) =>
  (query: { readonly guestSessionId: string; readonly storefrontAppId: string }) =>
    Effect.succeed(
      query.guestSessionId === id && query.storefrontAppId === STOREFRONT ? Option.some(record) : Option.none(),
    );

const verify = (presented?: string, record: GuestSessionRecord = current, storefront = STOREFRONT) =>
  verifyPresentedGuestSession({
    presentedGuestSessionRef: presented,
    read: reader(record),
    storefrontAppId: storefront,
  });

describe('Guest session continuity of the first insert (#1931)', () => {
  it.effect('has nothing to verify without a presented session', () =>
    Effect.gen(function* none() {
      yield* TestClock.setTime(now);
      expect(yield* verify()).toStrictEqual({ outcome: 'NONE_PRESENTED' });
    }),
  );

  it.effect('verifies a Current session of the same Storefront and returns that record', () =>
    Effect.gen(function* currentSession() {
      yield* TestClock.setTime(now);
      expect(yield* verify(guestSessionRefOf(SESSION_ID))).toStrictEqual({
        guestSessionId: SESSION_ID,
        outcome: 'CURRENT',
        record: current,
      });
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('does not accept an expired, revoked, foreign, unknown or malformed reference as continuity', () =>
    Effect.gen(function* notCurrent() {
      yield* TestClock.setTime(now);
      const ref = guestSessionRefOf(SESSION_ID);
      expect(yield* verify(ref, { ...current, expiresAt: now - 1 })).toStrictEqual({ outcome: 'NOT_CURRENT' });
      expect(yield* verify(ref, { ...current, revoked: true })).toStrictEqual({ outcome: 'NOT_CURRENT' });
      // The same reference presented through another Storefront is another visitor's record: nothing is found.
      expect(yield* verify(ref, current, OTHER_STOREFRONT)).toStrictEqual({ outcome: 'NOT_CURRENT' });
      expect(yield* verify(guestSessionRefOf(OTHER_ID))).toStrictEqual({ outcome: 'NOT_CURRENT' });
      expect(yield* verify('not-a-reference')).toStrictEqual({ outcome: 'NOT_CURRENT' });
      expect(yield* verify('ccc:guest-session:../../x')).toStrictEqual({ outcome: 'NOT_CURRENT' });
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('fails when the owner cannot read, so an unavailable owner never counts as a lost session', () =>
    Effect.gen(function* unreadable() {
      const failure = yield* Effect.flip(
        verifyPresentedGuestSession({
          presentedGuestSessionRef: guestSessionRefOf(SESSION_ID),
          read: () => Effect.fail('owner unavailable' as const),
          storefrontAppId: STOREFRONT,
        }),
      );
      expect(failure).toBe('owner unavailable');
    }),
  );

  it('publishes the three continuity outcomes in the Action result', () => {
    for (const continuity of ['ISSUED', 'VERIFIED', 'REPLACED_NOT_CURRENT'] as const) {
      expect(IssueGuestSessionResultSchema.fields.continuity.literals.includes(continuity)).toBe(true);
    }
  });
});
