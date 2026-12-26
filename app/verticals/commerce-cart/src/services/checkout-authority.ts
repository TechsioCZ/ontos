import { candidateDigestOf } from '@app/commerce-cart-contracts/domain/cart-candidate-verification';
import { CartChangeRejected } from '@app/commerce-cart-contracts/domain/cart-evaluation';
import type { CheckoutPayload } from '@app/commerce-cart-contracts/domain/checkout';
import type { OperationalScope } from '@app/core-runtime';
import { readVerifiedGatewayWorkload } from '@app/core-runtime/auth/system-principal-context-provenance';
import { Effect, Option } from 'effect';
import type { CartCandidateAnswers } from './cart-candidate-receipt.ts';
import { heldReadMaterialOf } from './cart-commitment-evidence-port.ts';
import { openedAnswers } from './cart-receipt-owners.ts';

export const checkoutMaterial = (payload: CheckoutPayload) =>
  heldReadMaterialOf(payload.scope, {
    cartRef: {
      moduleId: 'commerce.cart',
      resourceId: payload.cartId,
      resourceType: 'commerce.cart.cart',
      tenantId: payload.scope.tenantId,
    },
    revision: payload.presentedRevision,
  });

const unavailable = (cause?: unknown) =>
  Object.defineProperty(
    new CartChangeRejected({
      code: 'cart_authority_unavailable',
      reason: 'Checkout authority could not be verified',
      verdicts: [],
    }),
    'cause',
    { value: cause },
  );
const denied = () =>
  new CartChangeRejected({ code: 'cart_authority_denied', reason: 'Checkout is not authorized', verdicts: [] });

export const checkoutAllowed = (intent: CheckoutPayload['intent']['kind'], answers: CartCandidateAnswers) => {
  if (answers.disclosure !== 'CONTENT' || answers.checkoutAuthority === undefined) {
    return false;
  }
  if (intent === 'SUBMIT' || intent === 'RECOVER') {
    return answers.checkoutAuthority === 'SUBMIT';
  }
  return answers.checkoutAuthority === 'PREPARE' || answers.checkoutAuthority === 'SUBMIT';
};

const authorizingReceipt = Effect.fn('Checkout.receipt')(function* receipt(
  payload: CheckoutPayload,
  exactRevision: boolean,
) {
  const material = checkoutMaterial(payload);
  const digest = yield* candidateDigestOf(
    exactRevision ? material : { ...material, base: { kind: 'NO_OPEN_CART' } },
  ).pipe(Effect.mapError(unavailable));
  return yield* openedAnswers({ ...payload, digest, operation: 'READ' });
});

// A fresh scope-only read can recover a stored submission after closure. It can never create one.
export const authorizeCheckout = Effect.fn('Checkout.authorize')(function* authorize(
  payload: CheckoutPayload,
  scope: OperationalScope,
) {
  const { channelId, holder, sellingLegalEntityId, storefrontId, tenantId } = payload.scope;
  const firm = holder.kind === 'PRINCIPAL' && holder.purchasingSubject.kind === 'COUNTERPARTY';
  if (
    tenantId !== scope.tenantId ||
    storefrontId !== scope.trustedStorefrontId ||
    sellingLegalEntityId !== scope.legalEntityId ||
    (channelId === 'B2B') !== firm ||
    (holder.kind === 'PRINCIPAL'
      ? holder.principalId !== scope.principalId
      : readVerifiedGatewayWorkload(scope) !== undefined)
  ) {
    return yield* denied();
  }
  const exact = yield* authorizingReceipt(payload, true);
  const canRecover = payload.intent.kind === 'RECOVER' || payload.intent.kind === 'SUBMIT';
  const proof = Option.isNone(exact) && canRecover ? yield* authorizingReceipt(payload, false) : exact;
  if (Option.isNone(proof)) {
    return yield* unavailable();
  }
  if (!checkoutAllowed(payload.intent.kind, proof.value)) {
    return yield* denied();
  }
  return { answers: proof.value, exactRevision: Option.isSome(exact) };
});

// A Cart preparation and a checkout submission can name the same selections. The use and the
// complete occurrence set both matter, including independent occurrences of the same selection.
export const coversSubmission = (
  answers: CartCandidateAnswers,
  occurrences: readonly { readonly occurrenceId: string }[],
): boolean => {
  const { assortment, availability } = answers;
  if (
    occurrences.length === 0 ||
    assortment?.status !== 'ANSWERED' ||
    availability?.status !== 'ANSWERED' ||
    availability.checkoutSubmission !== true
  ) {
    return false;
  }
  const exact = (answer: typeof assortment, expected: 'ASSORTMENT' | 'AVAILABILITY') => {
    const ids = new Set(occurrences.map(({ occurrenceId }) => occurrenceId));
    return (
      ids.size === occurrences.length &&
      answer.verdicts.length === ids.size &&
      answer.verdicts.every(
        ({ occurrenceId, outcome, owner }) =>
          outcome === 'CURRENT' && owner === expected && occurrenceId !== undefined && ids.delete(occurrenceId),
      )
    );
  };
  return exact(assortment, 'ASSORTMENT') && exact(availability, 'AVAILABILITY');
};
