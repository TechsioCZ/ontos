import type { ScopedTransactionExecutor } from '@app/core-runtime';
import { Effect } from 'effect';

import {
  RegistrationChangeRefused,
  RegistrationInvalid,
  RegistrationScopeClaimed,
} from '../../shared/operator-errors.ts';
import { recipientRegistrationClaims } from '../database/schema.ts';
import { validateRegistration } from '../domain/registration.ts';
import type { RecipientRegistration } from '../domain/registration.ts';
import type { PublicationOutput } from '../domain/outputs.ts';
import { requireRepresentableRegistration } from '../feeds/configuration.ts';
import { withLifecyclePersistenceFailure } from '../lifecycle/persistence-failure.ts';
import { claimsOfTarget } from './target-store.ts';

/*
 * The exclusive claim of a recipient registration (#1720, #1732). A target keeps one recipient for its whole life: it
 * may take the same registration again after an attested release, and never another one.
 */

const sameRegistration = (
  claim: Effect.Success<ReturnType<typeof claimsOfTarget>>[number],
  registration: RecipientRegistration,
): boolean =>
  claim.accountKey === registration.accountKey &&
  claim.sourceKey === registration.sourceKey &&
  claim.targetCountry === registration.targetCountry &&
  claim.feedLabel === (registration.feedLabel ?? null);

/** Takes the claim unless the target already holds exactly it; `true` when a claim was written. */
export const claimForTarget = Effect.fn('RegistrationClaim.claim')(function* claimForTarget(
  transaction: ScopedTransactionExecutor,
  target: { readonly id: string; readonly output: PublicationOutput },
  registration: RecipientRegistration,
) {
  yield* validateRegistration(target.output, registration).pipe(
    Effect.andThen(requireRepresentableRegistration(registration)),
    Effect.catchTag('RecipientRegistrationInvalid', () =>
      Effect.fail(new RegistrationInvalid({ code: 'recipient_registration_invalid' })),
    ),
  );
  const claims = yield* claimsOfTarget(transaction, target.id);
  if (claims.some((claim) => !sameRegistration(claim, registration))) {
    return yield* new RegistrationChangeRefused({ code: 'registration_change_conflict' });
  }
  if (claims.some((claim) => claim.state === 'HELD')) {
    return false;
  }
  const [written] = yield* transaction
    .insert(recipientRegistrationClaims)
    .values({
      accountKey: registration.accountKey,
      feedLabel: registration.feedLabel ?? null,
      output: target.output,
      sourceKey: registration.sourceKey,
      targetCountry: registration.targetCountry,
      targetId: target.id,
      tenantId: transaction.scope.tenantId,
    })
    .onConflictDoNothing()
    .returning({ id: recipientRegistrationClaims.id })
    .pipe(withLifecyclePersistenceFailure);
  if (written === undefined) {
    return yield* new RegistrationScopeClaimed({ code: 'registration_scope_claimed' });
  }
  return true;
});
