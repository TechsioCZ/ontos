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

// Order's archived candidate includes a retail profile, exact promotion absence and a real Quotation.
// Only the test issuer supplies the Attempt-bound verification envelope.
export const quotationHandoff = () => {
  const quotation = orderCandidateQuotation;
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
    attemptRef: 'attempt-789',
    decisionBundleHash: 'a'.repeat(64),
    decisionBundleRef: 'bundle-789',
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
