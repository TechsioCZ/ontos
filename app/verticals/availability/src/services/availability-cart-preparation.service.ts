import { asksAboutPurchaseCandidate } from '@app/availability-contracts/current-availability-values';
import type {
  AvailabilityConsumerRequest,
  AvailabilityConsumerResponse,
} from '@app/availability-contracts/current-availability-values';
import type { PurchasePurposeContextEvidence } from '@app/commerce-customer-context-contracts/domain/purchase-purpose-context';
import { ReadPermissionDenied } from '@app/core-runtime';
import type { OperationalScope, ReadHandlerUnavailable } from '@app/core-runtime';
import { Effect, Option, Result } from 'effect';

import type { AvailabilityPurchasingContextSchema } from '../../shared/domain/availability-subject.ts';
import { issueCartEvidence } from './availability-cart-evidence.service.ts';
import type { CartEvidenceTransactions } from './availability-cart-evidence.service.ts';
import { claimMatchesOperation } from './availability-cart-verifier.ts';
import { isPurchaseAdmitted } from './availability-purchase-admission.service.ts';
import { verifyPurchaseContext } from './availability-purchase-context.service.ts';
import type { PurchaseContextVerifyCall } from './availability-purchase-context.service.ts';

/** What one decision of a Cart preparation used: the answer, and the display context it was decided in. */
export interface DecidedCartPreparation {
  readonly result: AvailabilityConsumerResponse;
  readonly snapshot: Option.Option<typeof AvailabilityPurchasingContextSchema.Type>;
}

/**
 * What a Cart preparation of one execution has: its transactions (which never overlap a call to another owner), Customer
 * Context's verification of the purchase-purpose context and the decision itself over the owners it rests on. The holder
 * of the verified context, when there is one, is the purchasing subject of that decision.
 */
export interface CartPreparationPorts {
  readonly decide: (
    input: AvailabilityConsumerRequest,
    verified: Option.Option<PurchasePurposeContextEvidence>,
  ) => Effect.Effect<DecidedCartPreparation, ReadHandlerUnavailable>;
  readonly inTransaction: CartEvidenceTransactions;
  readonly scope: OperationalScope;
  readonly verifyContext: PurchaseContextVerifyCall;
}

/**
 * The answer of one Cart preparation, or of one checkout submission that names its candidate (#2148), with the evidence
 * bound to its candidate when a known outcome stands on exact current authority of that use. A purchase-purpose context
 * nobody could verify leaves the decision undecided, never AVAILABLE, and binds nothing. Other uses are decided as
 * before, without evidence.
 */
const refusal = (reason: string) => new ReadPermissionDenied({ code: 'read_permission_denied', reason });

export const prepareCartAvailability = Effect.fn('AvailabilityCartPreparation.prepare')(function* prepare(
  input: AvailabilityConsumerRequest,
  ports: CartPreparationPorts,
) {
  const candidate = asksAboutPurchaseCandidate(input);
  if (candidate && ports.scope.authMethod === 'session') {
    // The decision is the storefront workload's; a signed-in customer's own session only admits the candidate (Q2).
    return yield* refusal('A purchase candidate is decided for the storefront workload, never on a customer session');
  }
  let verified = Option.none<PurchasePurposeContextEvidence>();
  if (candidate && input.purchaseContext !== undefined) {
    // A claim of another Tenant, company or Storefront than the operation's own is refused before any owner is asked.
    if (!claimMatchesOperation(input.purchaseContext.claim.scope, ports.scope)) {
      return yield* refusal('The purchase-purpose claim is not the trusted Tenant, company and Storefront');
    }
    const checked = yield* verifyPurchaseContext(ports.verifyContext, input.purchaseContext);
    // An owner that refused the context is a refusal; one that could not answer leaves the preparation undecided.
    if (Result.isFailure(checked) && checked.failure !== 'UNAVAILABLE') {
      return yield* refusal(`The purchase-purpose context is refused (${checked.failure})`);
    }
    verified = Option.getSuccess(checked);
    // A signed-in customer's candidate is decided only after that customer's own fresh session admitted it here (Q2).
    if (Option.isSome(verified) && verified.value.scope.holder.kind === 'PRINCIPAL') {
      const { candidateDigest } = verified.value;
      const { principalId } = verified.value.scope.holder;
      const { contextRef } = input.purchaseContext;
      const admitted = yield* ports
        .inTransaction((services) =>
          isPurchaseAdmitted(services.transaction, ports.scope, { candidateDigest, contextRef, principalId }),
        )
        .pipe(Effect.option);
      if (Option.isNone(admitted) || !admitted.value) {
        return yield* refusal('The signed-in customer did not admit this candidate and context');
      }
    }
  }
  const decided = yield* ports.decide(input, verified);
  if (Option.isNone(verified) || Option.isNone(decided.snapshot)) {
    return decided.result;
  }
  const cartEvidence = yield* issueCartEvidence({
    context: decided.snapshot.value,
    inTransaction: ports.inTransaction,
    request: input,
    result: decided.result,
    verified: verified.value,
  });
  return Option.isSome(cartEvidence) ? { ...decided.result, cartEvidence: cartEvidence.value } : decided.result;
});
