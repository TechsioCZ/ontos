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
import type { PricingLine, PricingNoApplicablePrice } from '@app/pricing-contracts/pricing-decision';
import { DateTime, Effect, Option, Schema } from 'effect';

import { pricingCurrentDecisionPricingOwnerFinalFenceGatewayPerRead } from '../integrations/current-pricing-decision-owner-final-fence.ts';
import { currentPricingDecisionWholeEvaluationPerRead } from '../integrations/current-pricing-decision-whole-evaluation-adapters.ts';
import { currentPricingDecisionCustomerContextSubjectAuthorityForIssuer } from '../integrations/customer-context-subject-authority.ts';
import { currentPricingAlternativesRequirements } from '../integrations/pricing-operation-requirements.ts';
import type {
  CurrentPricingDecisionEvaluationFactoryService,
  CurrentPricingDecisionEvaluationResult,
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

/** One canonical text form of an owner's instant, so instants of different owners compare as text. */
const canonicalInstant = (instant: string) =>
  DateTime.make(instant).pipe(Option.map(DateTime.formatIso), Option.getOrUndefined);

/** When the evaluation proved the absence: the instant its owner proofs were verified together. */
const provenAt = ({ proof }: PricingNoApplicablePrice) => canonicalInstant(proof.currentness.verifiedAt);

/** The owner material an absence rests on, by identity and revision only: equal when nothing of it changed. */
const absenceMaterial = ({ proof }: PricingNoApplicablePrice) =>
  proof.currentness.materialBindings
    .map(({ exactPredicateRef, identityRef, kind, revisionRef }) =>
      [kind, identityRef, exactPredicateRef, revisionRef].join('\u0000'),
    )
    .toSorted()
    .join('\u0001');

/**
 * Every instant at which an absence may end: a price of its exact key starting, or any other material of its proof
 * (Catalog handoff, currency support) changing.
 */
const absenceBoundaries = ({ lookups, proof }: PricingNoApplicablePrice) => [
  ...proof.currentness.materialBindings.map(
    ({ completenessEvidence }) => completenessEvidence.nextApplicabilityBoundary,
  ),
  ...lookups.flatMap(({ lookup, status }) => {
    if (status !== 'ABSENT') {
      return [];
    }
    return lookup.kind === 'NO_GROUP_ABSENT'
      ? [lookup.absenceEvidence.nextApplicabilityBoundary]
      : [
          lookup.assignedGroupAttempt.absenceEvidence.nextApplicabilityBoundary,
          lookup.noGroupAttempt.absenceEvidence.nextApplicabilityBoundary,
        ];
  }),
];

/** When an evaluation proved its price or absence; any other outcome proves nothing and is decided later. */
const provenWithin = (result: CurrentPricingDecisionEvaluationResult, dispatchedAt: string) => {
  if (result.kind === 'PRICE_RESOLVED') {
    return result.materialEvidence.validatedAt;
  }
  return result.outcome.outcome === 'NO_APPLICABLE_PRICE' ? provenAt(result.outcome) : dispatchedAt;
};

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

const guardedClock = (initial: string) => {
  let latest = initial;
  return () =>
    Effect.gen(function* monotonicObservation() {
      const now = DateTime.formatIso(yield* DateTime.now);
      if (now < latest) {
        return yield* Effect.fail(unavailable);
      }
      latest = now;
      return now;
    });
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

const sameValidity = (
  a: CurrentPricingDecisionSubjectAuthorityVerified,
  b: CurrentPricingDecisionSubjectAuthorityVerified,
) =>
  a.evidence.currentness.validFrom === b.evidence.currentness.validFrom &&
  a.evidence.currentness.validTo === b.evidence.currentness.validTo;

const confirmationTargets = (
  purchases: readonly CurrentPricingDecisionSubjectAuthorityVerified[],
  absent: readonly CurrentPricingDecisionSubjectAuthorityVerified[],
) => {
  const [first] = absent;
  return first !== undefined && purchases.every((purchase) => sameValidity(first, purchase)) ? [first] : absent;
};

const purchaseVerifier = Effect.fnUntraced(function* purchaseVerifier(
  scope: OperationalScope,
  compositionRevision: string,
  readClock: ReturnType<typeof guardedClock>,
) {
  const trusted = yield* resolveCurrentPricingDecisionTrustedScope(scope);
  const authority = currentPricingDecisionCustomerContextSubjectAuthorityForIssuer(
    yield* CurrentPricingDecisionCustomerContextGatewayIssuer,
    scope.correlationId,
    compositionRevision,
  );
  // Core checks the exact receiving scope against the active Read lease. The CCC adapter issues
  // a fresh assertion on every verification, even when two purchases name the same context.
  return Effect.fn('Pricing.verifyAlternativePurchase')(function* verifyPurchase(
    request: CurrentPricingDecisionRequest,
  ) {
    yield* readModuleOperationRequirement(currentPricingAlternativesRequirements.purchaseContext, scope);
    const dispatchedAt = yield* readClock();
    const purchase = yield* verifyCurrentPricingDecisionSubject(request, trusted, authority.verify);
    const returnedAt = yield* readClock();
    const { observedAt } = purchase.evidence.currentness;
    if (observedAt < dispatchedAt || observedAt > returnedAt) {
      return yield* Effect.fail(unavailable);
    }
    return purchase;
  });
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
    const startedAt = DateTime.formatIso(yield* DateTime.now);
    const readClock = guardedClock(startedAt);
    const requests = decodePurchases(inputRequests);
    if (Option.isNone(requests) || !comparable(requests.value, startedAt)) {
      return incomplete;
    }
    const { makeScoped } = yield* CurrentPricingDecisionEvaluationFactory;
    if (makeScoped === undefined) {
      return unavailable;
    }
    const verifyPurchase = yield* purchaseVerifier(scope, compositionRevision, readClock);
    const purchases = yield* Effect.forEach(requests.value, verifyPurchase, { concurrency: 1 });
    const preparedAt = yield* readClock();
    if (!currentForSameSubject(purchases, scope, preparedAt)) {
      return incomplete;
    }
    return {
      compositionRevision,
      correlationId: scope.correlationId,
      kind: 'ready' as const,
      preparedAt,
      purchases,
      scope,
    };
  },
  Effect.orElseSucceed(() => unavailable),
);

export type PreparedPricingAlternatives = Effect.Success<ReturnType<typeof prepareCurrentPricingAlternatives>>;

/** Each choice gets its own whole evaluation. Only short Pricing reads hold a connection. */
/**
 * A list is not a purchase. Keep the entire ordinary evaluation (including retries, discounts and
 * promotions) inside each alternative. The transaction and its scoped owner fence are shared,
 * never the material of two candidates. No partial amount escapes if a proof cannot be replayed. A purchase the
 * ordinary evaluation proves has no applicable price is answered as such, beside the others' prices; it is a fact
 * about that purchase, not a gap in the set, and is never a zero.
 */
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
      const readClock = guardedClock(prepared.preparedAt);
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
        // A price or an absence is proven by this evaluation only.
        const proven = provenWithin(result, dispatchedAt);
        if (proven === undefined || proven < dispatchedAt || proven > returnedAt) {
          return yield* Effect.fail(unavailable);
        }
        return result;
      });
      const results = yield* Effect.forEach(purchases, (purchase) => evaluatePurchase(purchase), { concurrency: 1 });
      // A proven absence answers its own purchase and no other; every other non-resolved outcome withholds the set.
      const resolved: [CurrentPricingDecisionResolvedEvaluation, CurrentPricingDecisionSubjectAuthorityVerified][] = [];
      const absences: [PricingNoApplicablePrice, CurrentPricingDecisionSubjectAuthorityVerified][] = [];
      for (const [index, result] of results.entries()) {
        const purchase = purchases[index];
        if (purchase === undefined) {
          return unavailable;
        }
        if (result.kind === 'PRICE_RESOLVED') {
          resolved.push([result, purchase]);
        } else if (
          result.outcome.outcome === 'NO_APPLICABLE_PRICE' &&
          sameDecision(purchase.input.request.decision, result.outcome.decision)
        ) {
          absences.push([result.outcome, purchase]);
        } else {
          return unavailable;
        }
      }

      // A successful first read may already have changed while the last was evaluated. Every original generation, and
      // every absence, must survive at least through the last proof, not just its own earlier fence: one answer is one
      // instant.
      const proofs = [
        ...resolved.map(([{ materialEvidence }]) => canonicalInstant(materialEvidence.validatedAt)),
        ...absences.map(([outcome]) => provenAt(outcome)),
      ];
      if (!proofs.every((instant) => instant !== undefined)) {
        return unavailable;
      }
      const cut = proofs.toSorted().at(-1);
      if (cut === undefined) {
        return unavailable;
      }
      const prices = yield* Effect.forEach(
        resolved,
        ([result, purchase]) => confirmAtCut(result, purchase, confirmThrough, cut, readClock),
        { concurrency: 1 },
      );
      // An absence proven before the cut is proven again after it, on unchanged material: a price that started, or any
      // changed material, leaves no answer rather than a stale absence.
      const confirmAbsence = Effect.fnUntraced(function* confirmAbsence([
        outcome,
        purchase,
      ]: (typeof absences)[number]) {
        const [choice] = purchase.input.request.decision.lines;
        let confirmed = outcome;
        if ((provenAt(outcome) ?? '') < cut) {
          const again = yield* evaluatePurchase(purchase);
          if (
            again.kind === 'PRICE_RESOLVED' ||
            again.outcome.outcome !== 'NO_APPLICABLE_PRICE' ||
            !sameDecision(purchase.input.request.decision, again.outcome.decision) ||
            absenceMaterial(again.outcome) !== absenceMaterial(outcome)
          ) {
            return null;
          }
          confirmed = again.outcome;
        }
        const observedAt = provenAt(confirmed);
        if (choice === undefined || observedAt === undefined || observedAt < cut) {
          return null;
        }
        const boundaries = [
          purchase.evidence.currentness.validTo,
          catalogBoundary(choice),
          ...absenceBoundaries(outcome),
          ...absenceBoundaries(confirmed),
        ].flatMap((instant) => (instant === null || instant === undefined ? [] : [canonicalInstant(instant)]));
        if (!boundaries.every((instant) => instant !== undefined)) {
          return null;
        }
        const [nextApplicabilityBoundary] = boundaries.toSorted();
        const absent = { observedAt, occurrenceId: choice.occurrenceId };
        return nextApplicabilityBoundary === undefined ? absent : { ...absent, nextApplicabilityBoundary };
      });
      const noApplicablePrice = yield* Effect.forEach(absences, confirmAbsence, { concurrency: 1 });
      if (!prices.every((price) => price !== null) || !noApplicablePrice.every((absent) => absent !== null)) {
        return unavailable;
      }
      // An absence proves no price, not continued CCC rights. Comparable decisions and the
      // verified subject bind every CCC request field; only the validity window can differ.
      if (absences.length > 0) {
        const verifyPurchase = yield* purchaseVerifier(scope, compositionRevision, readClock);
        const confirmSubject = Effect.fn('Pricing.confirmAbsentPurchaseSubject')(function* confirmSubject(
          purchase: CurrentPricingDecisionSubjectAuthorityVerified,
        ) {
          const fresh = yield* verifyPurchase(purchase.input.request);
          if (
            fresh.evidence.currentness.observedAt < cut ||
            !sameValidity(purchase, fresh) ||
            !currentForSameSubject([purchase, fresh], scope, yield* readClock())
          ) {
            return yield* Effect.fail(unavailable);
          }
          return fresh;
        });
        yield* Effect.forEach(
          confirmationTargets(
            purchases,
            absences.map(([, original]) => original),
          ),
          confirmSubject,
          { concurrency: 1, discard: true },
        );
      }
      const now = yield* readClock();
      const ended =
        prices.some((price) => 'nextApplicabilityBoundary' in price && now >= price.nextApplicabilityBoundary) ||
        noApplicablePrice.some(
          (absent) => 'nextApplicabilityBoundary' in absent && now >= absent.nextApplicabilityBoundary,
        );
      return ended ? unavailable : { kind: 'verified' as const, noApplicablePrice, prices };
    },
    Effect.orElseSucceed(() => unavailable),
  );

export const evaluateCurrentPricingAlternatives = makeCurrentPricingAlternativesEvaluator(
  currentPricingDecisionWholeEvaluationPerRead,
  pricingCurrentDecisionPricingOwnerFinalFenceGatewayPerRead,
);
