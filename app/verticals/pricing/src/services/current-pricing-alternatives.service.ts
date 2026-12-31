import { PricingPurchaseContextVerificationEvidenceSchema } from '@app/commerce-customer-context/api/pricing-purchase-context-verification';
import { readModuleOperationRequirement, readVerifiedGatewayCompositionRevision, trustedNow } from '@app/core-runtime';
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
import { DateTime, Effect, Option, Schema, Semaphore } from 'effect';

import { parallelAlternativePreparations } from '../integrations/current-pricing-decision-owner-state.ts';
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

/** The last of these instants; none when one of them is missing or no instant. */
const lastInstant = (instants: readonly (string | undefined)[]) => {
  const canonical = instants.map((instant) => (instant === undefined ? undefined : canonicalInstant(instant)));
  return canonical.every((instant) => instant !== undefined) ? canonical.toSorted().at(-1) : undefined;
};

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

/**
 * The database clock of one Read, refused once it runs backwards. Purchases ask it side by side and their answers may
 * arrive in any order, so an instant is held only against those already known when it was asked for.
 */
export const guardedClock = (initial: string) => {
  let latest = initial;
  return () =>
    Effect.gen(function* monotonicObservation() {
      const known = latest;
      const asked = yield* Effect.option(trustedNow);
      if (Option.isNone(asked)) {
        return yield* Effect.fail(unavailable);
      }
      const now = DateTime.formatIso(asked.value);
      if (now < known) {
        return yield* Effect.fail(unavailable);
      }
      latest = now < latest ? latest : now;
      return now;
    });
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

/** An absence as first proven, and as proven last. */
interface ProvenAbsence {
  readonly confirmed: PricingNoApplicablePrice;
  readonly outcome: PricingNoApplicablePrice;
  readonly purchase: CurrentPricingDecisionSubjectAuthorityVerified;
}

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

const verifyPurchasesForRead = Effect.fn('Pricing.verifyPurchasesForRead')(function* verifyPurchasesForRead(
  scope: OperationalScope,
  trusted: CurrentPricingDecisionTrustedScope,
  compositionRevision: string,
  readClock: () => Effect.Effect<string, typeof unavailable>,
) {
  const authority = currentPricingDecisionCustomerContextSubjectAuthorityForIssuer(
    yield* CurrentPricingDecisionCustomerContextGatewayIssuer,
    scope.correlationId,
    compositionRevision,
  );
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
    const started = yield* Effect.option(trustedNow);
    if (Option.isNone(started)) {
      return unavailable;
    }
    const startedAt = DateTime.formatIso(started.value);
    const readClock = guardedClock(startedAt);
    const requests = decodePurchases(inputRequests);
    if (Option.isNone(requests) || !comparable(requests.value, startedAt)) {
      return incomplete;
    }
    const { makeScoped } = yield* CurrentPricingDecisionEvaluationFactory;
    if (makeScoped === undefined) {
      return unavailable;
    }
    const trusted = yield* resolveCurrentPricingDecisionTrustedScope(scope);
    const verifyPurchase = yield* verifyPurchasesForRead(scope, trusted, compositionRevision, readClock);
    const purchases = yield* verifyTogether(requests.value, trusted, verifyPurchase);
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

/** Each choice keeps its own complete attempt and retries. Only short Pricing reads hold a connection. */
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
      // Share a single SQL lane across evaluation and replay. Waiting is interruptible; an issued
      // owner transaction must settle before the next one starts. Remote calls never hold the lane.
      const lane = yield* Semaphore.make(1);
      const serialized: ReadOwnerTransaction = (read) => lane.withPermit(Effect.uninterruptible(transaction(read)));
      const source = yield* wholeEvaluationPerRead(
        serialized,
        scope,
        compositionRevision,
        currentPricingAlternativesRequirements,
      );
      const gateway = pricingOwnerFinalFencePerRead(serialized, scope, compositionRevision);
      const { confirmThrough, prepare } = makeScoped(
        source,
        gateway,
        compositionRevision,
        scope,
        currentPricingAlternativesRequirements,
      );
      const preparePurchase = Effect.fn('Pricing.prepareAlternative')(function* preparePurchase(
        purchase: CurrentPricingDecisionSubjectAuthorityVerified,
        requestedAt?: string,
      ) {
        const { evidence, input } = purchase;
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
        const { proven, publish } = yield* prepare(input.request, {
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
          const provenIn = provenWithin(result, dispatchedAt);
          if (provenIn === undefined || provenIn < dispatchedAt || provenIn > returnedAt) {
            return yield* Effect.fail(unavailable);
          }
          if (result.kind === 'PRICE_RESOLVED') {
            if (
              confirmedThrough === undefined ||
              confirmedThrough < startedAt ||
              confirmedThrough < provenIn ||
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
        return { finish, proven, purchase };
      });
      // Overlap first reads so an unpriced selection need not wait for a priced sibling's
      // entire evaluation. Concurrent profile lookups can join the same in-flight question.
      // SQL still has one permit; publication and replay stay bounded to three, prices and absences each.
      // One instant requests them all, so owners asked the same about each are asked the same question.
      const requestedAt = yield* readClock();
      const attempts = yield* Effect.forEach(purchases, (purchase) => preparePurchase(purchase, requestedAt), {
        concurrency: parallelAlternativePreparations,
      });
      // An absence is proven again on unchanged material: a price that started, or any changed material, leaves no
      // answer rather than a stale absence.
      const proveAgainFrom = Effect.fnUntraced(function* proveAgainFrom(absence: ProvenAbsence, from: string) {
        if ((provenAt(absence.confirmed) ?? '') >= from) {
          return absence;
        }
        const again = yield* preparePurchase(absence.purchase).pipe(Effect.flatMap(({ finish }) => finish));
        if (again.kind === 'PRICE_RESOLVED' || absenceMaterial(again.outcome) !== absenceMaterial(absence.outcome)) {
          return yield* Effect.fail(unavailable);
        }
        return { ...absence, confirmed: again.outcome };
      });
      // Unlike a price fence, an exact absence does not confirm CCC rights. The verified subject, trusted principal and
      // comparable decisions bind every CCC input, and all purchases carry one CCC answer: confirm it once for them
      // all, after the last of them is proven.
      const confirmSubject = Effect.fn('Pricing.confirmAbsentPurchaseSubject')(function* confirmSubject({
        purchase,
      }: ProvenAbsence) {
        const trusted = yield* resolveCurrentPricingDecisionTrustedScope(scope);
        const verifyPurchase = yield* verifyPurchasesForRead(scope, trusted, compositionRevision, readClock);
        const fresh = yield* verifyPurchase(purchase.input.request);
        if (!sameValidity(purchase, fresh) || !currentForSameSubject([purchase, fresh], scope, yield* readClock())) {
          return yield* Effect.fail(unavailable);
        }
        return fresh;
      });
      // Every original generation, and every absence, must survive at least through the last proof, not just its own
      // earlier fence: one answer is one instant. When every first attempt proved something, that instant is known
      // before any price is fenced, so the absences are proven from it while the prices are. A repeated attempt may
      // still move it; what was proven before the moved instant is then proven again.
      const foreseen = lastInstant(attempts.map(({ proven }) => Option.getOrUndefined(proven)?.at));
      const provenAbsent = ({ proven }: (typeof attempts)[number]) =>
        Option.exists(proven, ({ kind }) => kind === 'NO_APPLICABLE_PRICE');
      const [absentAhead, others] =
        foreseen === undefined
          ? [[], attempts]
          : [attempts.filter(provenAbsent), attempts.filter((purchase) => !provenAbsent(purchase))];
      const proveAhead = Effect.fnUntraced(function* proveAhead(
        { finish, purchase }: (typeof attempts)[number],
        from: string,
      ) {
        const result = yield* finish;
        if (result.kind === 'PRICE_RESOLVED') {
          return yield* Effect.fail(unavailable);
        }
        return yield* proveAgainFrom({ confirmed: result.outcome, outcome: result.outcome, purchase }, from);
      });
      const ahead = Effect.gen(function* proveAbsencesAhead() {
        const absences = yield* Effect.forEach(
          foreseen === undefined ? [] : absentAhead.map((purchase) => proveAhead(purchase, foreseen)),
          (absence) => absence,
          independentAlternatives,
        );
        yield* Effect.forEach(absences.slice(0, 1), confirmSubject, {
          concurrency: 1,
          discard: true,
        });
        return absences;
      });
      // Each side is bounded to three, so no more are in hand than when the first reads overlap.
      const finished = yield* Effect.all(
        {
          ahead,
          others: Effect.forEach(
            others,
            ({ finish, purchase }) => finish.pipe(Effect.map((result) => ({ purchase, result }))),
            independentAlternatives,
          ),
        },
        { concurrency: 2 },
      );
      // A proven absence answers its own purchase and no other; every other non-resolved outcome withholds the set.
      const resolved: [PublishedPrice, CurrentPricingDecisionSubjectAuthorityVerified][] = [];
      const late: ProvenAbsence[] = [];
      for (const { purchase, result } of finished.others) {
        if (result.kind === 'PRICE_RESOLVED') {
          resolved.push([result, purchase]);
        } else {
          late.push({ confirmed: result.outcome, outcome: result.outcome, purchase });
        }
      }

      const cut = lastInstant([
        ...resolved.map(([{ materialEvidence }]) => materialEvidence.validatedAt),
        ...[...finished.ahead, ...late].map(({ outcome }) => outcome.proof.currentness.verifiedAt),
      ]);
      const beforeReplay = yield* readClock();
      if (
        cut === undefined ||
        !currentForSameSubject(purchases, scope, beforeReplay) ||
        !comparable(
          purchases.map(({ input }) => input.request),
          beforeReplay,
        )
      ) {
        return unavailable;
      }
      const proofs = [...finished.ahead, ...late];
      // The subject confirmed ahead stands only while no absence is proven after that confirmation.
      const confirmedAhead =
        late.length === 0 && finished.ahead.every(({ confirmed }) => (provenAt(confirmed) ?? '') >= cut);
      const absences = purchases.flatMap((purchase) => proofs.filter((absence) => absence.purchase === purchase));
      const confirmAbsence = Effect.fnUntraced(function* confirmAbsence(absence: ProvenAbsence) {
        const { confirmed, outcome, purchase } = yield* proveAgainFrom(absence, cut);
        const [choice] = purchase.input.request.decision.lines;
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
          ...absences.map((absence) => confirmAbsence(absence).pipe(Effect.map((absent) => ({ absent })))),
        ],
        independentAlternatives,
      );
      const prices = replayed.flatMap((answer) => ('price' in answer ? [answer.price] : []));
      const noApplicablePrice = replayed.flatMap((answer) => ('absent' in answer ? [answer.absent] : []));
      if (!confirmedAhead) {
        yield* Effect.forEach(absences.slice(0, 1), confirmSubject, { concurrency: 1, discard: true });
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
