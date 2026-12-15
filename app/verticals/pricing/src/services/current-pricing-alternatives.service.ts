import { PricingPurchaseContextVerificationEvidenceSchema } from '@app/commerce-customer-context/api/pricing-purchase-context-verification';
import { readVerifiedGatewayCompositionRevision } from '@app/core-runtime';
import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { CurrentPricingDecisionPriceResolvedResponseSchema } from '@app/pricing-contracts/current-pricing-decision';
import { priceDecimalValuesEqual } from '@app/pricing-contracts/domain/price-definition';
import {
  PricingCommercialScopeSchema,
  PricingDecisionSchema,
  PricingPurchasingContextSchema,
  PricingUnitBasisSchema,
} from '@app/pricing-contracts/pricing-decision';
import type { PricingLine } from '@app/pricing-contracts/pricing-decision';
import { DateTime, Effect, Schema } from 'effect';

import { pricingCurrentDecisionPricingOwnerFinalFenceGatewayForScope } from '../integrations/current-pricing-decision-owner-final-fence.ts';
import { currentPricingDecisionWholeEvaluationForScope } from '../integrations/current-pricing-decision-whole-evaluation-adapters.ts';
import { currentPricingDecisionRequirements } from '../integrations/pricing-operation-requirements.ts';
import type {
  CurrentPricingDecisionEvaluationFactoryService,
  CurrentPricingDecisionResolvedEvaluation,
} from './current-pricing-decision-evaluation.service.ts';
import { CurrentPricingDecisionEvaluationFactory } from './current-pricing-decision-evaluation.service.ts';
import type { CurrentPricingDecisionSubjectAuthorityVerified } from './current-pricing-decision-subject-authority.service.ts';

type ScopedEvaluation = ReturnType<NonNullable<CurrentPricingDecisionEvaluationFactoryService['makeScoped']>>;

const incomplete = { kind: 'incomplete' } as const;
const unavailable = { kind: 'unavailable' } as const;
const sameDecision = Schema.toEquivalence(PricingDecisionSchema);
const sameContext = Schema.toEquivalence(PricingPurchasingContextSchema);
const sameCommercialScope = Schema.toEquivalence(PricingCommercialScopeSchema);
const sameUnit = Schema.toEquivalence(PricingUnitBasisSchema.fields.unitRef);
const sameAuthority = Schema.toEquivalence(PricingPurchaseContextVerificationEvidenceSchema.fields.subjectAuthority);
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

/** Each verification is for its own complete purchase, under the same provenance-bearing Read scope. */
const comparable = (
  purchases: readonly CurrentPricingDecisionSubjectAuthorityVerified[],
  scope: OperationalScope,
  now: string,
) => {
  const [first] = purchases;
  const basis = first?.input.request.decision.lines[0];
  if (first === undefined || basis === undefined || scope.legalEntityId === undefined) {
    return false;
  }
  const reference = first.input.request.decision;
  // Use the ordinary customer publication limit and require unambiguous correlation across answers.
  return (
    validOccurrences(purchases.map(({ input }) => input.request.decision.lines[0]?.occurrenceId)) &&
    purchases.every(({ evidence, input }) => {
      const { decision } = input.request;
      const [line] = decision.lines;
      const { currentness } = evidence;
      return (
        input.scope.principal === scope &&
        input.scope.sellingLegalEntityId === scope.legalEntityId &&
        decision.tenantId === scope.tenantId &&
        decision.commercialScope.sellingLegalEntityId === scope.legalEntityId &&
        sameCommercialScope(reference.commercialScope, decision.commercialScope) &&
        sameContext(reference.purchasingContext, decision.purchasingContext) &&
        sameAuthority(first.evidence.subjectAuthority, evidence.subjectAuthority) &&
        decision.currencyCode === reference.currencyCode &&
        decision.operationTime === reference.operationTime &&
        currentness.evaluatedAt === decision.operationTime &&
        currentness.evaluatedAt <= currentness.observedAt &&
        currentness.observedAt <= now &&
        (currentness.validTo === null || now < currentness.validTo) &&
        decision.lines.length === 1 &&
        line !== undefined &&
        comparableLine(basis, line, now)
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

/**
 * A list is not a purchase. Keep the entire ordinary evaluation (including retries, discounts and
 * promotions) inside each alternative. The transaction and its scoped owner fence are shared,
 * never the material of two candidates. No partial amount escapes if a proof cannot be replayed.
 */
export const makeCurrentPricingAlternativesEvaluator = (
  wholeEvaluationForScope: typeof currentPricingDecisionWholeEvaluationForScope,
  pricingOwnerFinalFenceForScope: typeof pricingCurrentDecisionPricingOwnerFinalFenceGatewayForScope,
) =>
  Effect.fn('Pricing.evaluateCurrentAlternatives')(
    function* evaluateAlternatives(
      purchases: readonly CurrentPricingDecisionSubjectAuthorityVerified[],
      transaction: ScopedTransactionExecutor,
      scope: OperationalScope,
      compositionRevision: string | undefined,
    ) {
      if (
        compositionRevision === undefined ||
        readVerifiedGatewayCompositionRevision(scope) !== compositionRevision ||
        transaction.scope.tenantId !== scope.tenantId ||
        transaction.scope.legalEntityId !== scope.legalEntityId
      ) {
        return unavailable;
      }
      if (!comparable(purchases, scope, DateTime.formatIso(yield* DateTime.now))) {
        return incomplete;
      }
      const { makeScoped } = yield* CurrentPricingDecisionEvaluationFactory;
      if (makeScoped === undefined) {
        return unavailable;
      }
      const { gateway, source } = yield* Effect.all(
        {
          gateway: pricingOwnerFinalFenceForScope(transaction, scope, compositionRevision),
          source: wholeEvaluationForScope(transaction, scope, compositionRevision, currentPricingDecisionRequirements),
        },
        { concurrency: 2 },
      );
      const { confirmThrough, evaluation } = makeScoped(
        source,
        gateway,
        compositionRevision,
        scope,
        currentPricingDecisionRequirements,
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
  currentPricingDecisionWholeEvaluationForScope,
  pricingCurrentDecisionPricingOwnerFinalFenceGatewayForScope,
);
