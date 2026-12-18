import { PricingPurchaseContextVerificationEvidenceSchema } from '@app/commerce-customer-context/api/pricing-purchase-context-verification';
import { readModuleOperationRequirement, readVerifiedGatewayCompositionRevision } from '@app/core-runtime';
import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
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

import { pricingCurrentDecisionPricingOwnerFinalFenceGatewayForScope } from '../integrations/current-pricing-decision-owner-final-fence.ts';
import { currentPricingDecisionWholeEvaluationForScope } from '../integrations/current-pricing-decision-whole-evaluation-adapters.ts';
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
  readClock: () => Effect.Effect<string, typeof unavailable>,
) {
  const [line] = projection.lines;
  const request = materialEvidence.sourceEvidence;
  const original = purchase?.input.request.decision;
  const choice = original?.lines[0];
  if (
    purchase === undefined ||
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
  const [dispatchedAt, confirmedThrough, returnedAt] = yield* Effect.all(
    [readClock(), confirmThrough(request), readClock()],
    { concurrency: 1 },
  );
  if (confirmedThrough < cut || confirmedThrough < dispatchedAt || confirmedThrough > returnedAt) {
    return null;
  }
  const [nextApplicabilityBoundary] = [
    purchase.evidence.currentness.validTo,
    catalogBoundary(choice),
    ...request.ownerFenceRequest.sources.map((source) =>
      'sourceEvidence' in source ? source.sourceEvidence.completeness.temporal.nextMaterialBoundary : undefined,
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
 * never the material of two candidates. No partial amount escapes if a proof cannot be replayed. A purchase the
 * ordinary evaluation proves has no applicable price is answered as such, beside the others' prices; it is a fact
 * about that purchase, not a gap in the set, and is never a zero.
 */
export const makeCurrentPricingAlternativesEvaluator = (
  wholeEvaluationForScope: typeof currentPricingDecisionWholeEvaluationForScope,
  pricingOwnerFinalFenceForScope: typeof pricingCurrentDecisionPricingOwnerFinalFenceGatewayForScope,
) =>
  Effect.fn('Pricing.evaluateCurrentAlternatives')(
    function* evaluateAlternatives(
      inputRequests: readonly CurrentPricingDecisionRequest[],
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
      let latest = DateTime.formatIso(yield* DateTime.now);
      const readClock = () =>
        Effect.gen(function* monotonicObservation() {
          const now = DateTime.formatIso(yield* DateTime.now);
          if (now < latest) {
            return yield* Effect.fail(unavailable);
          }
          latest = now;
          return now;
        });
      const requests = decodePurchases(inputRequests);
      if (Option.isNone(requests) || !comparable(requests.value, latest)) {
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
      if (!currentForSameSubject(purchases, scope, yield* readClock())) {
        return incomplete;
      }
      const { gateway, source } = yield* Effect.all(
        {
          gateway: pricingOwnerFinalFenceForScope(transaction, scope, compositionRevision),
          source: wholeEvaluationForScope(
            transaction,
            scope,
            compositionRevision,
            currentPricingAlternativesRequirements,
          ),
        },
        { concurrency: 2 },
      );
      const { confirmThrough, evaluation } = makeScoped(
        source,
        gateway,
        compositionRevision,
        scope,
        currentPricingAlternativesRequirements,
      );
      const evaluatePurchase = Effect.fn('Pricing.evaluateAlternative')(function* evaluatePurchase({
        evidence,
        input,
      }: CurrentPricingDecisionSubjectAuthorityVerified) {
        const dispatchedAt = yield* readClock();
        const [line] = input.request.decision.lines;
        const { validTo } = evidence.currentness;
        if (line === undefined || (validTo !== null && dispatchedAt >= validTo)) {
          return yield* Effect.fail(unavailable);
        }
        const validUntil = catalogBoundary(line);
        if (validUntil !== undefined && dispatchedAt >= validUntil) {
          return yield* Effect.fail(unavailable);
        }
        const [result, returnedAt] = yield* Effect.all(
          [
            evaluation.evaluate(input.request, {
              purchaseContextEvidence: evidence,
              sellingLegalEntityId: input.scope.sellingLegalEntityId,
              tenantId: scope.tenantId,
            }),
            readClock(),
          ],
          { concurrency: 1 },
        );
        if (result.kind === 'PRICE_RESOLVED') {
          const { validatedAt } = result.materialEvidence;
          if (validatedAt < dispatchedAt || validatedAt > returnedAt) {
            return yield* Effect.fail(unavailable);
          }
        }
        return result;
      });
      const results = yield* Effect.forEach(purchases, (purchase) => evaluatePurchase(purchase), { concurrency: 1 });
      // A proven absence answers its own purchase and no other; every other non-resolved outcome withholds the set.
      const resolved: [CurrentPricingDecisionResolvedEvaluation, CurrentPricingDecisionSubjectAuthorityVerified][] = [];
      const noApplicablePrice: string[] = [];
      for (const [index, result] of results.entries()) {
        const purchase = purchases[index];
        const choice = purchase?.input.request.decision.lines[0];
        if (purchase === undefined || choice === undefined) {
          return unavailable;
        }
        if (result.kind === 'PRICE_RESOLVED') {
          resolved.push([result, purchase]);
        } else if (
          result.outcome.outcome === 'NO_APPLICABLE_PRICE' &&
          sameDecision(purchase.input.request.decision, result.outcome.decision)
        ) {
          noApplicablePrice.push(choice.occurrenceId);
        } else {
          return unavailable;
        }
      }

      // A successful first read may already have changed while the last was evaluated. Every original
      // generation must survive at least through the last validation, not just its own earlier fence.
      const cut = resolved
        .map(([{ materialEvidence }]) => materialEvidence.validatedAt)
        .toSorted()
        .at(-1);
      const prices =
        cut === undefined
          ? []
          : yield* Effect.forEach(
              resolved,
              ([result, purchase]) => confirmAtCut(result, purchase, confirmThrough, cut, readClock),
              { concurrency: 1 },
            );
      if (!prices.every((price) => price !== null)) {
        return unavailable;
      }
      const now = yield* readClock();
      return prices.some((price) => 'nextApplicabilityBoundary' in price && now >= price.nextApplicabilityBoundary)
        ? unavailable
        : { kind: 'verified' as const, noApplicablePrice, prices };
    },
    Effect.orElseSucceed(() => unavailable),
  );

export const evaluateCurrentPricingAlternatives = makeCurrentPricingAlternativesEvaluator(
  currentPricingDecisionWholeEvaluationForScope,
  pricingCurrentDecisionPricingOwnerFinalFenceGatewayForScope,
);
