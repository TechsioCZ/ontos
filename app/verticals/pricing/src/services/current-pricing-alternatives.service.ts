import { PricingPurchaseContextVerificationEvidenceSchema } from '@app/commerce-customer-context/api/pricing-purchase-context-verification';
import { readModuleOperationRequirement, readVerifiedGatewayCompositionRevision } from '@app/core-runtime';
import type { OperationalScope, ReadOwnerTransaction } from '@app/core-runtime';
import type { CurrentPricingDecisionRequest } from '@app/pricing-contracts/current-pricing-decision';
import {
  CurrentPricingDecisionPriceResolvedResponseSchema,
  CurrentPricingDecisionRequestSchema,
} from '@app/pricing-contracts/current-pricing-decision';
import { priceDecimalValuesEqual } from '@app/pricing-contracts/domain/price-definition';
import {
  PricingCommercialScopeSchema,
  PricingDecisionSchema,
  PricingPurchasingContextSchema,
  PricingUnitBasisSchema,
} from '@app/pricing-contracts/pricing-decision';
import type { PricingLine } from '@app/pricing-contracts/pricing-decision';
import { DateTime, Effect, Option, Schema } from 'effect';

import { pricingCurrentDecisionPricingOwnerFinalFenceGatewayPerRead } from '../integrations/current-pricing-decision-owner-final-fence.ts';
import { currentPricingDecisionWholeEvaluationPerRead } from '../integrations/current-pricing-decision-whole-evaluation-adapters.ts';
import { currentPricingDecisionCustomerContextSubjectAuthorityForIssuer } from '../integrations/customer-context-subject-authority.ts';
import { currentPricingAlternativesRequirements } from '../integrations/pricing-operation-requirements.ts';
import type {
  CurrentPricingDecisionEvaluationFactoryService,
  CurrentPricingDecisionResolvedEvaluation,
} from './current-pricing-decision-evaluation.service.ts';
import { CurrentPricingDecisionEvaluationFactory } from './current-pricing-decision-evaluation.service.ts';
import {
  CurrentPricingDecisionCustomerContextGatewayIssuer,
  resolveCurrentPricingDecisionTrustedScope,
  verifyCurrentPricingDecisionSubject,
} from './current-pricing-decision-subject-authority.service.ts';
import type { CurrentPricingDecisionSubjectAuthorityVerified } from './current-pricing-decision-subject-authority.service.ts';

type ScopedEvaluation = ReturnType<NonNullable<CurrentPricingDecisionEvaluationFactoryService['makeScoped']>>;

const incomplete = { kind: 'incomplete' } as const;
const unavailable = { kind: 'unavailable' } as const;
const sameDecision = Schema.toEquivalence(PricingDecisionSchema);
const sameContext = Schema.toEquivalence(PricingPurchasingContextSchema);
const sameCommercialScope = Schema.toEquivalence(PricingCommercialScopeSchema);
const sameUnit = Schema.toEquivalence(PricingUnitBasisSchema.fields.unitRef);
const sameAuthority = Schema.toEquivalence(PricingPurchaseContextVerificationEvidenceSchema.fields.subjectAuthority);
const decodePurchases = Schema.decodeUnknownOption(Schema.Array(CurrentPricingDecisionRequestSchema), {
  onExcessProperty: 'error',
});
const validOccurrences = Schema.is(
  CurrentPricingDecisionPriceResolvedResponseSchema.fields.candidate.fields.occurrenceIds,
);

// Catalog permits canonical UTC instants with or without the trailing milliseconds.
const catalogBoundary = ({ catalog }: PricingLine) =>
  catalog.evidence.validUntil === undefined
    ? undefined
    : DateTime.formatIso(DateTime.makeUnsafe(catalog.evidence.validUntil));

const comparableLine = (basis: PricingLine, line: PricingLine, now: string) => {
  const { catalog, pricingBasis } = line;
  const validUntil = catalogBoundary(line);
  return (
    catalog.evidence.purpose === 'PRICING' &&
    (validUntil === undefined || now < validUntil) &&
    !catalog.quantity.changed &&
    priceDecimalValuesEqual(catalog.quantity.requested, catalog.quantity.resulting) &&
    priceDecimalValuesEqual(basis.catalog.quantity.resulting, catalog.quantity.resulting) &&
    priceDecimalValuesEqual(basis.pricingBasis.quantity, pricingBasis.quantity) &&
    sameUnit(basis.pricingBasis.unitRef, pricingBasis.unitRef) &&
    basis.catalog.quantityBasis.unitRuleRevision === catalog.quantityBasis.unitRuleRevision
  );
};

/** Reject an ambiguous, combined or incomparable set before asking any owner. */
const comparable = (requests: readonly CurrentPricingDecisionRequest[], now: string) => {
  const reference = requests[0]?.decision;
  const basis = reference?.lines[0];
  if (reference === undefined || basis === undefined) {
    return false;
  }
  // Use the ordinary customer publication limit and require unambiguous correlation across answers.
  return (
    validOccurrences(requests.map(({ decision }) => decision.lines[0]?.occurrenceId)) &&
    requests.every(({ decision }) => {
      const [line] = decision.lines;
      return (
        decision.lines.length === 1 &&
        line !== undefined &&
        decision.tenantId === reference.tenantId &&
        sameCommercialScope(reference.commercialScope, decision.commercialScope) &&
        sameContext(reference.purchasingContext, decision.purchasingContext) &&
        decision.currencyCode === reference.currencyCode &&
        decision.operationTime === reference.operationTime &&
        comparableLine(basis, line, now)
      );
    })
  );
};

const currentForSameSubject = (
  purchases: readonly CurrentPricingDecisionSubjectAuthorityVerified[],
  scope: OperationalScope,
  now: string,
) => {
  const [first] = purchases;
  return (
    first !== undefined &&
    purchases.every(({ evidence, input }) => {
      const { currentness } = evidence;
      return (
        input.scope.principal === scope &&
        sameAuthority(first.evidence.subjectAuthority, evidence.subjectAuthority) &&
        currentness.evaluatedAt <= currentness.observedAt &&
        currentness.observedAt <= now &&
        (currentness.validTo === null || now < currentness.validTo)
      );
    })
  );
};

const confirmAtCut = Effect.fn('Pricing.confirmAlternativeAtCut')(function* confirmAtCut(
  { materialEvidence, projection }: CurrentPricingDecisionResolvedEvaluation,
  purchase: CurrentPricingDecisionSubjectAuthorityVerified | undefined,
  confirmThrough: ScopedEvaluation['confirmThrough'],
  cut: string,
) {
  const [line] = projection.lines;
  const request = materialEvidence.sourceEvidence;
  const original = purchase?.input.request.decision;
  const choice = original?.lines[0];
  if (
    original === undefined ||
    choice === undefined ||
    !sameDecision(original, request.commercialTotal.decision) ||
    projection.lines.length !== 1 ||
    line === undefined ||
    line.occurrenceId !== choice.occurrenceId ||
    request.ownerFenceRequest === undefined
  ) {
    return null;
  }
  const confirmedThrough = yield* confirmThrough(request);
  if (confirmedThrough < cut || confirmedThrough > DateTime.formatIso(yield* DateTime.now)) {
    return null;
  }
  const [nextApplicabilityBoundary] = [
    catalogBoundary(choice),
    ...request.ownerFenceRequest.sources.map((source) =>
      'sourceEvidence' in source
        ? source.sourceEvidence.completeness.temporal.nextMaterialBoundary
        : source.verificationMaterial.evidence.currentness.validTo,
    ),
  ]
    .filter((instant) => instant !== null && instant !== undefined)
    .toSorted();
  const price = {
    amount: line.publishedLineValue.amount,
    currencyCode: line.publishedLineValue.currencyCode,
    monetaryBoundary: projection.monetaryBoundary,
    observedAt: materialEvidence.validatedAt,
    occurrenceId: line.occurrenceId,
  };
  return nextApplicabilityBoundary === undefined ? price : { ...price, nextApplicabilityBoundary };
});

export const prepareCurrentPricingAlternatives = Effect.fn('Pricing.prepareCurrentAlternatives')(
  function* prepareAlternatives(
    inputRequests: readonly CurrentPricingDecisionRequest[],
    scope: OperationalScope,
    compositionRevision: string | undefined,
  ) {
    if (compositionRevision === undefined || readVerifiedGatewayCompositionRevision(scope) !== compositionRevision) {
      return unavailable;
    }
    const requests = decodePurchases(inputRequests);
    if (Option.isNone(requests) || !comparable(requests.value, DateTime.formatIso(yield* DateTime.now))) {
      return incomplete;
    }
    const { makeScoped } = yield* CurrentPricingDecisionEvaluationFactory;
    if (makeScoped === undefined) {
      return unavailable;
    }
    const trusted = yield* resolveCurrentPricingDecisionTrustedScope(scope);
    const authority = currentPricingDecisionCustomerContextSubjectAuthorityForIssuer(
      yield* CurrentPricingDecisionCustomerContextGatewayIssuer,
      scope.correlationId,
      compositionRevision,
    );
    // Core checks the exact receiving scope against the active Read lease. The CCC adapter issues
    // a fresh assertion on every verification, even when two purchases name the same context.
    const purchases = yield* Effect.forEach(
      requests.value,
      (request) =>
        readModuleOperationRequirement(currentPricingAlternativesRequirements.purchaseContext, scope).pipe(
          Effect.andThen(() => verifyCurrentPricingDecisionSubject(request, trusted, authority.verify)),
        ),
      { concurrency: 1 },
    );
    if (!currentForSameSubject(purchases, scope, DateTime.formatIso(yield* DateTime.now))) {
      return incomplete;
    }
    return { compositionRevision, correlationId: scope.correlationId, kind: 'ready' as const, purchases, scope };
  },
  Effect.orElseSucceed(() => unavailable),
);

export type PreparedPricingAlternatives = Effect.Success<ReturnType<typeof prepareCurrentPricingAlternatives>>;

/** Each choice gets its own whole evaluation. Only short Pricing reads hold a connection. */
export const makeCurrentPricingAlternativesEvaluator = (
  wholeEvaluationPerRead: typeof currentPricingDecisionWholeEvaluationPerRead,
  pricingOwnerFinalFencePerRead: typeof pricingCurrentDecisionPricingOwnerFinalFenceGatewayPerRead,
) =>
  Effect.fn('Pricing.evaluateCurrentAlternatives')(
    function* evaluateAlternatives(
      prepared: PreparedPricingAlternatives,
      transaction: ReadOwnerTransaction,
      scope: OperationalScope,
    ) {
      if (prepared.kind !== 'ready') {
        return prepared;
      }
      const { compositionRevision, correlationId, purchases } = prepared;
      if (
        prepared.scope !== scope ||
        scope.correlationId !== correlationId ||
        readVerifiedGatewayCompositionRevision(scope) !== compositionRevision
      ) {
        return unavailable;
      }
      yield* readModuleOperationRequirement(currentPricingAlternativesRequirements.purchaseContext, scope);
      const { makeScoped } = yield* CurrentPricingDecisionEvaluationFactory;
      if (makeScoped === undefined) {
        return unavailable;
      }
      const source = yield* wholeEvaluationPerRead(
        transaction,
        scope,
        compositionRevision,
        currentPricingAlternativesRequirements,
      );
      const gateway = pricingOwnerFinalFencePerRead(transaction, scope, compositionRevision);
      const { confirmThrough, evaluation } = makeScoped(
        source,
        gateway,
        compositionRevision,
        scope,
        currentPricingAlternativesRequirements,
      );
      const results = yield* Effect.forEach(
        purchases,
        ({ evidence, input }) =>
          evaluation.evaluate(input.request, {
            purchaseContextEvidence: evidence,
            sellingLegalEntityId: input.scope.sellingLegalEntityId,
            tenantId: scope.tenantId,
          }),
        { concurrency: 1 },
      );
      if (
        results.some((result) => result.kind === 'NON_RESOLVED' && result.outcome.outcome !== 'NO_APPLICABLE_PRICE')
      ) {
        return unavailable;
      }
      const resolved = results.filter((result) => result.kind === 'PRICE_RESOLVED');
      if (resolved.length !== purchases.length) {
        return incomplete;
      }

      // A successful first read may already have changed while the last was evaluated. Every original
      // generation must survive at least through the last validation, not just its own earlier fence.
      const cut = resolved
        .map(({ materialEvidence }) => materialEvidence.validatedAt)
        .toSorted()
        .at(-1);
      if (cut === undefined) {
        return incomplete;
      }
      const prices = yield* Effect.forEach(
        resolved,
        (result, index) => confirmAtCut(result, purchases[index], confirmThrough, cut),
        { concurrency: 1 },
      );
      if (!prices.every((price) => price !== null)) {
        return unavailable;
      }
      const now = DateTime.formatIso(yield* DateTime.now);
      return prices.some((price) => 'nextApplicabilityBoundary' in price && now >= price.nextApplicabilityBoundary)
        ? unavailable
        : { kind: 'verified' as const, prices };
    },
    Effect.orElseSucceed(() => unavailable),
  );

export const evaluateCurrentPricingAlternatives = makeCurrentPricingAlternativesEvaluator(
  currentPricingDecisionWholeEvaluationPerRead,
  pricingCurrentDecisionPricingOwnerFinalFenceGatewayPerRead,
);
