/**
 * Promotion's question to TAX about a GROSS basis (PO decision H4, #1957, #894, #1808).
 *
 * Pricing publishes NET only, so a GROSS tax-inclusive amount is a fact only TAX can state. Promotion takes no GROSS amount
 * on Pricing's word: the basis it is handed names the evidence TAX issued for one candidate and holder, and Promotion asks
 * TAX (a declared call, never inside a transaction) whether TAX still stands behind exactly that statement. What comes
 * back is TAX's own answer: its lines are the basis, the request's are only compared with them. An outage of TAX is an
 * outage and never a zero discount.
 */
import { PRICING_PURPOSE_DECISION_CONTEXT_PREFIX } from '@app/pricing-contracts/domain/purchase-purpose-pricing';
import { PricingPromotionGrossSourceBasisSchema } from '@app/pricing-contracts/domain/promotion-application-set';
import type { PricingPromotionSourceBasis } from '@app/pricing-contracts/domain/promotion-application-set';
import { PurchasePurposeGrossBasisVerificationRequestSchema } from '@app/tax-contracts/domain/purchase-purpose-gross-basis-contracts';
import type {
  PurchasePurposeGrossBasisVerificationRequest,
  PurchasePurposeGrossBasisVerificationResponse,
} from '@app/tax-contracts/domain/purchase-purpose-gross-basis-contracts';
import { DateTime, Effect, Match, Option, Schema } from 'effect';

import type { PromotionPurchase } from '../../shared/apis/preview-promotions.ts';

type GrossBasis = typeof PricingPromotionGrossSourceBasisSchema.Type;
export type TaxGrossStated = Extract<PurchasePurposeGrossBasisVerificationResponse, { readonly status: 'CURRENT' }>;

/** What TAX said, as Promotion keeps it apart: only `CURRENT` carries a basis. */
export type TaxGrossAnswer =
  | { readonly kind: 'CURRENT'; readonly stated: TaxGrossStated }
  | { readonly kind: 'NOT_CURRENT' }
  | { readonly kind: 'UNAVAILABLE' };

export const isGrossBasis = Schema.is(PricingPromotionGrossSourceBasisSchema);

/** The candidate digest the purchasing context names, only from the Pricing decision prefix. */
export const candidateDigestOfPurchase = (purchase: PromotionPurchase): string | undefined => {
  const { contextRef } = purchase.purchasingContext;
  return contextRef.startsWith(PRICING_PURPOSE_DECISION_CONTEXT_PREFIX)
    ? contextRef.slice(PRICING_PURPOSE_DECISION_CONTEXT_PREFIX.length)
    : undefined;
};

/** The verified holder the purchasing context names, in the shape TAX states it. */
export const holderOfPurchase = (
  purchase: PromotionPurchase,
): PurchasePurposeGrossBasisVerificationRequest['holder'] | undefined => {
  const { actor, subject } = purchase.purchasingContext;
  if (subject.kind === 'GUEST') {
    return { guestSessionRef: subject.guestSessionRef, kind: 'GUEST' };
  }
  if (actor.kind !== 'PRINCIPAL') {
    return undefined;
  }
  return {
    kind: 'PROFILE',
    principalId: actor.principalId,
    subjectResourceId:
      subject.authorizationSubject.kind === 'RETAIL'
        ? subject.profileRef.resourceId
        : subject.authorizationSubject.counterpartyRef.resourceId,
  };
};

/**
 * The question for exactly this purchase and basis, or none when the purchase cannot name the candidate and holder the
 * evidence must be for: then TAX is never asked and nothing is taken for GROSS.
 */
export const grossVerificationRequestOf = (
  purchase: PromotionPurchase,
  basis: GrossBasis,
): Effect.Effect<Option.Option<PurchasePurposeGrossBasisVerificationRequest>> => {
  const holder = holderOfPurchase(purchase);
  const digest = candidateDigestOfPurchase(purchase);
  if (holder === undefined || digest === undefined || digest !== basis.grossEvidence.candidateDigest) {
    return Effect.succeed(Option.none());
  }
  return Schema.decodeUnknownEffect(PurchasePurposeGrossBasisVerificationRequestSchema)({
    candidateDigest: digest,
    evidenceRef: basis.grossEvidence.evidenceRef,
    holder,
    validUntil: DateTime.formatIso(basis.grossEvidence.validUntil),
  }).pipe(
    Effect.map(Option.some),
    Effect.orElseSucceed(() => Option.none<PurchasePurposeGrossBasisVerificationRequest>()),
  );
};

/** TAX's response as Promotion keeps it: an answer TAX did not give is an outage. */
export const taxGrossAnswerOf = (
  response: Option.Option<PurchasePurposeGrossBasisVerificationResponse>,
): TaxGrossAnswer =>
  Option.match(response, {
    onNone: () => ({ kind: 'UNAVAILABLE' }),
    onSome: (answer) =>
      Match.value(answer).pipe(
        Match.when({ status: 'CURRENT' }, (stated): TaxGrossAnswer => ({ kind: 'CURRENT', stated })),
        Match.when({ status: 'UNAVAILABLE' }, (): TaxGrossAnswer => ({ kind: 'UNAVAILABLE' })),
        Match.orElse((): TaxGrossAnswer => ({ kind: 'NOT_CURRENT' })),
      ),
  });

/**
 * Asks TAX, before any transaction, whether it stands behind the GROSS basis the request carries. Only a GROSS basis is
 * asked about; for any other, TAX is not asked and there is no answer.
 */
export const askTaxGross = Effect.fn('PromotionTaxGrossBasis.ask')(function* ask(
  purchase: PromotionPurchase,
  basis: PricingPromotionSourceBasis | undefined,
  call: (
    request: PurchasePurposeGrossBasisVerificationRequest,
  ) => Effect.Effect<Option.Option<PurchasePurposeGrossBasisVerificationResponse>>,
): Effect.fn.Return<Option.Option<TaxGrossAnswer>> {
  if (basis === undefined || !isGrossBasis(basis)) {
    return Option.none();
  }
  const request = yield* grossVerificationRequestOf(purchase, basis);
  if (Option.isNone(request)) {
    return Option.some<TaxGrossAnswer>({ kind: 'NOT_CURRENT' });
  }
  return Option.some(yield* call(request.value).pipe(Effect.map(taxGrossAnswerOf)));
});
