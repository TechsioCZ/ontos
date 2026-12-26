/**
 * The storefront workload's confirmation of one signed-in customer's Voucher choices (E29, #1957, ADR-0041).
 *
 * Promotion cannot ask Customer Context who holds a context on the customer's own credential, so the customer's first
 * hop (`admit-purchase-candidate`) only records who asked. This confirmation joins the two: Customer Context verifies the
 * purchase-purpose context, the holder it names must be exactly the Principal that was admitted for this candidate and
 * context, and only then are exactly these choices recorded for the holder. No Voucher is judged here and no reference or
 * key leaves the owner.
 */
import type { OperationalScope } from '@app/core-runtime';
import type {
  PurchasePurposeContextOutcome,
  PurchasePurposeContextRequest,
} from '@app/commerce-customer-context-contracts/domain/purchase-purpose-context';
import type {
  ConfirmVoucherChoicesRequest,
  ConfirmVoucherChoicesResponse,
} from '@app/promotion-contracts/confirm-voucher-choices';
import { DateTime, Effect, Match, Option, Result } from 'effect';

import { currentEvidence, inTrustedScope, isStorefrontWorkloadFirstHop } from './voucher-code-resolution.service.ts';
import type { VoucherContextVerifierUnavailable } from './voucher-code-resolution.service.ts';
import { voucherChoicesHash } from './voucher-choice-admission.service.ts';
import type { VoucherChoiceRecordUnavailable } from './voucher-choice-admission.service.ts';

export interface VoucherChoiceConfirmationPorts {
  readonly isAdmitted: (key: {
    readonly candidateDigest: string;
    readonly contextRef: string;
    readonly principalId: string;
  }) => Effect.Effect<boolean, VoucherChoiceRecordUnavailable>;
  /** The owner's operation time. */
  readonly now: Effect.Effect<DateTime.Utc, VoucherChoiceRecordUnavailable>;
  readonly scope: OperationalScope;
  /** Stores the confirmation and answers when it expires. */
  readonly store: (
    key: { readonly candidateDigest: string; readonly choicesHash: string; readonly holderPrincipalId: string },
    contextValidTo: DateTime.Utc,
  ) => Effect.Effect<DateTime.Utc, VoucherChoiceRecordUnavailable>;
  readonly verifyContext: (
    claim: PurchasePurposeContextRequest,
    contextRef: string,
  ) => Effect.Effect<PurchasePurposeContextOutcome, VoucherContextVerifierUnavailable>;
}

export const confirmVoucherChoices = Effect.fn('PromotionVoucherChoices.confirm')(function* confirm(
  input: ConfirmVoucherChoicesRequest,
  ports: VoucherChoiceConfirmationPorts,
): Effect.fn.Return<ConfirmVoucherChoicesResponse> {
  const { claim, contextRef, voucherChoices } = input;
  const { candidateDigest } = claim;
  const rejected = (reason: 'ACTOR_MISMATCH' | 'CONTEXT_MISMATCH' | 'CONTEXT_NOT_AUTHORIZED') =>
    ({ candidateDigest, reason, status: 'REJECTED' }) as const;
  const unavailable = {
    candidateDigest,
    reason: 'CONTEXT_OWNER_UNAVAILABLE',
    retryable: true,
    status: 'UNAVAILABLE',
  } as const;
  if (!isStorefrontWorkloadFirstHop(claim, ports.scope)) {
    return rejected('ACTOR_MISMATCH');
  }
  if (!inTrustedScope(claim, ports.scope)) {
    return rejected('CONTEXT_MISMATCH');
  }
  const at = yield* ports.now.pipe(Effect.option);
  if (Option.isNone(at)) {
    return unavailable;
  }
  const outcome = yield* ports.verifyContext(claim, contextRef).pipe(Effect.option);
  if (Option.isNone(outcome)) {
    return unavailable;
  }
  const evidence = currentEvidence(outcome.value, claim, at.value);
  if (Result.isFailure(evidence)) {
    return Match.value(evidence.failure).pipe(
      Match.when('UNAVAILABLE', () => unavailable),
      Match.when('NOT_AUTHORIZED', () => rejected('CONTEXT_NOT_AUTHORIZED')),
      Match.when('MISMATCH', () => rejected('CONTEXT_MISMATCH')),
      Match.exhaustive,
    );
  }
  const { currentness, subjectAuthority } = evidence.success;
  // A Guest has no session of its own to admit: the edge never confirms for a Guest.
  if (subjectAuthority.kind !== 'PROFILE') {
    return rejected('ACTOR_MISMATCH');
  }
  const admitted = yield* ports
    .isAdmitted({ candidateDigest, contextRef, principalId: subjectAuthority.principalId })
    .pipe(Effect.option);
  if (Option.isNone(admitted)) {
    return unavailable;
  }
  if (!admitted.value) {
    return rejected('ACTOR_MISMATCH');
  }
  const validUntil = yield* ports
    .store(
      {
        candidateDigest,
        choicesHash: voucherChoicesHash(voucherChoices),
        holderPrincipalId: subjectAuthority.principalId,
      },
      DateTime.makeUnsafe(currentness.validTo),
    )
    .pipe(Effect.option);
  return Option.isNone(validUntil)
    ? unavailable
    : { candidateDigest, status: 'CONFIRMED', validUntil: validUntil.value };
});
