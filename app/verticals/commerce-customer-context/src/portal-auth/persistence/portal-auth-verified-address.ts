import { and, eq, gt } from 'drizzle-orm';
import { Context, DateTime, Effect, Layer, Option, Redacted } from 'effect';

import { parseCommerceSessionReference } from '../../../api/portal-auth/provider/session-reference.ts';
import { CounterpartyAccessUnavailable } from '../../../shared/domain/counterparty-access-unavailable.ts';
import { CommercePortalAuthDatabase } from './portal-auth-database-service.ts';
import { session, user } from './portal-auth-tables.ts';

/**
 * The address a signed-in customer verified, read by the session their assertion was issued for (product owner,
 * 8 December 2026: an invitation is accepted only by the person it was sent to). Only the provider's own session row
 * names the account, so the customer cannot point it at any other one. An address the provider does not hold as
 * verified, a session that ended, or a reference of another namespace is no address at all.
 */
export interface CommercePortalAuthVerifiedAddress {
  readonly ofSession: (
    authContextRef: string | undefined,
  ) => Effect.Effect<Option.Option<Redacted.Redacted>, CounterpartyAccessUnavailable>;
}

export class CommercePortalAuthVerifiedAddressService extends Context.Service<
  CommercePortalAuthVerifiedAddressService,
  CommercePortalAuthVerifiedAddress
>()(
  '@app/commerce-customer-context/portal-auth/persistence/portal-auth-verified-address/CommercePortalAuthVerifiedAddressService',
) {}

const addressUnavailable = (cause?: unknown) =>
  Object.defineProperty(
    new CounterpartyAccessUnavailable({
      code: 'counterparty_access_unavailable',
      reason: 'The signed-in customer address cannot be read',
    }),
    'cause',
    { enumerable: false, value: cause },
  );

export const CommercePortalAuthVerifiedAddressLive = Layer.effect(
  CommercePortalAuthVerifiedAddressService,
  Effect.gen(function* makeVerifiedAddress() {
    const { executor } = yield* CommercePortalAuthDatabase;
    return {
      ofSession: Effect.fn('CommercePortalAuthVerifiedAddress.ofSession')(function* ofSession(
        authContextRef: string | undefined,
      ) {
        if (authContextRef === undefined) {
          return Option.none();
        }
        const sessionId = yield* parseCommerceSessionReference(authContextRef).pipe(Effect.option);
        if (Option.isNone(sessionId)) {
          return Option.none();
        }
        const now = DateTime.toDateUtc(yield* DateTime.now);
        const [row] = yield* executor
          .select({ email: user.email, emailVerified: user.emailVerified })
          .from(session)
          .innerJoin(user, eq(session.userId, user.id))
          .where(and(eq(session.id, sessionId.value), gt(session.expiresAt, now)))
          .limit(1)
          .pipe(Effect.mapError(addressUnavailable));
        return row?.emailVerified === true ? Option.some(Redacted.make(row.email)) : Option.none();
      }),
    };
  }),
);

/** A host without the Commerce portal realm has no customer address to compare, so nothing is accepted there. */
export const CommercePortalAuthVerifiedAddressUnavailableLive = Layer.succeed(
  CommercePortalAuthVerifiedAddressService,
  {
    ofSession: () => Effect.fail(addressUnavailable()),
  },
);
