import { eq } from 'drizzle-orm';
import { Effect, Layer, Option, Schema } from 'effect';

import { withSafeCause } from '../../../api/portal-auth/provider/safe-failure.ts';
import { PortalAuthEmailRouteSchema } from '../communications/email-route.ts';
import { VerificationSendStoreUnavailable } from '../communications/verification-send-store-unavailable.ts';
import { CommercePortalAuthVerificationSendStore } from '../communications/verification-send-store.ts';
import type { VerificationSendStoreService } from '../communications/verification-send-store.ts';
import { normalizeCommercePortalAuthEmail } from '../email-normalization.ts';
import { CommercePortalAuthDatabase } from './portal-auth-database-service.ts';
import type { CommercePortalAuthDatabaseExecutor } from './portal-auth-database-types.ts';
import { user } from './portal-auth-tables.ts';

/** A statement here carries an address, so only the safe kind of a failure is kept. */
const unavailable = (operation: VerificationSendStoreUnavailable['operation']) => (cause: unknown) =>
  withSafeCause(new VerificationSendStoreUnavailable({ operation }), cause);

export const makeCommercePortalAuthVerificationSendStore = (
  database: CommercePortalAuthDatabaseExecutor,
): VerificationSendStoreService => ({
  accountByAddress: ({ email }) =>
    database
      .select({
        emailRoute: user.emailRoute,
        emailVerified: user.emailVerified,
        enrollmentOwnerInvocationId: user.enrollmentOwnerInvocationId,
      })
      .from(user)
      .where(eq(user.email, normalizeCommercePortalAuthEmail(email)))
      .limit(1)
      .pipe(
        Effect.flatMap(([account]) =>
          account === undefined
            ? Effect.succeedNone
            : Option.fromNullishOr(account.emailRoute).pipe(
                Option.match({
                  onNone: (): Effect.Effect<Option.Option<typeof PortalAuthEmailRouteSchema.Type>> =>
                    Effect.succeedNone,
                  onSome: (stored) =>
                    Schema.decodeUnknownEffect(PortalAuthEmailRouteSchema)(stored).pipe(Effect.map(Option.some)),
                }),
                Effect.map((pinnedRoute) =>
                  Option.some({
                    emailVerified: account.emailVerified,
                    enrollmentOwnerInvocationId: Option.fromNullishOr(account.enrollmentOwnerInvocationId),
                    pinnedRoute,
                  }),
                ),
              ),
        ),
        Effect.mapError(unavailable('read-account')),
      ),
});

export const CommercePortalAuthVerificationSendStoreLive = Layer.effect(
  CommercePortalAuthVerificationSendStore,
  Effect.gen(function* makeSendStoreLive() {
    const database = yield* CommercePortalAuthDatabase;
    return makeCommercePortalAuthVerificationSendStore(database.executor);
  }),
);
