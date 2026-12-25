import { PricingAcceptedOrderHandoffWireSchema } from '@app/pricing-contracts/domain/accepted-order-handoff';
import { DateTime, Schema } from 'effect';
import { AcceptedPricingSchema } from '../../shared/domain/accepted-pricing.ts';
import type { DirectBinding, DirectBundle } from '../../shared/domain/direct-order.ts';
import { orderCandidateQuotation } from './pricing-candidate-evidence.ts';

export const acceptedPricing = (bundle: DirectBundle, binding: DirectBinding): typeof AcceptedPricingSchema.Type => {
  const verifiedAt = DateTime.makeUnsafe(bundle.orderCommitmentTime);
  return Schema.decodeUnknownSync(AcceptedPricingSchema)({
    kind: 'GATE_CURRENT_PRICING_EVIDENCE',
    source: 'CURRENT_BACKED',
    ...binding,
    bundleVersion: bundle.bundleVersion,
    confirmationRef: 'pricing-confirmation-1',
    expiresAt: DateTime.formatIso(DateTime.add(verifiedAt, { seconds: 30 })),
    issuedAt: bundle.orderCommitmentTime,
    pricing: bundle.commercial.pricing,
    pricingResultId: bundle.commercial.pricingResultId,
    pricingResultRevision: bundle.commercial.pricingResultRevision,
    verificationRef: 'pricing-verification-1',
    verifiedAt: DateTime.formatIso(DateTime.add(verifiedAt, { seconds: 4 })),
  });
};

// Controlled issuer variant of the archived candidate. Keep the three Pricing discounts,
// then allocate one automatic cart benefit to its single merchandise occurrence.
export const promotionQuotation = () => {
  const quotation = structuredClone(orderCandidateQuotation);
  const { quotedResult: terms } = quotation;
  const { preRound } = terms.sourceEvidence;
  const { composition } = preRound.rawComposition.promotionComposition;
  const { promotion } = composition;
  const { applicationSet } = promotion;
  const [line] = preRound.lines;
  const [published] = terms.publishedLines;
  const [recipient] = composition.lines;
  if (!line || !published || !recipient) {
    throw new Error('Missing archived occurrence');
  }
  const { catalogSelection, occurrenceId, recipientKind } = recipient;
  const contribution = { amount: '-10', currencyCode: 'CZK' };
  const allocation = { amount: contribution, catalogSelection, occurrenceId, recipientKind };
  const resourceId = '77777777-7777-4777-8777-777777777779';
  const application = {
    activation: 'AUTOMATIC',
    allocations: [{ amount: '10', eligibleBasis: '70', occurrenceId }],
    applicationId: '66666666-6666-4666-8666-666666666669',
    appliedBenefit: '10',
    configuredBenefit: { amount: '10', currencyCode: 'CZK', kind: 'FIXED_MONETARY_AMOUNT' },
    currencyCode: 'CZK',
    eligibleBasis: '70',
    layer: 'CART',
    promotionRef: {
      moduleId: 'commerce.promotion',
      resourceId,
      resourceType: 'commerce.promotion.promotion',
      tenantId: applicationSet.tenantId,
    },
  };
  Object.assign(applicationSet, {
    applications: [application],
    cartRanking: { orderedPromotionIds: [resourceId], policyRevision: 7 },
    lines: [{ exactRemainingAmount: '60', inputAmount: '70', occurrenceId }],
    outcome: 'APPLIED',
  });
  Object.assign(promotion, { allocations: [allocation], contribution, outcome: 'PROMOTION_APPLIED' });
  const result = { amount: '60', currencyCode: 'CZK' };
  Object.assign(recipient, { promotionAllocation: allocation, rawPreTaxValue: result });
  Object.assign(line.composition, {
    promotionAllocation: allocation,
    promotionOwnerDecisionRevision: promotion.ownerDecisionRevision,
    rawPostCompositionValue: result,
  });
  line.nonNegativePreRoundValue = result;
  line.floorEvaluation.nonNegativePreRoundValue = result;
  line.floorEvaluation.rawPostCompositionValue = result;
  published.publishedLineValue = result;
  terms.pricingNetCommercialTotal = result;
  terms.breakdown.promotionAllocationTotal = contribution;
  return quotation;
};

// Order's archived candidate includes a retail profile, exact promotion absence and a real Quotation.
// Only the test issuer supplies the Attempt-bound verification envelope.
export const quotationHandoff = (quotation = orderCandidateQuotation, binding?: DirectBinding) => {
  const { materialEvidence, quotationRef, quotedResult: terms } = quotation;
  const verifiedAt = '2026-09-28T12:00:01.000Z';
  const proof = {
    issuerRef: 'pricing',
    keyRef: 'key',
    keyVersion: '1',
    lineageRef: 'lineage',
    payloadDigest: 'digest',
    proofVersion: '1',
  };
  const verification = { ...proof, keyStatus: 'ACTIVE', verifiedAt };
  const confirmationRef = 'confirmation-789';
  const bound = {
    attemptRef: binding?.attemptId ?? 'attempt-789',
    decisionBundleHash: binding?.bundleHash ?? 'a'.repeat(64),
    decisionBundleRef: binding?.bundleId ?? 'bundle-789',
    decisionBundleVersion: 'order-acceptance-bundle.v2',
  };
  const confirmation = {
    authenticity: { ...proof, authority: 'EVIDENCE_ONLY', proofRef: 'proof' },
    binding: { ...bound, purchase: quotation.binding },
    confirmationRef,
    expiresAt: '2026-09-28T12:00:25.000Z',
    issuedAt: verifiedAt,
    kind: 'PRICING_COMMITMENT_CONFIRMATION',
    source: {
      kind: 'QUOTATION_BACKED',
      materialEvidence,
      quotationRevalidation: {
        authenticityEvidence: {
          ...verification,
          authenticityRef: 'quotation-proof',
          authority: 'EVIDENCE_ONLY',
          quotationRef,
        },
        bindingProof: { kind: 'DIRECT_EXACT_MATCH' },
        evaluatedAt: verifiedAt,
        kind: 'EXACT_REUSE',
        quotation,
        termsAuthority: 'ORIGINAL_QUOTATION',
      },
    },
    terms,
  };
  return Schema.decodeUnknownSync(PricingAcceptedOrderHandoffWireSchema)({
    acceptedAt: verifiedAt,
    commitmentVerification: {
      _tag: 'VERIFIED',
      authenticityEvidence: {
        ...verification,
        authenticityRef: 'confirmation-proof',
        confirmationRef,
        proofRef: 'proof',
      },
      confirmation,
      verifiedAt,
    },
    handoffRef: 'handoff-789',
    kind: 'PRICING_ACCEPTED_ORDER_HANDOFF',
    lineage: {
      ...bound,
      confirmationRef,
      kind: 'QUOTATION_TO_CONFIRMATION',
      quotationIssuedAt: quotation.issuedAt,
      quotationRef,
      quotationRevalidatedAt: verifiedAt,
    },
    materialEvidence,
    owner: { moduleId: 'commerce.pricing', scopeRef: quotation.binding.commercialScope.sellingLegalEntityId },
    qualifiedLegacyCurrencySupportReferences: [],
    terms,
  });
};
