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
import type { PricingLine, PricingNoApplicablePrice } from '@app/pricing-contracts/pricing-decision';
import { DateTime, Effect, Option, Schema, Semaphore } from 'effect';

import { pricingCurrentDecisionPricingOwnerFinalFenceGatewayForScope } from '../integrations/current-pricing-decision-owner-final-fence.ts';
import { currentPricingDecisionWholeEvaluationForScope } from '../integrations/current-pricing-decision-whole-evaluation-adapters.ts';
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
import type {
  CurrentPricingDecisionSubjectAuthorityVerified,
  CurrentPricingDecisionTrustedScope,
} from './current-pricing-decision-subject-authority.service.ts';

type ScopedEvaluation = ReturnType<NonNullable<CurrentPricingDecisionEvaluationFactoryService['makeScoped']>>;

const independentAlternatives = { concurrency: 3 } as const;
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

const sameValidity = (
  a: CurrentPricingDecisionSubjectAuthorityVerified,
  b: CurrentPricingDecisionSubjectAuthorityVerified,
) =>
  a.evidence.currentness.validFrom === b.evidence.currentness.validFrom &&
  a.evidence.currentness.validTo === b.evidence.currentness.validTo;

/**
 * CCC is asked about the context, subject, commercial scope and instant, never about the line, and `comparable` has
 * bound every purchase to the same ones. Ask once before any purchase is evaluated; each purchase then passes the
 * ordinary binding checks against that one answer.
 */
const verifyTogether = Effect.fn('Pricing.verifyAlternativesTogether')(function* verifyTogether<Failure>(
  requests: readonly CurrentPricingDecisionRequest[],
  trusted: CurrentPricingDecisionTrustedScope,
  verifyPurchase: (
    request: CurrentPricingDecisionRequest,
  ) => Effect.Effect<CurrentPricingDecisionSubjectAuthorityVerified, Failure>,
) {
  const [reference] = requests;
  if (reference === undefined) {
    return [];
  }
  const verified = yield* verifyPurchase(reference);
  const bindAnswer = (request: CurrentPricingDecisionRequest) =>
    verifyCurrentPricingDecisionSubject(request, trusted, (input) => Effect.succeed({ ...verified, input }));
  return yield* Effect.forEach(requests, bindAnswer, { concurrency: 1 });
});

type PublishedPrice = CurrentPricingDecisionResolvedEvaluation & { readonly fencedFrom: string };

const confirmAtCut = Effect.fn('Pricing.confirmAlternativeAtCut')(function* confirmAtCut(
  { fencedFrom, materialEvidence, projection }: PublishedPrice,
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
    return yield* Effect.fail(unavailable);
  }
  // Only a publication dispatched after all accepted proofs were observed can cover the cut.
  // If a retry advanced the cut, repeat the complete two-phase fence on this exact material.
  if (fencedFrom < cut) {
    const [dispatchedAt, confirmedThrough, returnedAt] = yield* Effect.all(
      [readClock(), confirmThrough(request), readClock()],
      { concurrency: 1 },
    );
    if (confirmedThrough < cut || confirmedThrough < dispatchedAt || confirmedThrough > returnedAt) {
      return yield* Effect.fail(unavailable);
    }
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
      // a fresh assertion on every verification.
      const verifyPurchase = (request: CurrentPricingDecisionRequest) =>
        readModuleOperationRequirement(currentPricingAlternativesRequirements.purchaseContext, scope).pipe(
          Effect.andThen(() => verifyCurrentPricingDecisionSubject(request, trusted, authority.verify)),
        );
      const purchases = yield* verifyTogether(requests.value, trusted, verifyPurchase);
      if (!currentForSameSubject(purchases, scope, yield* readClock())) {
        return incomplete;
      }
      // Both adapters use scoped routines exclusively. Serialize at the statement, not around
      // loadFresh: even one tier lookup can issue two routines, and remote owners need no permit.
      // Waiting is interruptible; an issued statement must settle before the permit is released.
      const lane = yield* Semaphore.make(1);
      const serialized: ScopedTransactionExecutor = {
        ...transaction,
        invoke: (routine, values) => lane.withPermit(Effect.uninterruptible(transaction.invoke(routine, values))),
      };
      const { gateway, source } = yield* Effect.all(
        {
          gateway: pricingOwnerFinalFenceForScope(serialized, scope, compositionRevision),
          source: wholeEvaluationForScope(
            serialized,
            scope,
            compositionRevision,
            currentPricingAlternativesRequirements,
          ),
        },
        { concurrency: 2 },
      );
      const { confirmThrough, prepare } = makeScoped(
        source,
        gateway,
        compositionRevision,
        scope,
        currentPricingAlternativesRequirements,
      );
      const preparePurchase = Effect.fn('Pricing.prepareAlternative')(function* preparePurchase(
        { evidence, input }: CurrentPricingDecisionSubjectAuthorityVerified,
        requestedAt?: string,
      ) {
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
        const { publish } = yield* prepare(input.request, {
          purchaseContextEvidence: evidence,
          requestedAt,
          sellingLegalEntityId: input.scope.sellingLegalEntityId,
          tenantId: scope.tenantId,
        });
        const finish = Effect.gen(function* publishAlternative() {
          const startedAt = yield* readClock();
          if ((validTo !== null && startedAt >= validTo) || (validUntil !== undefined && startedAt >= validUntil)) {
            return yield* Effect.fail(unavailable);
          }
          const { confirmedThrough, result } = yield* publish;
          const returnedAt = yield* readClock();
          const proven = provenWithin(result, dispatchedAt);
          if (proven === undefined || proven < dispatchedAt || proven > returnedAt) {
            return yield* Effect.fail(unavailable);
          }
          if (result.kind === 'PRICE_RESOLVED') {
            if (
              confirmedThrough === undefined ||
              confirmedThrough < startedAt ||
              confirmedThrough < proven ||
              confirmedThrough > returnedAt
            ) {
              return yield* Effect.fail(unavailable);
            }
            return { ...result, fencedFrom: startedAt };
          }
          const { outcome } = result;
          if (outcome.outcome !== 'NO_APPLICABLE_PRICE' || !sameDecision(input.request.decision, outcome.decision)) {
            return yield* Effect.fail(unavailable);
          }
          return { kind: result.kind, outcome } as const;
        });
        return { finish };
      });
      // Overlap first reads so an unpriced selection need not wait for a priced sibling's
      // entire evaluation. Concurrent profile lookups can join the same in-flight question.
      // SQL still has one permit; publication and replay stay bounded to three.
      // One instant requests them all, so owners asked the same about each are asked the same question.
      const requestedAt = yield* readClock();
      const prepared = yield* Effect.forEach(purchases, (purchase) => preparePurchase(purchase, requestedAt), {
        concurrency: 6,
      });
      const results = yield* Effect.forEach(prepared, ({ finish }) => finish, independentAlternatives);
      // A proven absence answers its own purchase and no other; every other non-resolved outcome withholds the set.
      const resolved: [PublishedPrice, CurrentPricingDecisionSubjectAuthorityVerified][] = [];
      const absences: [PricingNoApplicablePrice, CurrentPricingDecisionSubjectAuthorityVerified][] = [];
      for (const [index, result] of results.entries()) {
        const purchase = purchases[index];
        if (purchase === undefined) {
          return unavailable;
        }
        if (result.kind === 'PRICE_RESOLVED') {
          resolved.push([result, purchase]);
        } else {
          absences.push([result.outcome, purchase]);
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
      const beforeReplay = yield* readClock();
      if (
        cut === undefined ||
        !currentForSameSubject(purchases, scope, beforeReplay) ||
        !comparable(requests.value, beforeReplay)
      ) {
        return unavailable;
      }
      // An absence proven before the cut is proven again after it, on unchanged material: a price that started, or any
      // changed material, leaves no answer rather than a stale absence.
      const confirmAbsence = Effect.fnUntraced(function* confirmAbsence([
        outcome,
        purchase,
      ]: (typeof absences)[number]) {
        const [choice] = purchase.input.request.decision.lines;
        let confirmed = outcome;
        if ((provenAt(outcome) ?? '') < cut) {
          const again = yield* preparePurchase(purchase).pipe(Effect.flatMap(({ finish }) => finish));
          if (again.kind === 'PRICE_RESOLVED' || absenceMaterial(again.outcome) !== absenceMaterial(outcome)) {
            return yield* Effect.fail(unavailable);
          }
          confirmed = again.outcome;
        }
        const observedAt = provenAt(confirmed);
        if (choice === undefined || observedAt === undefined || observedAt < cut) {
          return yield* Effect.fail(unavailable);
        }
        const boundaries = [
          purchase.evidence.currentness.validTo,
          catalogBoundary(choice),
          ...absenceBoundaries(outcome),
          ...absenceBoundaries(confirmed),
        ].flatMap((instant) => (instant === null || instant === undefined ? [] : [canonicalInstant(instant)]));
        if (!boundaries.every((instant) => instant !== undefined)) {
          return yield* Effect.fail(unavailable);
        }
        const [nextApplicabilityBoundary] = boundaries.toSorted();
        const absent = { observedAt, occurrenceId: choice.occurrenceId };
        return nextApplicabilityBoundary === undefined ? absent : { ...absent, nextApplicabilityBoundary };
      });
      // All replays depend on the same cut, not on each other. Let an early absence use a freed
      // slot instead of waiting for the slowest price fence. SQL still has one permit.
      const replayed = yield* Effect.all(
        [
          ...resolved.map(([result, purchase]) =>
            confirmAtCut(result, purchase, confirmThrough, cut, readClock).pipe(Effect.map((price) => ({ price }))),
          ),
          ...absences.map((entry) => confirmAbsence(entry).pipe(Effect.map((absent) => ({ absent })))),
        ],
        independentAlternatives,
      );
      const prices = replayed.flatMap((answer) => ('price' in answer ? [answer.price] : []));
      const noApplicablePrice = replayed.flatMap((answer) => ('absent' in answer ? [answer.absent] : []));
      // Unlike a price fence, an exact absence does not confirm CCC rights. The verified subject, trusted principal and
      // comparable decisions bind every CCC input, and all purchases carry one CCC answer: confirm it once for them all.
      const confirmSubject = Effect.fn('Pricing.confirmAbsentPurchaseSubject')(function* confirmSubject([
        ,
        purchase,
      ]: (typeof absences)[number]) {
        const dispatchedAt = yield* readClock();
        const fresh = yield* verifyPurchase(purchase.input.request);
        const returnedAt = yield* readClock();
        if (
          fresh.evidence.currentness.observedAt < dispatchedAt ||
          !sameValidity(purchase, fresh) ||
          !currentForSameSubject([purchase, fresh], scope, returnedAt)
        ) {
          return yield* Effect.fail(unavailable);
        }
        return fresh;
      });
      yield* Effect.forEach(absences.slice(0, 1), confirmSubject, { concurrency: 1, discard: true });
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
  currentPricingDecisionWholeEvaluationForScope,
  pricingCurrentDecisionPricingOwnerFinalFenceGatewayForScope,
);
