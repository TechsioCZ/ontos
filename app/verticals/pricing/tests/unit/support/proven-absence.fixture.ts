import { PricingNoApplicablePriceSchema } from '@app/pricing-contracts/pricing-decision';
import type { PricingDecision } from '@app/pricing-contracts/pricing-decision';
import { DateTime, Schema } from 'effect';

const decodeInternalOutcome = Schema.decodeUnknownSync(PricingNoApplicablePriceSchema, {
  onExcessProperty: 'error',
});

interface ProvenAbsence {
  /** The revision of the exact key's empty price set: another one is changed material. */
  readonly priceSetRevision?: string;
  /** When a price of the exact key starts, ending the absence. */
  readonly priceStartsAt?: DateTime.Utc;
  /** When the evaluation verified its proofs together; four seconds after the decision's operation time by default. */
  readonly verifiedAt?: DateTime.Utc;
}

/** The canonical owner-proven exact-path absence (NO_APPLICABLE_PRICE) of a one-line decision. */
export const makeProvenAbsentOutcome = (
  decision: PricingDecision,
  { priceSetRevision = 'pricing-price-set:790', priceStartsAt, verifiedAt }: ProvenAbsence = {},
) => {
  // Observed three seconds and revalidated four seconds after the decision's own operation time.
  const after = (seconds: number) =>
    DateTime.makeUnsafe(decision.operationTime).pipe(DateTime.add({ seconds }), DateTime.formatIso);
  const verified = verifiedAt === undefined ? undefined : DateTime.formatIso(verifiedAt);
  const observedAt = verified ?? after(3);
  const revalidatedAt = verified ?? after(4);
  const [line] = decision.lines;
  if (line === undefined) {
    throw new Error('Issue #790 proven-absence fixture requires one Pricing Line');
  }
  const pricePredicateRef = 'pricing-price:exact:none:790';
  const priceSet = {
    observedAt,
    ownerRevision: priceSetRevision,
    scope: { kind: 'EXACT_PREDICATE' as const, predicateRef: pricePredicateRef },
  };
  const priceCompleteness =
    priceStartsAt === undefined
      ? priceSet
      : { ...priceSet, nextApplicabilityBoundary: DateTime.formatIso(priceStartsAt) };
  const supportRootRef = {
    moduleId: 'commerce.pricing' as const,
    resourceId: '79000000-0000-4000-8000-000000000010',
    resourceType: 'commerce.pricing.currency-support' as const,
    tenantId: decision.tenantId,
  };
  const supportRevisionRef = {
    moduleId: 'commerce.pricing' as const,
    resourceId: '79000000-0000-4000-8000-000000000011',
    resourceType: 'commerce.pricing.currency-support-revision' as const,
    supportRootId: supportRootRef.resourceId,
    tenantId: decision.tenantId,
  };
  const supportCompleteness = {
    observedAt,
    ownerRevision: supportRevisionRef.resourceId,
    scope: { kind: 'EXACT_PREDICATE' as const, predicateRef: 'pricing-currency-support:tenant:790' },
  };
  const supportVerificationRef = 'pricing-currency-support-proof:tenant:790';
  const exactKey = {
    commercialScope: decision.commercialScope,
    currencyCode: decision.currencyCode,
    exactPredicateRef: pricePredicateRef,
    groupSelector: { kind: 'NO_GROUP' as const },
    pricingBasis: line.pricingBasis,
    selection: line.catalog.selection,
  };
  return decodeInternalOutcome({
    decision,
    lookups: [
      {
        lookup: { absenceEvidence: priceCompleteness, exactKey, kind: 'NO_GROUP_ABSENT' },
        occurrenceId: line.occurrenceId,
        status: 'ABSENT',
      },
    ],
    outcome: 'NO_APPLICABLE_PRICE',
    proof: {
      currencySupport: {
        completenessEvidence: supportCompleteness,
        currentnessEvidence: {
          evaluatedAt: decision.operationTime,
          evaluationMode: 'CURRENT_WITH_REVALIDATION',
          observedAt,
          revalidatedAt,
          scheduleRevision: 1,
          supportRevisionRef,
          supportRootRef,
        },
        effectiveAt: decision.operationTime,
        effectivePeriod: { effectiveFrom: decision.operationTime, effectiveTo: null },
        factProofs: [
          {
            factRef: supportRootRef.resourceId,
            factRevisionRef: supportRevisionRef.resourceId,
            verificationRef: supportVerificationRef,
          },
        ],
        generation: 1,
        observedAt,
        outcome: 'SUPPORTED_CURRENCIES_CURRENT',
        pricingRevision: 'pricing-currency-support:790',
        scheduleRevision: 1,
        supportedCurrencies: ['CZK'],
        supportRevisionRef,
        supportRootRef,
        tenantId: decision.tenantId,
        verificationRef: supportVerificationRef,
      },
      currentness: {
        materialBindings: [
          {
            completenessEvidence: line.catalog.completeness,
            exactPredicateRef: line.catalog.completeness.scope.predicateRef,
            identityRef: line.occurrenceId,
            kind: 'CATALOG_HANDOFF',
            revisionRef: line.catalog.ownerRevision,
          },
          {
            completenessEvidence: line.catalog.completeness,
            exactPredicateRef: line.catalog.completeness.scope.predicateRef,
            identityRef: line.occurrenceId,
            kind: 'CATALOG_HIERARCHY',
            revisionRef: line.catalog.hierarchyRevision,
          },
          {
            completenessEvidence: supportCompleteness,
            exactPredicateRef: supportCompleteness.scope.predicateRef,
            identityRef: decision.tenantId,
            kind: 'CURRENCY_SUPPORT',
            revisionRef: supportRevisionRef.resourceId,
          },
          {
            completenessEvidence: priceCompleteness,
            exactPredicateRef: pricePredicateRef,
            identityRef: pricePredicateRef,
            kind: 'ABSENCE',
            revisionRef: priceCompleteness.ownerRevision,
          },
        ],
        status: 'CURRENT',
        verifiedAt: revalidatedAt,
      },
      effectiveAt: decision.operationTime,
      observedAt,
    },
  });
};
