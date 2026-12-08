import { and, eq } from 'drizzle-orm';
import { Effect, Layer, Option, Schema } from 'effect';

import { withSafeCause } from '../../../api/portal-auth/provider/safe-failure.ts';
import { PortalAuthEmailRouteSchema } from '../communications/email-route.ts';
import { VerificationSendStoreUnavailable } from '../communications/verification-send-store-unavailable.ts';
import { CommercePortalAuthVerificationSendStore } from '../communications/verification-send-store.ts';
import type { VerificationSendStoreService } from '../communications/verification-send-store.ts';
import { normalizeCommercePortalAuthEmail } from '../email-normalization.ts';
import { CommercePortalAuthDatabase } from './portal-auth-database.ts';
import type { CommercePortalAuthDatabaseExecutor } from './portal-auth-database-types.ts';
import { user } from './portal-auth-tables.ts';

/** A statement here carries an address, so only the safe kind of a failure is kept. */
const unavailable = (operation: VerificationSendStoreUnavailable['operation']) => (cause: unknown) =>
  withSafeCause(new VerificationSendStoreUnavailable({ operation }), cause);

const claimable = (input: { readonly onlyWhenNothingSubmitted: boolean; readonly providerSubjectId: string }) =>
  and(
    eq(user.id, input.providerSubjectId),
    input.onlyWhenNothingSubmitted ? eq(user.verificationPossibleSubmissions, 0) : undefined,
  );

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
            : Effect.map(
                Option.match(Option.fromNullishOr(account.emailRoute), {
                  onNone: () => Effect.succeedNone,
                  onSome: (stored) =>
                    Schema.decodeUnknownEffect(PortalAuthEmailRouteSchema)(stored).pipe(Effect.map(Option.some)),
                }),
                (pinnedRoute) =>
                  Option.some({
                    emailVerified: account.emailVerified,
                    enrollmentOwnerInvocationId: Option.fromNullishOr(account.enrollmentOwnerInvocationId),
                    pinnedRoute,
                  }),
              ),
        ),
        Effect.mapError(unavailable('read-account')),
      ),
  claim: (input) =>
    database
      .update(user)
      .set({ verificationSendClaimed: true })
      // one statement decides and takes: of two concurrent callers the second finds the row already claimed
      .where(and(claimable(input), eq(user.verificationSendClaimed, false)))
      .returning({ id: user.id })
      .pipe(
        Effect.map((rows) => rows.length > 0),
        Effect.mapError(unavailable('claim')),
      ),
  releaseClaim: (input) =>
    database
      .update(user)
      .set({ verificationSendClaimed: false })
      .where(claimable(input))
      .pipe(Effect.asVoid, Effect.mapError(unavailable('release-claim'))),
});

export const CommercePortalAuthVerificationSendStoreLive = Layer.effect(
  CommercePortalAuthVerificationSendStore,
  Effect.gen(function* makeSendStoreLive() {
    const database = yield* CommercePortalAuthDatabase;
    return makeCommercePortalAuthVerificationSendStore(database.executor);
  }),
);
