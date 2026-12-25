import {
  PricingCurrentMarketEvidenceRequestSchema,
  PricingCurrentMarketEvidenceResponseSchema,
} from '@app/commerce-market-catalog/api/pricing-current-market-evidence';
import type { PricingCurrentMarketEvidenceRequest } from '@app/commerce-market-catalog/api/pricing-current-market-evidence';
import type { PricingPurposeEquivalenceRequest } from '@app/catalog/api/pricing-purpose-equivalence';
import {
  CustomerPriceGroupResolutionResponseSchema,
  customerPriceGroupResolutionPredicateRef,
} from '@app/commerce-customer-context/api/customer-price-group-resolution';
import type { CustomerPriceGroupResolutionRequest } from '@app/commerce-customer-context/api/customer-price-group-resolution';
import {
  PricingPurchaseContextVerificationEvidenceSchema,
  PricingPurchaseContextVerificationResponseSchema,
} from '@app/commerce-customer-context/api/pricing-purchase-context-verification';
import type { PricingPurchaseContextVerificationRequest } from '@app/commerce-customer-context/api/pricing-purchase-context-verification';
import { ONTOS_SHELL_CONTRIBUTION_ABI, makeActiveApplicationCompositionService } from '@app/core-runtime';
import { makePublishedApplicationCompositionSnapshotFixture } from '@app/core-runtime/testing/module-contract';
import { PrincipalIdSchema } from '@app/core-runtime/auth/external-identity-contracts';
import { CurrentPricingDecisionRequestSchema } from '@app/pricing-contracts/current-pricing-decision';
import { PRICING_CZK_PUBLICATION_PROFILE_VERSION } from '@app/pricing-contracts/domain/exact-decimal';
import type { PricingMaterialEvidenceFenceSource } from '@app/pricing-contracts/domain/material-evidence';
import { DateTime, Effect, Redacted, Schema } from 'effect';
import { TestClock } from 'effect/testing';
import { assert, expect, it } from 'effect-rstest';

import { makeCurrentPricingDecisionExternalOwnerEvidenceLivePort } from '../../src/integrations/current-pricing-decision-external-owner-evidence-live.ts';
import {
  makePricingCurrentDecisionCatalogOwnerFinalFenceGateway,
  makePricingCurrentDecisionCustomerContextOwnerFinalFenceGateway,
  makePricingCurrentDecisionMarketOwnerFinalFenceGateway,
} from '../../src/integrations/current-pricing-decision-owner-final-fence.ts';
import { makePricingMaterialEvidenceOwnerFinalFenceFromGateways } from '../../src/integrations/material-evidence-owner-final-fence.ts';
import type { PricingOwnerMaterialEvidenceFenceGateway } from '../../src/integrations/material-evidence-owner-final-fence.ts';
import type { OwnerGatewayConnectionInput } from '../../src/integrations/owner-gateway-connection.ts';
import { openFenceOwnerReads } from '../../src/integrations/shared-owner-read.ts';
import { calculatePricingCommercialTotals } from '../../src/services/commercial-totals.service.ts';
import { makePricingExternalOwnerEvidenceValidationService } from '../../src/services/external-owner-evidence-validation.service.ts';
import { publishPricingLineValues } from '../../src/services/line-value-publication.service.ts';
import type { PricingMaterialEvidenceFenceExpectation } from '../../src/services/material-evidence-final-validation.service.ts';
import { testCompositionRevision, verifiedTestScope } from '../support/owner-gateway-connection.fixture.ts';
import { candidateRef, makeIssue779PreRoundScenario } from './support/issue-779-line-value.fixture.ts';
import { makeIssue788Attempt, makeIssue788MaterialEvidence } from './support/issue-788-confirmation.fixture.ts';
import { unitPriceFixtureEffectiveAt, unitPriceFixtureTenantId } from './support/unit-price-calculation.fixture.ts';

const sellingLegalEntityId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const principalId = Schema.decodeSync(PrincipalIdSchema)('77777777-7777-4777-8777-777777777777');
const scope = verifiedTestScope({
  correlationId: 'alternatives:owner-calls',
  legalEntityId: sellingLegalEntityId,
  principalId,
  tenantId: unitPriceFixtureTenantId,
});
const start = DateTime.makeUnsafe(unitPriceFixtureEffectiveAt).pipe(DateTime.toEpochMillis);
const validThrough = '2026-10-01T00:00:00.000Z';

/** One priced alternative with the exact owner material its evidence is asked about. */
const alternative = Effect.fn('test.pricedAlternative')(function* alternative(occurrenceId: string) {
  const { fixture, preRound } = yield* makeIssue779PreRoundScenario({ occurrenceId });
  const { quantityBasis } = fixture.unitPrice.input;
  assert(quantityBasis.outcome === 'NO_CONVERSION_REQUIRED');
  const input = {
    candidateRef,
    decision: preRound.decision,
    // Promotion is not installed here, so its owner has nothing to be asked.
    preRound: {
      ...preRound,
      rawComposition: { ...preRound.rawComposition, promotionComposition: { kind: 'PROMOTION_NOT_SELECTED' as const } },
    },
  };
  const published = yield* publishPricingLineValues({
    ...input,
    preRound,
    publicationProfileVersion: PRICING_CZK_PUBLICATION_PROFILE_VERSION,
  });
  assert(published.outcome === 'LINE_VALUES_PUBLISHED');
  const total = yield* calculatePricingCommercialTotals({
    ...input,
    preRound,
    publishedLines: published.publishedLines,
  });
  assert(total.outcome === 'COMMERCIAL_TOTAL_READY');
  const commercialTotal = { ...total, sourceEvidence: { ...total.sourceEvidence, preRound: input.preRound } };
  const { decision } = commercialTotal;
  const { purchasingContext } = decision;
  const purchaseContextEvidence = yield* Schema.decodeUnknownEffect(PricingPurchaseContextVerificationEvidenceSchema)({
    currentness: {
      evaluatedAt: decision.operationTime,
      observedAt: decision.operationTime,
      validFrom: decision.operationTime,
      validTo: null,
    },
    ownerRef: purchasingContext.contextRef,
    ownerRevisionRef: purchasingContext.contextRevision,
    subjectAuthority: {
      actorPrincipalId: principalId,
      kind: 'PROFILE',
      partyAuthorityRef: 'party-authority:owner-calls',
      partyAuthorityRevisionRef: 'party-authority-revision:owner-calls',
      subject: purchasingContext.subject,
      subjectAuthorityRef: 'subject-authority:owner-calls',
      subjectAuthorityRevisionRef: 'subject-authority-revision:owner-calls',
    },
    verificationRef: 'purchase-context-verification:owner-calls',
    verifiedScope: {
      channelId: decision.commercialScope.channelId,
      legalEntityId: sellingLegalEntityId,
      marketId: decision.commercialScope.marketId,
      tenantId: decision.tenantId,
    },
  });
  const attempt = makeIssue788Attempt(total, makeIssue788MaterialEvidence(total));
  return {
    compatibility: quantityBasis.evidence,
    input: {
      attempt: { ...attempt, snapshot: { ...attempt.snapshot, decision, requestedAt: decision.operationTime } },
      commercialTotal,
      purchaseContextEvidence,
      request: yield* Schema.decodeEffect(CurrentPricingDecisionRequestSchema)({
        decision,
        subject: purchasingContext.subject,
      }),
    },
  };
});
type Alternative = Effect.Success<ReturnType<typeof alternative>>;

const instantNow = DateTime.now.pipe(Effect.map(DateTime.formatIso));

/** Owners that answer their published contracts and count what they are asked. */
const countingOwners = (alternatives: readonly Alternative[]) => {
  const [first] = alternatives;
  assert(first !== undefined);
  const calls: string[] = [];
  let credentials = 0;
  const acquire = (_input: OwnerGatewayConnectionInput) =>
    Effect.yieldNow.pipe(
      Effect.map(() => {
        credentials += 1;
        return { baseUrl: new URL('https://owner.example.test/'), credential: Redacted.make(`grant-${credentials}`) };
      }),
    );
  const { path } =
    first.input.commercialTotal.sourceEvidence.preRound.rawComposition.lines[0]?.unitPriceCalculation.input
      .exactPrice ?? assert.fail('The fixture prices one line');
  const assignment = 'interpretation' in path.resolutionInput ? path.resolutionInput.interpretation : undefined;
  assert(assignment !== undefined && 'assignmentResolution' in assignment);

  const equivalence = (request: PricingPurposeEquivalenceRequest) =>
    Effect.sync(() => {
      calls.push('equivalence');
      const [member] = request.members;
      assert(member !== undefined);
      const { handoff, occurrenceId } = member;
      const { effectiveAt } = request;
      const generation = 'catalog:owner-calls:generation';
      const predicateRef = `catalog:owner-calls:equivalence:${occurrenceId}`;
      const target = {
        quantityBasis: handoff.quantityBasis,
        requestedQuantity: handoff.quantity.requested,
        selection: handoff.selection,
      };
      return {
        assessments: [
          { handoff, role: 'ANCHOR' },
          { handoff, occurrenceId, role: 'MEMBER' },
        ],
        currentness: { effectiveAt, observedAt: effectiveAt, status: 'CURRENT', validThrough },
        currentnessEvidence: {
          effectiveAt,
          generation,
          observedAt: effectiveAt,
          predicateRef,
          revalidatedAt: effectiveAt,
          validThrough,
          verificationMode: 'OWNER_CURRENT_QUANTITY_REVALIDATED',
        },
        evidence: {
          anchorSelection: handoff.selection,
          assessmentId: `catalog:owner-calls:assessment:${occurrenceId}`,
          effectiveAt,
          members: [{ occurrenceId, selection: handoff.selection }],
          observedAt: effectiveAt,
          ownerModuleId: 'commerce.catalog',
          ownerRevision: 'catalog:owner-calls:revision',
          purpose: 'PRICING',
          status: 'CONFIRMED',
          validThrough,
        },
        generation,
        outcome: 'CATALOG_EQUIVALENCE_CONFIRMED',
        verificationReceipt: {
          generation,
          issuedAt: effectiveAt,
          ownerModuleId: 'commerce.catalog',
          ownerRevision: 'catalog:owner-calls:revision',
          predicate: { anchor: target, effectiveAt, members: [{ ...target, occurrenceId }], purpose: 'PRICING' },
          predicateRef,
          verificationRef: `catalog:owner-calls:verification:${occurrenceId}`,
        },
      };
    });
  const quantity = () =>
    Effect.sync(() => {
      calls.push('quantity');
      return first.compatibility;
    });
  const market = (request: PricingCurrentMarketEvidenceRequest) =>
    Effect.gen(function* answerMarket() {
      calls.push('market');
      const encoded = yield* Schema.encodeEffect(PricingCurrentMarketEvidenceRequestSchema)(request);
      const { channel, marketRef, sellingLegalEntityRef } = encoded.commercialScope;
      const answer = {
        market: {
          channels: [channel],
          definitionRevisionRef: {
            ...marketRef,
            resourceId: 'market-definition:owner-calls',
            resourceType: 'commerce.market-catalog.market-definition-revision',
          },
          effectivePeriod: { startsAt: encoded.effectiveAt },
          jurisdictions: [{ code: 'CZ', kind: 'COUNTRY' }],
          lifecycle: 'ACTIVE',
          marketCode: 'CZ',
          marketRef,
          purpose: 'Owner call accounting',
          revision: 1,
          sellingLegalEntityRef,
          supportedLocales: ['cs-CZ'],
        },
        outcome: 'PRICING_MARKET_SOURCE_PRESENT',
        receipt: {
          authority: {
            generation: 1,
            observedAt: yield* instantNow,
            ownerRootRef: 'market-root:owner-calls',
            ownerSetRevisionRef: 'market-set:owner-calls',
            predicateRef: 'market-predicate:owner-calls',
            verificationRef: 'market-proof:owner-calls',
          },
          currentFacts: [
            {
              effectivePeriod: { startsAt: encoded.effectiveAt },
              factRef: marketRef.resourceId,
              factRevisionRef: 'market-definition:owner-calls',
              verificationRef: 'market-fact:owner-calls',
            },
          ],
          state: 'PRESENT',
        },
        request: encoded,
      };
      const response = yield* Schema.decodeUnknownEffect(PricingCurrentMarketEvidenceResponseSchema)(
        encoded.verifyThrough === undefined ? answer : { ...answer, verifiedThrough: encoded.verifyThrough },
      );
      return yield* Schema.encodeEffect(PricingCurrentMarketEvidenceResponseSchema)(response);
    }).pipe(Effect.orDie);
  const priceGroup = (request: CustomerPriceGroupResolutionRequest) =>
    Effect.gen(function* answerPriceGroup() {
      calls.push('price-group');
      const observedAt = yield* instantNow;
      const generation = 'price-group:owner-calls:generation';
      const predicateRef = customerPriceGroupResolutionPredicateRef(request.profile, request.effectiveAt);
      return yield* Schema.decodeUnknownEffect(CustomerPriceGroupResolutionResponseSchema)({
        completenessEvidence: {
          observedAt,
          ownerRevision: generation,
          scope: { kind: 'EXACT_PREDICATE', predicateRef },
        },
        currentnessEvidence: {
          evaluatedAt: request.effectiveAt,
          generation,
          observedAt,
          ownerRevision: generation,
          predicateRef,
          revalidatedAt: observedAt,
          verificationMode: 'OWNER_CURRENT_SET_REVALIDATED',
        },
        effectiveAt: request.effectiveAt,
        generation,
        observedAt,
        profile: request.profile,
        resolution: assignment.assignmentResolution,
        verificationReceipt: {
          generation,
          issuedAt: observedAt,
          ownerModuleId: 'commerce.customer-context',
          ownerRevision: generation,
          predicateRef,
          verificationRef: 'price-group:owner-calls:verification',
        },
      });
    }).pipe(Effect.orDie);
  const purchaseContext = (request: PricingPurchaseContextVerificationRequest) =>
    Effect.suspend(() => {
      calls.push('purchase-context');
      return Schema.decodeUnknownEffect(PricingPurchaseContextVerificationResponseSchema)({
        evidence: {
          ...first.input.purchaseContextEvidence,
          currentness: { ...first.input.purchaseContextEvidence.currentness, evaluatedAt: request.operationTime },
        },
        outcome: 'PURCHASE_CONTEXT_VERIFIED',
        request,
      }).pipe(Effect.orDie);
    });
  return {
    acquire,
    /** What was asked since the last count, by question, and the credentials it took. */
    asked: () => {
      const counted = {
        credentials,
        equivalence: calls.filter((call) => call === 'equivalence').length,
        market: calls.filter((call) => call === 'market').length,
        priceGroup: calls.filter((call) => call === 'price-group').length,
        purchaseContext: calls.filter((call) => call === 'purchase-context').length,
        quantity: calls.filter((call) => call === 'quantity').length,
      };
      calls.length = 0;
      credentials = 0;
      return counted;
    },
    equivalence,
    market,
    priceGroup,
    purchaseContext,
    quantity,
  };
};
type Owners = ReturnType<typeof countingOwners>;

const shell = { appId: 'shell-super-app', buildMarker: 'shell-build-1' } as const;
/** The active composition of this Read; Promotion is not installed in it. */
const composition = makePublishedApplicationCompositionSnapshotFixture({
  contractInputs: [],
  publishedShellRuntime: {
    document: Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))({
      contributionAbi: ONTOS_SHELL_CONTRIBUTION_ABI,
      coreCapabilities: [],
      deployment: shell,
      schemaVersion: '2',
    }),
    receiverDeployment: shell,
  },
  validityMs: 60_000,
});
type Composition = Effect.Success<typeof composition>;

const evidencePort = (owners: Owners, snapshot: Composition) =>
  makeCurrentPricingDecisionExternalOwnerEvidenceLivePort(
    {
      compositionRevision: snapshot.composition.revision,
      legalEntityId: sellingLegalEntityId,
      requestCorrelation: scope.correlationId,
      scope,
      tenantId: scope.tenantId,
    },
    {
      applicationComposition: makeActiveApplicationCompositionService(Effect.succeed(snapshot)),
      catalog: { acquire: owners.acquire, execute: owners.equivalence, executeCompatibility: owners.quantity },
      customerContext: { acquire: owners.acquire, execute: owners.priceGroup },
      market: { acquire: owners.acquire, execute: owners.market },
      promotionReplay: () => () => Effect.die('Promotion is not installed'),
      validation: makePricingExternalOwnerEvidenceValidationService(),
    },
  );

const noOwner: PricingOwnerMaterialEvidenceFenceGateway = {
  confirmObservedGenerationsThrough: ({ through }) => Effect.succeed({ confirmations: [], verifiedThrough: through }),
  verifyOpaqueProofsAgainstCurrentState: () =>
    instantNow.pipe(Effect.map((completedAt) => ({ completedAt, observations: [] }))),
};

const expectationOf = (source: PricingMaterialEvidenceFenceSource): PricingMaterialEvidenceFenceExpectation[] => {
  if (!('sourceEvidence' in source)) {
    return [];
  }
  const { sourceEvidence } = source;
  const { completeness, request } = sourceEvidence;
  return [
    {
      currentFacts:
        'currentFacts' in sourceEvidence
          ? sourceEvidence.currentFacts.map(({ factRef, factRevisionRef, verification }) => ({
              factRef,
              factRevisionRef,
              verificationRef: verification.verificationRef,
            }))
          : [],
      evidenceObservedAt: completeness.temporal.observedAt,
      evidenceVerificationRef: completeness.verification.verificationRef,
      family: request.family,
      ownerModuleId: request.ownerScope.ownerModuleId,
      ownerRootRef: request.ownerScope.ownerRootRef,
      ownerSetRevisionRef: completeness.ownerSetRevisionRef,
      predicateRef: request.ownerScope.predicateRef,
      tenantId: request.ownerScope.tenantId,
    },
  ];
};

/** Evidence and both fence phases of every alternative, asked together or, as before, each for itself. */
const evaluate = Effect.fn('test.evaluateOwnerCalls')(function* evaluate(
  alternatives: readonly Alternative[],
  together: boolean,
) {
  const owners = countingOwners(alternatives);
  const snapshot = yield* composition;
  const port = evidencePort(owners, snapshot);
  const evidence = yield* Effect.forEach(
    alternatives,
    ({ input }) => (together ? port : evidencePort(owners, snapshot)).loadFresh(input),
    { concurrency: 3 },
  );
  const evidenceCalls = owners.asked();
  let phases = 0;
  const makeFence = () =>
    makePricingMaterialEvidenceOwnerFinalFenceFromGateways(
      {
        'commerce.catalog': makePricingCurrentDecisionCatalogOwnerFinalFenceGateway(owners),
        'commerce.customer-context': makePricingCurrentDecisionCustomerContextOwnerFinalFenceGateway({
          acquire: owners.acquire,
          execute: owners.priceGroup,
          executePurchaseContext: owners.purchaseContext,
        }),
        'commerce.market-catalog': makePricingCurrentDecisionMarketOwnerFinalFenceGateway({
          acquire: owners.acquire,
          execute: owners.market,
        }),
        'commerce.pricing': noOwner,
        'commerce.promotion': {
          ...noOwner,
          confirmObservedGenerationsThrough: (request) => {
            phases += 1;
            return noOwner.confirmObservedGenerationsThrough(request);
          },
        },
      },
      testCompositionRevision,
    );
  const fence = makeFence();
  const fenced = yield* Effect.forEach(
    evidence,
    ({ fenceSources, retained }) =>
      (together ? fence : makeFence()).verifyImmediatelyBeforePublication({
        candidateRef,
        scope,
        sources: fenceSources.flatMap(expectationOf),
        verificationRequest: {
          candidateRef,
          decision: retained.decision,
          effectiveAt: retained.decision.operationTime,
          evaluatedAt: retained.validatedAt,
          requestedAt: retained.requestedAt,
          sources: fenceSources,
          subject: retained.subject,
        },
      }),
    { concurrency: 3 },
  );
  expect(phases).toBe(alternatives.length);
  return { answers: { evidence, fenced }, evidenceCalls, fenceCalls: owners.asked() };
});

const total = ({ equivalence, market, priceGroup, purchaseContext, quantity }: ReturnType<Owners['asked']>) =>
  equivalence + market + priceGroup + purchaseContext + quantity;

it.effect('asks each owner question no Variant changes once per phase for three alternatives, with equal answers', () =>
  Effect.gen(function* countsOwnerCalls() {
    yield* TestClock.setTime(start);
    const alternatives = [yield* alternative('A'), yield* alternative('B'), yield* alternative('C')];
    const separate = yield* evaluate(alternatives, false);
    const together = yield* evaluate(alternatives, true);
    expect(together.answers).toEqual(separate.answers);

    expect(separate.evidenceCalls).toEqual({
      credentials: 12,
      equivalence: 3,
      market: 3,
      priceGroup: 3,
      purchaseContext: 0,
      quantity: 3,
    });
    expect(together.evidenceCalls).toEqual({
      credentials: 8,
      equivalence: 3,
      market: 1,
      priceGroup: 1,
      purchaseContext: 0,
      quantity: 3,
    });
    // Both phases are asked in full: every shared question is put once in each.
    expect(separate.fenceCalls).toEqual({
      credentials: 30,
      equivalence: 6,
      market: 6,
      priceGroup: 6,
      purchaseContext: 6,
      quantity: 6,
    });
    expect(together.fenceCalls).toEqual({
      credentials: 18,
      equivalence: 6,
      market: 2,
      priceGroup: 2,
      purchaseContext: 2,
      quantity: 6,
    });
    expect([separate, together].map((run) => total(run.evidenceCalls) + total(run.fenceCalls))).toEqual([42, 26]);
  }),
);

it.effect('confirms the Market of each alternative through its own cut when the cuts differ', () =>
  Effect.gen(function* separateCuts() {
    yield* TestClock.setTime(start);
    const alternatives = [yield* alternative('A'), yield* alternative('B')];
    const owners = countingOwners(alternatives);
    const port = evidencePort(owners, yield* composition);
    const evidence = yield* Effect.forEach(alternatives, ({ input }) => port.loadFresh(input), { concurrency: 2 });
    owners.asked();
    yield* TestClock.setTime(start + 10);
    const market = makePricingCurrentDecisionMarketOwnerFinalFenceGateway({
      acquire: owners.acquire,
      execute: owners.market,
    });
    const ownerReads = openFenceOwnerReads();
    const confirm = (throughs: readonly number[]) =>
      Effect.forEach(
        throughs,
        (after, index) => {
          const typedSources = (evidence[index]?.fenceSources ?? []).filter(
            ({ verificationMaterial }) => verificationMaterial.kind === 'MARKET_CONTEXT_AUTHORITY',
          );
          return market.confirmObservedGenerationsThrough({
            candidateRef,
            compositionRevision: testCompositionRevision,
            observations: typedSources.flatMap(expectationOf).map((expected) => ({
              currentFacts: expected.currentFacts,
              currentInvalidationGenerationRef: '1',
              currentOwnerSetRevisionRef: expected.ownerSetRevisionRef,
              evidenceInvalidationGenerationRef: '1',
              evidenceVerificationRef: expected.evidenceVerificationRef,
              family: expected.family,
              observedAt: expected.evidenceObservedAt,
              ownerModuleId: expected.ownerModuleId,
              ownerRootRef: expected.ownerRootRef,
              predicateRef: expected.predicateRef,
              tenantId: expected.tenantId,
            })),
            ownerReads,
            scope,
            through: DateTime.formatIso(DateTime.makeUnsafe(start + after)),
            typedSources,
          });
        },
        { concurrency: 2 },
      );
    yield* confirm([5, 6]);
    expect(owners.asked().market).toBe(2);
    yield* confirm([6, 6]);
    expect(owners.asked().market).toBe(1);
  }),
);
