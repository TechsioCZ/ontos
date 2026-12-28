import { matchesGuestCurrentPurchase } from '@app/commerce-order-contracts/prepared-order-pricing-binding';
import { CurrentPricingDecisionRequestSchema } from '@app/pricing-contracts/current-pricing-decision';
import { PricingInstantSchema } from '@app/pricing-contracts/domain/currency-support';
import { PricingAcceptedOrderHandoffWireSchema } from '@app/pricing-contracts/domain/accepted-order-handoff';
import {
  PricingCommercialTotalBreakdownSchema,
  PricingPublishedCommercialLineSchema,
} from '@app/pricing-contracts/domain/commercial-total';
import { PricingQuotationBindingSchema } from '@app/pricing-contracts/domain/quotation';
import { DateTime, Option, Schema } from 'effect';
import { AcceptedCommercialSchema } from './accepted-commercial.ts';
import type { DirectBinding, DirectBundle } from './direct-order.ts';

const ref = Schema.String.check(Schema.isTrimmed(), Schema.isMinLength(1), Schema.isMaxLength(1000));
const hash = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u));
export const PreparedPricingSchema = Schema.Struct({
  cartCandidateHash: hash,
  currentDecision: Schema.optionalKey(CurrentPricingDecisionRequestSchema),
  purchase: PricingQuotationBindingSchema,
  quotationRef: Schema.optionalKey(ref),
  validUntil: PricingInstantSchema,
});

const gateCurrent = Schema.Struct({
  attemptId: ref.pipe(Schema.brand('AttemptId')),
  bundleHash: hash,
  bundleId: ref.pipe(Schema.brand('BundleId')),
  bundleVersion: Schema.Literal('order-acceptance-bundle.v2'),
  confirmationRef: ref,
  continuityId: ref.pipe(Schema.brand('ContinuityId')),
  expiresAt: PricingInstantSchema,
  issuedAt: PricingInstantSchema,
  kind: Schema.Literal('GATE_CURRENT_PRICING_EVIDENCE'),
  legalEntityId: ref.pipe(Schema.brand('LegalEntityId')),
  pricing: AcceptedCommercialSchema.fields.pricing,
  pricingResultId: ref.pipe(Schema.brand('PricingResultId')),
  pricingResultRevision: Schema.Int.check(Schema.isGreaterThan(0)),
  source: Schema.Literal('CURRENT_BACKED'),
  submissionId: ref.pipe(Schema.brand('OrderSubmissionRef')),
  tenantId: ref.pipe(Schema.brand('TenantId')),
  verificationRef: ref,
  verifiedAt: PricingInstantSchema,
});

// Preserve the JSON representation in Order snapshots. The owner codec decodes exact integers to bigint.
const decodeHandoff = Schema.decodeUnknownOption(PricingAcceptedOrderHandoffWireSchema, { onExcessProperty: 'error' });
const wire = Schema.toEncoded(PricingAcceptedOrderHandoffWireSchema).check(
  Schema.makeFilter((value) => Option.isSome(decodeHandoff(value))),
);
export const AcceptedPricingSchema = Schema.Union([gateCurrent, wire]);

const sameDecision = Schema.toEquivalence(CurrentPricingDecisionRequestSchema.fields.decision);
const samePricing = Schema.toEquivalence(gateCurrent.fields.pricing);
const samePurchase = Schema.toEquivalence(PricingQuotationBindingSchema);
const sameBreakdown = Schema.toEquivalence(PricingCommercialTotalBreakdownSchema);
const sameLine = Schema.toEquivalence(PricingPublishedCommercialLineSchema);
const millis = (value: string) =>
  Option.match(DateTime.make(value), { onNone: () => Number.NaN, onSome: DateTime.toEpochMillis });
export const pricingExpiryMs = (pricing: typeof AcceptedPricingSchema.Type) => {
  if (Schema.is(gateCurrent)(pricing)) {
    return millis(pricing.expiresAt);
  }
  return Option.match(decodeHandoff(pricing), {
    onNone: () => Number.NaN,
    onSome: (handoff) => millis(handoff.commitmentVerification.confirmation.expiresAt),
  });
};
const timely = (issued: string, verified: string, expires: string, time: string, now: string) =>
  millis(time) <= millis(issued) &&
  millis(issued) <= millis(verified) &&
  millis(verified) <= millis(now) &&
  millis(now) < millis(expires) &&
  millis(expires) - millis(issued) <= 30_000;

const matchesConfiguration = (
  configuration: (typeof PricingQuotationBindingSchema.Type)['lines'][number]['selection']['configuration'],
  choices: DirectBundle['purchase']['lines'][number]['configuration'],
) => {
  if (configuration === undefined) {
    return choices.length === 0;
  }
  const { definition } = configuration;
  return (
    choices.length > 0 &&
    choices.length === configuration.choices.length &&
    choices.every(
      (choice) =>
        choice.definition.id === definition.resourceRef.resourceId &&
        choice.definition.revision === definition.revision &&
        configuration.choices.some(
          ({ choiceKey, unit, value }) =>
            choiceKey === choice.choiceKey && value === choice.value && unit?.resourceRef.resourceId === choice.unit,
        ),
    )
  );
};

const matchesReviewedDecision = (frozen: typeof PreparedPricingSchema.Type, bundle: DirectBundle) => {
  const { currentDecision, purchase, quotationRef } = frozen;
  return (
    currentDecision === undefined ||
    (quotationRef === undefined &&
      millis(currentDecision.decision.operationTime) <= millis(bundle.orderCommitmentTime) &&
      DateTime.formatIso(bundle.purchase.operationTime) === bundle.orderCommitmentTime &&
      matchesGuestCurrentPurchase(purchase, currentDecision))
  );
};

export const preparedPricingOf = (bundle: DirectBundle): typeof PreparedPricingSchema.Type | undefined => {
  if (bundle.preparedPricing === undefined) {
    return bundle.preparedPricing;
  }
  const {
    preparedPricing: frozen,
    purchase: { buyer, channel, currency, legalEntityId, lines, market, tenantId },
  } = bundle;
  const { purchase } = frozen;
  if (!matchesReviewedDecision(frozen, bundle)) {
    return undefined;
  }
  const { subject } = purchase;
  const subjectMatches =
    buyer.kind === 'GUEST'
      ? subject.kind === 'GUEST' &&
        subject.guestEvidenceRef === buyer.guestEvidenceRef.id &&
        subject.guestSessionRef === buyer.guestId
      : subject.kind === 'AUTHENTICATED' && subject.subjectRef.resourceId === buyer.profileId;
  return frozen.cartCandidateHash === bundle.candidateHash &&
    purchase.candidateRef === bundle.candidateId &&
    subjectMatches &&
    purchase.tenantId === tenantId &&
    purchase.commercialScope.sellingLegalEntityId === legalEntityId &&
    purchase.commercialScope.marketId === market.id &&
    purchase.commercialScope.channelId === channel.id &&
    purchase.currencyCode === currency &&
    currency === 'CZK' &&
    purchase.lines.length === lines.length &&
    lines.every((line) =>
      purchase.lines.some(
        ({ occurrenceId, quantity, selection }) =>
          occurrenceId === line.occurrenceId &&
          selection.productRef.resourceId === line.product.id &&
          selection.variantRef.resourceId === line.variant.id &&
          selection.packageOption?.optionRef.resourceId === line.packageOption?.option.id &&
          selection.packageOption?.contentRevision.revision === line.packageOption?.content.revision &&
          selection.setComposition?.revision === line.set?.composition.revision &&
          selection.setComposition?.resourceRef.resourceId === line.set?.composition.id &&
          matchesConfiguration(selection.configuration, line.configuration) &&
          quantity.amount === line.quantity &&
          quantity.unitRef.resourceId === line.unit,
      ),
    )
    ? frozen
    : undefined;
};

// The controlled Current receipt only attests unadjusted merchandise. Contributions, even
// offsetting ones, require the Pricing owner's complete calculation and allocation evidence.
export const requiresPricingHandoff = ({
  breakdown,
  lines,
  promotionResultRef,
}: (typeof gateCurrent.Type)['pricing']) =>
  promotionResultRef !== undefined ||
  [
    breakdown.promotionAllocationTotal,
    breakdown.pricingOwnedDiscountTotal,
    breakdown.commercialFeeTotal,
    breakdown.zeroFloorAdjustmentTotal,
    breakdown.pricingLineRoundingAdjustmentTotal,
  ].some(({ amount }) => amount !== '0') ||
  lines.some(({ roundingAdjustment }) => roundingAdjustment.amount !== '0');

const matchesGate = (pricing: typeof gateCurrent.Type, bundle: DirectBundle, binding: DirectBinding, now: string) => {
  const { commercial, orderCommitmentTime } = bundle;
  return (
    bundle.preparedPricing === undefined &&
    !requiresPricingHandoff(commercial.pricing) &&
    pricing.attemptId === binding.attemptId &&
    pricing.bundleId === binding.bundleId &&
    pricing.bundleHash === binding.bundleHash &&
    pricing.bundleVersion === bundle.bundleVersion &&
    pricing.submissionId === binding.submissionId &&
    pricing.continuityId === binding.continuityId &&
    pricing.tenantId === binding.tenantId &&
    pricing.legalEntityId === binding.legalEntityId &&
    pricing.pricingResultId === commercial.pricingResultId &&
    pricing.pricingResultRevision === commercial.pricingResultRevision &&
    samePricing(pricing.pricing, commercial.pricing) &&
    timely(pricing.issuedAt, pricing.verifiedAt, pricing.expiresAt, orderCommitmentTime, now)
  );
};
const buyerMatches = (
  purchase: DirectBundle['purchase'],
  terms: (typeof PricingAcceptedOrderHandoffWireSchema.Type)['terms'],
) => {
  const { actor, subject } = terms.decision.purchasingContext;
  const { buyer } = purchase;
  return buyer.kind === 'GUEST'
    ? actor.kind === 'GUEST' &&
        subject.kind === 'GUEST' &&
        actor.guestEvidenceRef === buyer.guestEvidenceRef.id &&
        actor.guestSessionRef === buyer.guestId
    : actor.kind === 'PRINCIPAL' &&
        actor.principalId === buyer.principalId &&
        subject.kind === 'PROFILE' &&
        subject.profileRef.resourceId === buyer.profileId &&
        subject.authorizationSubject.kind === buyer.kind &&
        (subject.authorizationSubject.kind !== 'COUNTERPARTY' ||
          (buyer.kind === 'COUNTERPARTY' &&
            subject.authorizationSubject.counterpartyRef.resourceId === buyer.counterpartyId));
};
const promotionMatches = (
  expected: DirectBundle['commercial'],
  terms: (typeof PricingAcceptedOrderHandoffWireSchema.Type)['terms'],
) => {
  const { promotionComposition } = terms.sourceEvidence.preRound.rawComposition;
  const { promotionResultRef } = expected.pricing;
  if (
    promotionComposition.kind === 'PROMOTION_NOT_SELECTED' ||
    promotionComposition.composition.promotion.outcome !== 'PROMOTION_APPLIED'
  ) {
    return promotionResultRef === undefined || expected.delivery?.origin.kind === 'PROMOTION';
  }
  // The replay proof identifies the applied merchandise result, distinct from an Attempt usage proof.
  return promotionComposition.composition.currentnessEvidence.replay.proofId === promotionResultRef;
};

const lineageMatches = (
  lineage: (typeof PricingAcceptedOrderHandoffWireSchema.Type)['lineage'],
  bundle: DirectBundle,
  binding: DirectBinding,
) => {
  const { commercial, preparedPricing } = bundle;
  return (
    lineage.attemptRef === binding.attemptId &&
    lineage.decisionBundleRef === binding.bundleId &&
    lineage.decisionBundleHash === binding.bundleHash &&
    lineage.decisionBundleVersion === bundle.bundleVersion &&
    (lineage.kind === 'CURRENT_TO_CONFIRMATION'
      ? preparedPricing?.quotationRef === undefined
      : preparedPricing?.quotationRef === lineage.quotationRef &&
        commercial.pricingResultId === lineage.quotationRef &&
        commercial.pricingResultRevision === 1)
  );
};

export const isAcceptedPricingValid = (
  pricing: typeof AcceptedPricingSchema.Type,
  bundle: DirectBundle,
  binding: DirectBinding,
  now: string,
): boolean => {
  const { commercial, orderCommitmentTime, purchase } = bundle;
  if (
    binding.tenantId !== purchase.tenantId ||
    binding.legalEntityId !== purchase.legalEntityId ||
    binding.submissionId !== purchase.submissionId
  ) {
    return false;
  }
  if (Schema.is(gateCurrent)(pricing)) {
    return matchesGate(pricing, bundle, binding, now);
  }
  const frozen = preparedPricingOf(bundle);
  const decoded = decodeHandoff(pricing);
  if (frozen === undefined || Option.isNone(decoded)) {
    return false;
  }
  const {
    acceptedAt,
    commitmentVerification: { confirmation },
    lineage,
    terms,
  } = decoded.value;
  const expected = commercial.pricing;
  return (
    (frozen.currentDecision === undefined ||
      (millis(orderCommitmentTime) <= millis(terms.decision.operationTime) &&
        millis(terms.decision.operationTime) <= millis(confirmation.issuedAt) &&
        sameDecision(
          { ...frozen.currentDecision.decision, operationTime: terms.decision.operationTime },
          terms.decision,
        ))) &&
    buyerMatches(purchase, terms) &&
    promotionMatches(commercial, terms) &&
    lineageMatches(lineage, bundle, binding) &&
    confirmation.issuedAt < frozen.validUntil &&
    samePurchase(confirmation.binding.purchase, frozen.purchase) &&
    timely(confirmation.issuedAt, acceptedAt, confirmation.expiresAt, orderCommitmentTime, now) &&
    terms.pricingNetCommercialTotal.amount === expected.pricingNetCommercialTotal.amount &&
    sameBreakdown(terms.breakdown, expected.breakdown) &&
    terms.publishedLines.length === expected.lines.length &&
    terms.publishedLines.every((line) => expected.lines.some((other) => sameLine(line, other)))
  );
};
