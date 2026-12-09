import { eq } from 'drizzle-orm';
import { Effect, Layer, Option } from 'effect';

import { CommercePortalAuthAccountCreationUnavailable } from '../../../api/portal-auth/provider/account-creation-unavailable.ts';
import { CommercePortalAuthAccountCreationReconciliationService } from '../../../api/portal-auth/provider/account-creation-reconciliation-service.ts';
import type { CommercePortalAuthAccountCreationReconciliation } from '../../../api/portal-auth/provider/account-creation-reconciliation-service.ts';
import { CommercePortalAuthDatabase } from './portal-auth-database-service.ts';
import type { CommercePortalAuthDatabaseExecutor } from './portal-auth-database-types.ts';
import { user } from './portal-auth-tables.ts';

const reconciliationUnavailable = (reason: string, cause?: unknown): CommercePortalAuthAccountCreationUnavailable => {
  const failure = new CommercePortalAuthAccountCreationUnavailable({ reason });
  return cause === undefined
    ? failure
    : Object.defineProperty(failure, 'cause', { configurable: false, enumerable: false, value: cause });
};

const NOT_VERIFIED_REASON =
  'The Commerce portal account is not verified yet; reconciliation sends nothing and waits for the user to verify';

/**
 * OD-4 (#1616): the enrollment continuation only OBSERVES the account an owner invocation created. It reads `user.id` and
 * `user.emailVerified` by `enrollmentOwnerInvocationId` and never calls the provider: no account is `None`, a verified one is
 * the correlated subject, and an unverified one is unavailable, so the operation stays unresolved. A new link then comes only
 * from the user's own Auth verification request.
 */
const makeCommercePortalAuthAccountCreationReconciliation = (
  database: CommercePortalAuthDatabaseExecutor,
): CommercePortalAuthAccountCreationReconciliation => ({
  settleCreatedAccount: Effect.fn('CommercePortalAuthAccountCreationReconciliation.settleCreatedAccount')(
    function* settleCreatedAccount({ ownerInvocationId }) {
      const [account] = yield* database
        .select({ emailVerified: user.emailVerified, providerSubjectId: user.id })
        .from(user)
        .where(eq(user.enrollmentOwnerInvocationId, ownerInvocationId))
        .limit(1)
        .pipe(
          Effect.mapError((cause) =>
            reconciliationUnavailable(
              'The Commerce portal account creation correlation could not be read for reconciliation',
              cause,
            ),
          ),
        );
      if (account === undefined) {
        return Option.none();
      }
      if (!account.emailVerified) {
        return yield* reconciliationUnavailable(NOT_VERIFIED_REASON);
      }
      return Option.some({ providerSubjectId: account.providerSubjectId });
    },
  ),
});

export const CommercePortalAuthAccountCreationReconciliationLive = Layer.effect(
  CommercePortalAuthAccountCreationReconciliationService,
  Effect.gen(function* makeCommercePortalAuthAccountCreationReconciliationLive() {
    const database = yield* CommercePortalAuthDatabase;
    return makeCommercePortalAuthAccountCreationReconciliation(database.executor);
  }),
);
