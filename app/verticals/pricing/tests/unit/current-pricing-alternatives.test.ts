import {
  PricingPurchaseContextVerificationRequestSchema,
  PricingPurchaseContextVerificationResponseSchema,
} from '@app/commerce-customer-context/api/pricing-purchase-context-verification';
import {
  buildInstalledModuleCatalog,
  defineTenantModuleEntrypoint,
  projectOntosModuleOperationContracts,
} from '@app/core-runtime';
import type { ScopedTransactionExecutor } from '@app/core-runtime';
import { makeModuleContractFixture } from '@app/core-runtime/testing/module-contract';
import { installOperationalScope } from '@app/core-runtime/testing/actions';
import { scriptedPgClientLayer, testSqlConnection } from '@app/core-runtime/testing/scripted-pg-client';
import {
  CurrentPricingAlternativesResponseSchema,
  currentPricingAlternativesOperation,
} from '@app/pricing-contracts/current-pricing-alternatives';
import { CurrentPricingDecisionRequestSchema } from '@app/pricing-contracts/current-pricing-decision';
import { PRICING_CZK_PUBLICATION_PROFILE_VERSION } from '@app/pricing-contracts/domain/exact-decimal';
import { PricingCustomerContextPurchaseFenceSourceSchema } from '@app/pricing-contracts/domain/material-evidence';
import { sumQuantityTierNormalizedQuantities } from '@app/pricing-contracts/domain/quantity-tier-aggregation';
import { PricingSourceEvidenceVerifiedPresentSchema } from '@app/pricing-contracts/domain/source-revision-evidence';
import { PricingLineSchema } from '@app/pricing-contracts/pricing-decision';
import type { PricingLine } from '@app/pricing-contracts/pricing-decision';
import { NodeCrypto } from '@effect/platform-node';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { DateTime, Deferred, Effect, Layer, Redacted, Schema } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { Reactivity } from 'effect/reactivity';
import { TestClock } from 'effect/testing';
import { assert, expect, it } from 'effect-rstest';

import { withModuleOperationExecution } from '../../../../packages/core-runtime/src/modules/module-operation-execution.ts';
import {
  currentPricingAlternativesAnswer,
  currentPricingAlternativesRead,
} from '../../src/api/current-pricing-alternatives.read.ts';
import { currentPricingDecisionRead } from '../../src/api/current-pricing-decision.read.ts';
import { pricingManifest } from '../../vertical.manifest.ts';
import { pricingRegistration } from '../../vertical.registration.ts';
import {
  CurrentPricingDecisionCustomerContextGatewayIssuer,
  CurrentPricingDecisionSubjectAuthority,
} from '../../src/services/current-pricing-decision-subject-authority.service.ts';
import {
  makeCurrentPricingDecisionAttemptSource,
  makeCurrentPricingDecisionWholeComposition,
} from '../../src/integrations/current-pricing-decision-whole-evaluation-adapters.ts';
import { currentPricingDecisionCustomerContextSubjectAuthorityForIssuer } from '../../src/integrations/customer-context-subject-authority.ts';
import { pricingCurrentDecisionPricingOwnerFinalFenceGatewayForScope } from '../../src/integrations/current-pricing-decision-owner-final-fence.ts';
import {
  PricingCatalogMaterialEvidenceFenceGateway,
  PricingCustomerContextMaterialEvidenceFenceGateway,
  PricingMarketMaterialEvidenceFenceGateway,
  PricingPromotionMaterialEvidenceFenceGateway,
  pricingOrdinaryCurrentPublicationLive,
} from '../../src/integrations/material-evidence-owner-final-fence.ts';
import { currentPricingAlternativesRequirements } from '../../src/integrations/pricing-operation-requirements.ts';
import {
  makeCurrentPricingAlternativesEvaluator,
  evaluateCurrentPricingAlternatives,
} from '../../src/services/current-pricing-alternatives.service.ts';
import {
  CurrentPricingDecisionEvaluationFactory,
  currentPricingDecisionEvaluationFactoryLive,
  makeCurrentPricingDecisionEvaluationFactory,
} from '../../src/services/current-pricing-decision-evaluation.service.ts';
import {
  CurrentPricingDecisionOwnerReadFailure,
  makeCurrentPricingDecisionWholeEvaluationService,
} from '../../src/services/current-pricing-decision-whole-evaluation.service.ts';
import { makeExactPriceResolutionService } from '../../src/services/exact-price-resolution.service.ts';
import { projectPricingCommercialTotal } from '../../src/services/commercial-total-projection.service.ts';
import { calculatePricingCommercialTotals } from '../../src/services/commercial-totals.service.ts';
import { readExactPriceCandidateSetRoutine } from '../../src/services/price-persistence.service.ts';
import { publishPricingLineValues } from '../../src/services/line-value-publication.service.ts';
import { candidateRef, makeIssue779PreRoundScenario } from './support/issue-779-line-value.fixture.ts';
import { makeIssue788MaterialEvidence } from './support/issue-788-confirmation.fixture.ts';
import { makeProvenAbsentOutcome } from './support/proven-absence.fixture.ts';
import { testCompositionRevision, verifiedTestScope } from '../support/owner-gateway-connection.fixture.ts';
import {
  unitPriceCalculationAttempt,
  unitPriceFixtureEffectiveAt,
  unitPriceFixtureTenantId,
} from './support/unit-price-calculation.fixture.ts';

const sellingLegalEntityId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const scope = verifiedTestScope({
  correlationId: 'alternatives:1696',
  legalEntityId: sellingLegalEntityId,
  principalId: '11111111-2222-4333-8444-555555555555',
  tenantId: unitPriceFixtureTenantId,
});
// Use the registered Pricing Read and its own declared contract, not a stand-in requirement checker.
const pricing = makeModuleContractFixture({ appId: 'pricing', moduleId: pricingManifest.module.id });
const operations = projectOntosModuleOperationContracts(pricingManifest);
const customer = makeModuleContractFixture({
  appId: 'commerce-customer-context',
  moduleId: 'commerce.customer-context',
});
const verificationApi = 'commerce.customer-context.api.pricing-purchase-context-verification';
const verificationOperation = 'pricingPurchaseContextVerification.execute';
const catalog = buildInstalledModuleCatalog([
  {
    contract: {
      ...pricing,
      manifest: {
        ...pricing.manifest,
        publicSurface: {
          ...pricing.manifest.publicSurface,
          api: operations.map(({ apiKey, operationKey }) => ({ key: apiKey, operationKeys: [operationKey] })),
          operationContracts: operations,
        },
        requirements: pricingManifest.requirements,
      },
    },
    expectedAppId: pricing.deployment.appId,
  },
  {
    contract: {
      ...customer,
      manifest: {
        ...customer.manifest,
        publicSurface: {
          ...customer.manifest.publicSurface,
          api: [{ key: verificationApi, operationKeys: [verificationOperation] }],
          operationContracts: [
            {
              apiKey: verificationApi,
              entrypoint: defineTenantModuleEntrypoint({
                access: 'read',
                authorization: { kind: 'protected' },
                entrypointKey: verificationApi,
                moduleKey: customer.manifest.module.id,
                role: 'api',
              }),
              operationKey: verificationOperation,
              schemaVersion: '1',
            },
          ],
        },
      },
    },
    expectedAppId: customer.deployment.appId,
  },
]);
const execution = {
  loadCatalog: Effect.succeed(catalog),
  ownerRegistration: pricingRegistration,
  phase: 'execution' as const,
  registration: currentPricingAlternativesRead,
  revision: testCompositionRevision,
  scope,
};

const decodeVerification = Schema.decodeUnknownSync(
  Schema.fromJsonString(PricingPurchaseContextVerificationRequestSchema),
);
const unexpected = () => Effect.die('No publication without the remaining owner proofs');
const AuthorityChangeSchema = Schema.Literals(['revoked', 'substituted', 'stale', 'expired', 'missing']);
type AuthorityChange = typeof AuthorityChangeSchema.Type;
const customerContext = (
  denied = false,
  expiry: string | null = null,
  issuing: Effect.Effect<void> = Effect.void,
  confirmation?: (
    call: number,
  ) =>
    | { change: AuthorityChange | undefined; observedAt: ReturnType<typeof instant>; validTo: string | null }
    | undefined,
) => {
  const verifications: ReturnType<typeof decodeVerification>[] = [];
  let issued = 0;
  const calls: Request[] = [];
  const issuer = CurrentPricingDecisionCustomerContextGatewayIssuer.of({
    issue: (input) => {
      expect(input.principal).toBe(scope);
      expect(input.audience).toBe('commerce-customer-context');
      expect(input.compositionRevision).toBe(testCompositionRevision);
      expect(input.requestCorrelation).toBe(scope.correlationId);
      issued += 1;
      return issuing.pipe(
        Effect.as({
          baseUrl: new URL('https://owner.example.test'),
          credential: Redacted.make(`Bearer grant-${issued}`),
        }),
      );
    },
  });
  const answer: typeof globalThis.fetch = (input, init) => {
    calls.push(new Request(input, init));
    const body = init?.body;
    const request = decodeVerification(ArrayBuffer.isView(body) ? new TextDecoder().decode(body) : body);
    verifications.push(request);
    const fresh = confirmation?.(calls.length);
    if (fresh?.change === 'missing') {
      return Promise.resolve(Response.json({}, { status: 503 }));
    }
    const response = Schema.decodeSync(PricingPurchaseContextVerificationResponseSchema)(
      denied || fresh?.change === 'revoked'
        ? {
            outcome: 'PURCHASE_CONTEXT_MISMATCH',
            reason: 'GUEST_NOT_AUTHORIZED',
            request,
          }
        : {
            evidence: {
              currentness: {
                evaluatedAt: request.operationTime,
                observedAt: fresh?.observedAt ?? request.operationTime,
                validFrom: request.operationTime,
                validTo: fresh === undefined ? expiry : fresh.validTo,
              },
              ownerRef: request.purchasingContext.contextRef,
              ownerRevisionRef: request.purchasingContext.contextRevision,
              subjectAuthority: {
                guestEvidenceAuthorityRef: 'guest-evidence:1696',
                guestSessionAuthorityRef:
                  fresh?.change === 'substituted' ? 'guest-session:other' : 'guest-session:1696',
                kind: 'GUEST',
                subject: request.subject,
                subjectAuthorityRevisionRef: 'guest-revision:1696',
              },
              verificationRef: `verification:${calls.length}`,
              verifiedScope: {
                channelId: request.purchasingContext.channelId,
                legalEntityId: sellingLegalEntityId,
                marketId: request.purchasingContext.marketId,
                tenantId: request.tenantId,
              },
            },
            outcome: 'PURCHASE_CONTEXT_VERIFIED',
            request,
          },
    );
    return Promise.resolve(Response.json(response));
  };
  return {
    calls,
    issuer,
    services: [
      Effect.provideService(CurrentPricingDecisionCustomerContextGatewayIssuer, issuer),
      Effect.provideService(FetchHttpClient.Fetch, answer),
      Effect.provideService(CurrentPricingDecisionSubjectAuthority, { verify: unexpected }),
    ] as const,
    verifications,
  };
};

const guestContext = (guestSessionRef = 'guest:one') => {
  const subject = { guestEvidenceRef: 'guest-evidence:1696', guestSessionRef, kind: 'GUEST' as const };
  return {
    accessDecision: { decisionRef: 'access:1696', decisionRevision: '1' },
    actor: subject,
    commercialSettingsDecision: { decisionRef: 'settings:1696', decisionRevision: '1' },
    contextRef: 'purchase:1696',
    contextRevision: '1',
    currencyResolution: { currencyCode: 'CZK', resolutionRef: 'currency:1696', resolutionRevision: '1' },
    subject,
  } as const;
};

const purchaseFor = (lines: readonly PricingLine[], guestSessionRef = 'guest:one') => {
  const purchasingContext = guestContext(guestSessionRef);
  const { subject } = purchasingContext;
  return Schema.decodeSync(CurrentPricingDecisionRequestSchema)({
    decision: {
      commercialScope: { channelId: 'B2C', marketId: 'cz-launch', sellingLegalEntityId },
      currencyCode: 'CZK',
      lines,
      monetaryBoundary: 'PRE_TAX',
      operationTime: unitPriceFixtureEffectiveAt,
      purchasingContext,
      tenantId: scope.tenantId,
    },
    subject,
  });
};

const noOwner = { confirmObservedGenerationsThrough: unexpected, verifyOpaqueProofsAgainstCurrentState: unexpected };
const owners = Layer.mergeAll(
  NodeCrypto.layer,
  pricingOrdinaryCurrentPublicationLive,
  Layer.succeed(PricingCatalogMaterialEvidenceFenceGateway, noOwner),
  Layer.succeed(PricingCustomerContextMaterialEvidenceFenceGateway, noOwner),
  Layer.succeed(PricingMarketMaterialEvidenceFenceGateway, noOwner),
  Layer.succeed(PricingPromotionMaterialEvidenceFenceGateway, noOwner),
);
// Install a real Core-scoped executor on a scripted in-memory connection. No Pricing SQL or owner calls.
const connection = testSqlConnection((sql) => {
  if (sql.includes('current_user')) {
    return Effect.succeed([
      { legal_entity_id: sellingLegalEntityId, role: 'pricing_test_admin', tenant_id: scope.tenantId },
    ]);
  }
  return sql.includes('set_config') || /^(?:begin|commit|rollback)/iu.test(sql) ? Effect.succeed([]) : unexpected();
});
const withTransaction = <E, R>(run: (tx: ScopedTransactionExecutor) => Effect.Effect<void, E, R>) =>
  Effect.gen(function* transactionForPurchase() {
    const db = yield* makeWithDefaults();
    return yield* db.transaction((transaction) =>
      installOperationalScope(transaction, scope).pipe(Effect.flatMap(run)),
    );
  });

const choice = (occurrenceId: string) =>
  unitPriceCalculationAttempt({
    occurrenceId,
    priceAmount: '100',
    quantity: '6',
    tiers: [{ amount: '75', revisionId: '77777777-7777-4777-8777-777777777777', thresholdQuantity: '10' }],
  });

const services = Layer.merge(
  Effect.succeed(connection).pipe(scriptedPgClientLayer, Layer.provideMerge(Reactivity.layer)),
  currentPricingDecisionEvaluationFactoryLive.pipe(Layer.provideMerge(owners)),
);

const compareTiers = withTransaction((transaction) =>
  Effect.gen(function* independentTiers() {
    // Distinct occurrences of one exact Price are the case that really aggregates in a purchase.
    const { exactPrice, line: a, quantityBasis, tierSelection } = yield* choice('A');
    const { line: b } = yield* choice('B');
    assert('usedPrice' in exactPrice.path);
    assert(quantityBasis.outcome === 'NO_CONVERSION_REQUIRED');
    assert(tierSelection.outcome === 'BASE_PRICE_RETAINED');
    const { usedPrice } = exactPrice.path;
    const { currencySupport } = exactPrice;
    const { input } = tierSelection.evidence;
    yield* DateTime.makeUnsafe(currencySupport.observedAt).pipe(DateTime.toEpochMillis, TestClock.setTime);
    const loadCurrencySupport = () =>
      Effect.succeed({
        _tag: 'current' as const,
        current: { ...currencySupport, predicateRef: currencySupport.completenessEvidence.scope.predicateRef },
      });
    const otherVariant = '33333333-3333-4333-8333-333333333334';
    const exactLookups: string[] = [];
    const source = makeCurrentPricingDecisionAttemptSource({
      catalogQuantity: { assess: () => Effect.succeed(quantityBasis.evidence) },
      exactPrice: makeExactPriceResolutionService({
        loadCurrencySupport,
        lookupExact: (request) => {
          const { resourceId } = request.exactKey.catalogSelection.variantRef;
          exactLookups.push(resourceId);
          return resourceId === otherVariant
            ? Effect.succeed({ _tag: 'UNAVAILABLE' as const, reason: 'EXACT_LOOKUP_UNAVAILABLE' as const, request })
            : Effect.succeed(usedPrice);
        },
      }),
      interpreter: { interpret: unexpected },
      loadCurrencySupport,
      priceCandidateSets: {
        readExactCandidateSet: (query) =>
          Effect.succeed({
            authority: {
              generation: 1,
              kind: 'PERSISTENT',
              observedAt: usedPrice.evidence.observedAt,
              ownerRevision: usedPrice.evidence.ownerRevision,
              ownerRootRef: 'price-set:1696',
              predicateRef: 'price-predicate:1696',
              verificationRef: 'price-proof:1696',
            },
            candidateSet: {
              ...query,
              candidates: [
                {
                  effectivePeriod: { effectiveFrom: usedPrice.priceRevision.effectiveFrom, effectiveTo: null },
                  exactKey: query.exactKey,
                  priceRef: usedPrice.priceRef,
                  priceRevision: usedPrice.priceRevision,
                  priceScheduleRevisionId: '77777777-7777-4777-8777-777777777790',
                  provenanceRefs: ['price-source:1696'],
                  scheduleRevision: 1,
                },
              ],
            },
            factProofs: [
              {
                factRef: usedPrice.priceRef.resourceId,
                factRevisionRef: usedPrice.priceRevision.revisionId,
                verificationRef: 'price-proof:1696',
              },
            ],
            lookupEvidence: usedPrice.evidence,
            outcome: 'EXACT_PRICE_CANDIDATE_SET_CURRENT',
          }),
      },
    });
    const stop = new CurrentPricingDecisionOwnerReadFailure({
      kind: 'UNAVAILABLE',
      ownerRefs: ['remaining-owner:1696'],
      reason: 'No downstream owner evidence in this test',
    });
    const tierPrices = new Set<string>();
    const unitPrices: string[] = [];
    const whole = makeCurrentPricingDecisionWholeEvaluationService({
      attemptSource: {
        ...source,
        reassessForTier: (_attempt, tier) => {
          tierPrices.add(tier.revision.resultingUnitPrice.amount);
          return Effect.fail(stop);
        },
      },
      composition: makeCurrentPricingDecisionWholeComposition(),
      discountReader: { loadCurrent: unexpected },
      externalOwnerEvidence: { loadFresh: unexpected },
      feeReader: {
        loadCurrent: (_request, _attempt, calculated) => {
          unitPrices.push(`${calculated.input.line.occurrenceId}:${calculated.unitPrice.amount}`);
          return Effect.fail(stop);
        },
      },
      floorReader: { loadCurrent: unexpected },
      tierReader: {
        loadCurrent: (_request, _attempt, _line, _price, group) => {
          const normalizedQuantity = sumQuantityTierNormalizedQuantities(
            group.map(({ line }) => {
              assert(line.lineQuantity !== undefined);
              return line.lineQuantity;
            }),
          );
          assert(normalizedQuantity !== undefined);
          return Effect.succeed({
            authority: input.tierSet.authority,
            request: {
              input: { ...input, attempt: { ...input.attempt, normalizedQuantity } },
              outcome: 'TIER_SET_CURRENT',
            },
          });
        },
      },
    });
    const customerOwner = customerContext();
    const observations: string[] = [];
    const requested = new Set<string | undefined>();
    const constructions: string[] = [];
    const evaluate = makeCurrentPricingAlternativesEvaluator(
      (tx, principal, revision, requirements) => {
        expect(tx.scope).toBe(transaction.scope);
        expect(principal).toBe(scope);
        expect(revision).toBe(testCompositionRevision);
        expect(requirements).toBe(currentPricingAlternativesRequirements);
        constructions.push('source');
        return Effect.succeed({
          loadFresh: (...args: Parameters<typeof whole.loadFresh>) => {
            const [request, trusted] = args;
            const [line] = request.decision.lines;
            assert(line !== undefined && request.decision.lines.length === 1);
            observations.push(`${line.occurrenceId}:${trusted.purchaseContextEvidence.verificationRef}`);
            requested.add(trusted.requestedAt);
            return whole.loadFresh(...args).pipe(Effect.tap(Effect.yieldNow));
          },
        });
      },
      (tx, principal, revision) => {
        expect(tx.scope).toBe(transaction.scope);
        expect(principal).toBe(scope);
        expect(revision).toBe(testCompositionRevision);
        constructions.push('fence');
        return pricingCurrentDecisionPricingOwnerFinalFenceGatewayForScope(tx, principal, revision);
      },
    );
    const left = purchaseFor([a]);
    const right = purchaseFor([b]);
    const combinedRequest = purchaseFor([a, b]);
    const otherGuest = purchaseFor([b], 'guest:other');
    const run = (purchases: readonly (typeof left)[]) =>
      evaluate(purchases, transaction, scope, testCompositionRevision).pipe(...customerOwner.services);
    const malformed = { ...right, subject: otherGuest.subject };
    const extraneous = { ...right, evidence: 'caller-supplied' };
    for (const invalid of [
      [],
      [left, otherGuest],
      [combinedRequest],
      [left, left],
      [left, malformed],
      [left, extraneous],
    ]) {
      expect(yield* run(invalid)).toEqual({ kind: 'incomplete' });
    }
    expect(customerOwner.calls).toEqual([]);
    expect(constructions).toEqual([]);
    expect(unitPrices).toEqual([]);
    expect(yield* run([left, right])).toEqual({
      kind: 'unavailable',
    });
    // Both purchases name one context and one instant: its owner is asked once, and both are bound to that answer.
    expect(customerOwner.calls.map(({ headers }) => headers.get('authorization'))).toEqual(['Bearer grant-1']);
    for (const call of customerOwner.calls) {
      expect(new URL(call.url).pathname).toBe('/reads/pricing-purchase-context-verification');
      expect(call.headers.get('x-correlation-id')).toBe(scope.correlationId);
      expect(call.headers.get('x-ontos-composition-revision')).toBe(testCompositionRevision);
    }
    expect(observations.toSorted()).toEqual([
      'A:verification:1',
      'A:verification:1',
      'B:verification:1',
      'B:verification:1',
    ]);
    // One instant requests every purchase.
    expect([...requested]).toEqual([currencySupport.observedAt]);
    expect(constructions.toSorted()).toEqual(['fence', 'source']);
    expect(unitPrices.toSorted()).toEqual(['A:100', 'A:100', 'B:100', 'B:100']);
    expect([...tierPrices]).toEqual([]);
    const factory = yield* CurrentPricingDecisionEvaluationFactory;
    const fence = yield* pricingCurrentDecisionPricingOwnerFinalFenceGatewayForScope(
      transaction,
      scope,
      testCompositionRevision,
    );
    const evaluation = factory.make(
      whole,
      fence,
      testCompositionRevision,
      scope,
      currentPricingAlternativesRequirements,
    );
    const authority = currentPricingDecisionCustomerContextSubjectAuthorityForIssuer(
      customerOwner.issuer,
      scope.correlationId,
      testCompositionRevision,
    );
    const combined = yield* authority
      .verify({
        request: combinedRequest,
        scope: { principal: scope, sellingLegalEntityId },
      })
      .pipe(...customerOwner.services);
    yield* evaluation.evaluate(combined.input.request, {
      purchaseContextEvidence: combined.evidence,
      sellingLegalEntityId,
      tenantId: scope.tenantId,
    });
    expect([...tierPrices]).toEqual(['75']);

    // Only the first attempt is requested when its caller asked for the set; any other is requested when it starts.
    const requestedTogether = unitPriceFixtureEffectiveAt;
    const startedAt = DateTime.formatIso(yield* DateTime.now);
    expect(startedAt > requestedTogether).toBe(true);
    const requestedAt = Effect.fnUntraced(function* requestedAt(ordinal: 1 | 2, at?: string) {
      const { attempt } = yield* source.loadFresh(
        left,
        { purchaseContextEvidence: combined.evidence, requestedAt: at, sellingLegalEntityId, tenantId: scope.tenantId },
        ordinal,
      );
      return attempt.snapshot.requestedAt;
    });
    expect([
      yield* requestedAt(1, requestedTogether),
      yield* requestedAt(2, requestedTogether),
      yield* requestedAt(1),
    ]).toEqual([requestedTogether, startedAt, startedAt]);

    // A genuinely different Variant needs its own exact lookup. Neither sibling can supply a missing proof.
    const codec = Schema.fromJsonString(PricingLineSchema);
    const variant = a.catalog.selection.variantRef.resourceId;
    const distinct = yield* Schema.decodeEffect(codec)(
      (yield* Schema.encodeEffect(codec)(b)).replaceAll(variant, otherVariant),
    );
    const other = purchaseFor([distinct]);
    exactLookups.length = 0;
    expect(yield* run([left, other])).toEqual({ kind: 'unavailable' });
    expect(exactLookups.toSorted()).toEqual([variant, variant, otherVariant, otherVariant].toSorted());

    const { validUntil } = a.catalog.evidence;
    assert(validUntil !== undefined);
    yield* DateTime.makeUnsafe(validUntil).pipe(DateTime.toEpochMillis, TestClock.setTime);
    expect(yield* run([left, right])).toEqual({ kind: 'incomplete' });
  }),
);

it('counts every purchase it answers, priced or proven without a price, as a result', () => {
  const price = {
    amount: '100',
    currencyCode: 'CZK',
    monetaryBoundary: 'PRE_TAX',
    observedAt: '2026-01-01T00:00:00.000Z',
    occurrenceId: 'A',
  } as const;
  const absent = { observedAt: '2026-01-01T00:00:00.000Z', occurrenceId: 'B' };
  expect(
    currentPricingAlternativesAnswer({ kind: 'verified', noApplicablePrice: [absent], prices: [price] }).evidence,
  ).toStrictEqual({ resultCount: 2 });
  expect(
    currentPricingAlternativesAnswer({ kind: 'verified', noApplicablePrice: [absent], prices: [] }).evidence,
  ).toStrictEqual({ resultCount: 1 });
  expect(currentPricingAlternativesAnswer({ kind: 'unavailable' }).evidence).toStrictEqual({ resultCount: 0 });
  // The answer changed incompatibly from version 1, which knew no absence: a mixed deployment fails closed.
  expect(currentPricingAlternativesRead.descriptor.schemaVersion).toBe('2');
  expect(currentPricingAlternativesOperation.provider.schemaVersion).toBe('2');
});

/** A purchase answered as proven without a price, held like a price from its proof to its boundary. */
const absentAnswer = (occurrenceId: string) => ({
  nextApplicabilityBoundary: '2026-01-01T00:01:00.000Z',
  observedAt: '2026-01-01T00:00:00.000Z',
  occurrenceId,
});

it('publishes only distinct pre-tax alternatives through a sensitive legal-entity read', () => {
  expect(currentPricingAlternativesRead.descriptor.accessActor).toBeUndefined();
  expect(currentPricingAlternativesRead.descriptor).toMatchObject({
    accessDeclaration: { key: 'commerce.pricing.alternatives.read', risk: 'sensitive' },
    evidencePolicy: { captureMode: 'metadata_only' },
    legalEntityScope: 'required',
    readKey: 'commerce.pricing.api.current-pricing-alternatives',
  });
  const price = {
    amount: '100',
    currencyCode: 'CZK',
    monetaryBoundary: 'PRE_TAX',
    observedAt: '2026-01-01T00:00:00.000Z',
    occurrenceId: 'A',
  };
  const decode = Schema.decodeUnknownSync(CurrentPricingAlternativesResponseSchema, { onExcessProperty: 'error' });
  const verified = { kind: 'verified', noApplicablePrice: [absentAnswer('B')], prices: [price] };
  expect(decode(verified)).toEqual(verified);
  expect(decode({ kind: 'verified', noApplicablePrice: [absentAnswer('A')], prices: [] })).toEqual({
    kind: 'verified',
    noApplicablePrice: [absentAnswer('A')],
    prices: [],
  });
  for (const invalid of [
    { kind: 'verified', noApplicablePrice: [], prices: [price, price] },
    { kind: 'verified', noApplicablePrice: [absentAnswer('A')], prices: [price] },
    { kind: 'verified', noApplicablePrice: [absentAnswer('B'), absentAnswer('B')], prices: [price] },
    { kind: 'verified', noApplicablePrice: [], prices: [] },
    { kind: 'verified', prices: [price] },
    // Version 1 named an absence by its occurrence alone, without the instants it holds for.
    { kind: 'verified', noApplicablePrice: ['B'], prices: [price] },
    { kind: 'verified', noApplicablePrice: [], prices: [price, { ...price, currencyCode: 'EUR', occurrenceId: 'B' }] },
    { kind: 'unavailable', prices: [price] },
  ]) {
    expect(() => decode(invalid)).toThrow();
  }
});

const start = DateTime.toEpochMillis(DateTime.makeUnsafe(unitPriceFixtureEffectiveAt));
const instant = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(start + ms));
// The publication clock is under test, not owner settlement. Build each single-unit
// purchase from its own calculated line; evaluation and replay below are scripted.
const publicationPurchase = Effect.fn('Pricing.publicationPurchase')(function* publicationPurchase(
  occurrenceId: string,
) {
  const { fixture, preRound } = yield* makeIssue779PreRoundScenario({
    discounts: ['0', '0', '0'],
    feeAmount: '0',
    occurrenceId,
    priceAmount: '900',
    promotionAmount: '0',
    purchasingContext: guestContext(),
  });
  const { line, quantityBasis } = fixture.unitPrice.input;
  assert(quantityBasis.outcome === 'NO_CONVERSION_REQUIRED');
  const purchase = purchaseFor([line]);
  expect(preRound.decision).toEqual(purchase.decision);
  const input = { candidateRef, decision: preRound.decision, preRound };
  const publication = yield* publishPricingLineValues({
    ...input,
    publicationProfileVersion: PRICING_CZK_PUBLICATION_PROFILE_VERSION,
  });
  assert(publication.outcome === 'LINE_VALUES_PUBLISHED');
  const commercialTotal = yield* calculatePricingCommercialTotals({
    ...input,
    publishedLines: publication.publishedLines,
  });
  assert(commercialTotal.outcome === 'COMMERCIAL_TOTAL_READY');
  const projection = yield* projectPricingCommercialTotal(commercialTotal);
  const handoff = line.catalog;
  const verificationMaterial = {
    compatibilityRequest: {
      effectiveAt: handoff.evidence.assessedAt,
      handoff,
      price: {
        quantity: line.pricingBasis.quantity,
        quantityBasis: { ...handoff.quantityBasis, unitRef: line.pricingBasis.unitRef },
      },
    },
    compatibilityResponse: quantityBasis.evidence,
    handoff,
    kind: 'CATALOG_LINE_AUTHORITY',
    line,
    request: { amount: handoff.quantity.requested, purpose: 'PRICING', selection: handoff.selection },
  } as const;
  return { commercialTotal, projection, purchase, verificationMaterial };
});
type PublicationPurchase = Effect.Success<ReturnType<typeof publicationPurchase>>;
/** The same purchase under a Catalog predicate short enough for a proof of absence to bind it. */
const boundableByAbsence = (publication: PublicationPurchase): PublicationPurchase => {
  const [line] = publication.purchase.decision.lines;
  assert(line !== undefined);
  const { completeness } = line.catalog;
  const predicateRef = `commerce.catalog.quantity-basis-predicate:${line.occurrenceId}`;
  const purchase = purchaseFor([
    {
      ...line,
      catalog: { ...line.catalog, completeness: { ...completeness, scope: { ...completeness.scope, predicateRef } } },
    },
  ]);
  return {
    ...publication,
    commercialTotal: { ...publication.commercialTotal, decision: purchase.decision },
    purchase,
  };
};
const ProvenInsteadSchema = Schema.Literals(['absent', 'absent-elsewhere', 'configuration']);
type ProvenInstead = typeof ProvenInsteadSchema.Type;
/** What an evaluation proves instead of a price; a repeated one may find the price that started meanwhile. */
const provenOutcome = (
  outcome: ProvenInstead | undefined,
  repeated: boolean,
  reconfirmed: 'absent' | 'priced' | 'changed',
) => (repeated && reconfirmed === 'priced' ? undefined : outcome);
/** The instants and material of one scripted proof of absence. */
const absenceProof = ({
  absentAt,
  changed,
  now,
  priceStartsAt,
  repeated,
}: {
  readonly absentAt: number | undefined;
  readonly changed: boolean;
  readonly now: DateTime.Utc;
  readonly priceStartsAt: number | undefined;
  readonly repeated: boolean;
}) => {
  const verifiedAt = absentAt === undefined || repeated ? now : DateTime.makeUnsafe(start + absentAt);
  const proof = changed ? { priceSetRevision: 'pricing-price-set:changed', verifiedAt } : { verifiedAt };
  return priceStartsAt === undefined ? proof : { ...proof, priceStartsAt: DateTime.makeUnsafe(start + priceStartsAt) };
};
const runPublicationBatch = Effect.fn('Pricing.testPublicationBatch')(function* runPublicationBatch(
  purchases: readonly [PublicationPurchase, ...PublicationPurchase[]],
  tx: ScopedTransactionExecutor,
  {
    absentAt,
    again = 90,
    authorityChange,
    duringConfirmation,
    duringEvaluation,
    duringPreparation = Effect.void,
    expiry = instant(100),
    firstDispatch = 50,
    firstReturn = 60,
    instantOverride,
    issuing,
    outcomes = {},
    priceStartsAt,
    reconfirmed = 'absent',
    release = 99,
    secondProof,
    secondReturn = 60,
    secondValidation = 60,
  }: {
    /** When an absence states it was proven; the instant its evaluation returns by default. */
    absentAt?: number;
    /** When a purchase evaluated a second time returns. */
    again?: number;
    authorityChange?: AuthorityChange;
    duringConfirmation?: Effect.Effect<void>;
    duringEvaluation?: (id: string, readers: readonly ScopedTransactionExecutor[]) => Effect.Effect<void>;
    duringPreparation?: Effect.Effect<void>;
    /** When the customer context every purchase names ends. */
    expiry?: Parameters<typeof customerContext>[1];
    firstDispatch?: number;
    firstReturn?: number;
    instantOverride?: number;
    issuing?: Effect.Effect<void>;
    /** What the ordinary evaluation proves instead of a price, per occurrence. */
    outcomes?: Partial<Record<string, ProvenInstead>>;
    /** When a price of an absent purchase's exact key starts. */
    priceStartsAt?: number;
    /** What a second evaluation of an absent purchase proves: the same absence, a price, or another absence. */
    reconfirmed?: 'absent' | 'priced' | 'changed';
    release?: number;
    secondProof?: number;
    secondReturn?: number;
    secondValidation?: number;
  } = {},
) {
  const readers: ScopedTransactionExecutor[] = [];
  const requests = purchases.map(({ purchase }) => purchase);
  const indices = new Map(requests.map((item, index) => [item.decision.lines[0]?.occurrenceId, index]));
  const evaluate = makeCurrentPricingAlternativesEvaluator(
    (reader) => {
      readers.push(reader);
      return TestClock.setTime(start + firstDispatch).pipe(Effect.as({ loadFresh: unexpected }));
    },
    (reader, principal, revision) => {
      readers.push(reader);
      return pricingCurrentDecisionPricingOwnerFinalFenceGatewayForScope(reader, principal, revision);
    },
  );
  let observedAt = '';
  let absenceStarted = false;
  const owner = customerContext(
    false,
    expiry,
    Effect.gen(function* issue() {
      if (issuing !== undefined) {
        yield* issuing;
      }
      observedAt = DateTime.formatIso(yield* DateTime.now);
      if (absenceStarted && authorityChange === 'expired') {
        yield* TestClock.setTime(start + 100);
      }
    }),
    (call) =>
      call === 1
        ? undefined
        : {
            change: absenceStarted ? authorityChange : undefined,
            observedAt: authorityChange === 'stale' ? instant(59) : observedAt,
            validTo: expiry,
          },
  );
  yield* TestClock.setTime(start + 50);
  let confirmations = 0;
  let evaluations = 0;
  const evaluated = new Map<string, number>();
  const result = yield* evaluate(requests, tx, scope, testCompositionRevision).pipe(
    Effect.provideService(CurrentPricingDecisionEvaluationFactory, {
      make: () => ({ evaluate: unexpected }),
      makeScoped: () => ({
        confirmThrough: () =>
          Effect.gen(function* replay() {
            confirmations += 1;
            const ordinal = confirmations;
            if (duringConfirmation !== undefined) {
              yield* duringConfirmation;
            }
            yield* TestClock.setTime(start + (confirmations === 1 ? Math.max(80, secondReturn) : release));
            if (ordinal === 2 && secondProof !== undefined) {
              return instant(secondProof);
            }
            return DateTime.formatIso(yield* DateTime.now);
          }),
        prepare: ({ decision, subject }, { purchaseContextEvidence }) =>
          Effect.as(duringPreparation, {
            publish: Effect.gen(function* resolve() {
              evaluations += 1;
              const occurrenceId = decision.lines[0]?.occurrenceId;
              assert(occurrenceId !== undefined);
              const first = occurrenceId === 'A';
              const index = indices.get(occurrenceId);
              assert(index !== undefined);
              const item = purchases[index];
              const [request] = owner.verifications;
              assert(request !== undefined && item !== undefined);
              expect(purchaseContextEvidence.verificationRef).toBe('verification:1');
              if (duringEvaluation !== undefined) {
                yield* duringEvaluation(occurrenceId, readers);
              }
              if (outcomes[occurrenceId] === 'absent') {
                absenceStarted = true;
              }
              const validatedAt = instant(first ? 50 : secondValidation);
              const repeated = (evaluated.get(occurrenceId) ?? 0) > 0;
              evaluated.set(occurrenceId, (evaluated.get(occurrenceId) ?? 0) + 1);
              const firstTime = first ? firstReturn : secondReturn;
              yield* TestClock.setTime(start + (repeated ? again : firstTime));
              const { commercialTotal, projection, verificationMaterial } = item;
              expect(decision).toEqual(commercialTotal.decision);
              const proven = provenOutcome(outcomes[occurrenceId], repeated, reconfirmed);
              if (proven === 'configuration') {
                return {
                  kind: 'NON_RESOLVED' as const,
                  outcome: {
                    candidate: { candidateRef: commercialTotal.candidateRef, occurrenceIds: [occurrenceId] },
                    outcome: 'PRICING_CONFIGURATION_ERROR' as const,
                    reasonCode: 'UNSUPPORTED_CURRENCY' as const,
                    retryable: false as const,
                  },
                };
              }
              if (proven !== undefined) {
                // An absence proven for the other purchase's decision is not an answer for this one.
                const absentFor =
                  proven === 'absent' ? decision : (purchases[first ? 1 : 0] ?? purchases[0]).commercialTotal.decision;
                const proof = absenceProof({
                  absentAt,
                  changed: repeated && reconfirmed === 'changed',
                  now: yield* DateTime.now,
                  priceStartsAt,
                  repeated,
                });
                return { kind: 'NON_RESOLVED' as const, outcome: makeProvenAbsentOutcome(absentFor, proof) };
              }
              const material = makeIssue788MaterialEvidence(commercialTotal, repeated ? instant(again) : validatedAt);
              const [selection] = material.externalOwnerEvidence.catalogSelections;
              assert(
                selection !== undefined &&
                  Schema.is(PricingSourceEvidenceVerifiedPresentSchema)(selection.sourceEvidence),
              );
              const { operationTime } = decision;
              return {
                commercialTotal,
                kind: 'PRICE_RESOLVED' as const,
                materialEvidence: {
                  ...material,
                  sourceEvidence: {
                    ...material.sourceEvidence,
                    commercialTotal,
                    ownerFenceRequest: {
                      candidateRef: commercialTotal.candidateRef,
                      decision,
                      effectiveAt: operationTime,
                      evaluatedAt: operationTime,
                      requestedAt: operationTime,
                      sources: [
                        { sourceEvidence: selection.sourceEvidence, verificationMaterial },
                        yield* Schema.decodeUnknownEffect(PricingCustomerContextPurchaseFenceSourceSchema)({
                          verificationMaterial: {
                            evidence: purchaseContextEvidence,
                            kind: 'CUSTOMER_CONTEXT_PURCHASE_AUTHORITY',
                            request,
                          },
                        }).pipe(Effect.orDie),
                      ],
                      subject,
                    },
                  },
                },
                projection,
              };
            }).pipe(
              Effect.zipWith(DateTime.now, (answer, now) => ({
                confirmedThrough: instantOverride === undefined ? DateTime.formatIso(now) : instant(instantOverride),
                result: answer,
              })),
            ),
          }),
      }),
    }),
    ...owner.services,
  );
  return { confirmations, evaluations, result };
});

const sixAlternatives = Effect.fn('Pricing.testConcurrentAlternatives')(function* sixAlternatives(
  tx: ScopedTransactionExecutor,
) {
  const purchases = [
    yield* publicationPurchase('A'),
    boundableByAbsence(yield* publicationPurchase('B')),
    yield* publicationPurchase('C'),
    yield* publicationPurchase('D'),
    boundableByAbsence(yield* publicationPurchase('E')),
    yield* publicationPurchase('F'),
  ] as const;
  let active = 0;
  let peak = 0;
  let sql = 0;
  let peakSql = 0;
  let statements = 0;
  const transaction: ScopedTransactionExecutor = {
    ...tx,
    invoke: () =>
      Effect.gen(function* statement() {
        sql += 1;
        peakSql = Math.max(peakSql, sql);
        yield* Effect.yieldNow;
        statements += 1;
        sql -= 1;
        return [];
      }),
  };
  const gates = yield* Effect.all(purchases.map(() => Deferred.make<boolean>()));
  const completed: string[] = [];
  let preparing = 0;
  let peakPreparation = 0;
  let prepared = 0;
  let issued = 0;
  const batch = yield* runPublicationBatch(purchases, transaction, {
    duringEvaluation: (id, readers) =>
      Effect.gen(function* overlap() {
        active += 1;
        peak = Math.max(peak, active);
        expect({ prepared, preparing }).toEqual({ prepared: 6, preparing: 0 });
        expect(readers).toHaveLength(2);
        yield* Effect.forEach(readers, (reader) => reader.invoke(readExactPriceCandidateSetRoutine, [{}]), {
          concurrency: 2,
        }).pipe(Effect.orDie);
        const index = 'ABCDEF'.indexOf(id);
        const gate = gates[index];
        const previous = gates[index - 1];
        assert(gate !== undefined);
        if (index % 3 !== 2) {
          yield* Deferred.await(gate);
        }
        completed.push(id);
        active -= 1;
        if (index % 3 !== 0 && previous !== undefined) {
          yield* Deferred.succeed(previous, true);
        }
      }),
    duringPreparation: Effect.gen(function* loadOwners() {
      expect(issued).toBe(1);
      preparing += 1;
      peakPreparation = Math.max(peakPreparation, preparing);
      yield* Effect.yieldNow;
      preparing -= 1;
      prepared += 1;
    }),
    issuing: Effect.sync(() => {
      issued += 1;
    }),
    outcomes: { B: 'absent', E: 'absent' },
    release: 80,
  });
  expect(completed).toEqual(['C', 'B', 'A', 'F', 'E', 'D']);
  expect(peakPreparation).toBe(6);
  expect({ peak, peakSql, statements }).toEqual({ peak: 3, peakSql: 1, statements: 12 });
  expect(batch).toMatchObject({
    // The second wave starts at the cut. Only the two earlier prices need another fence.
    confirmations: 2,
    evaluations: 6,
    result: {
      kind: 'verified',
      noApplicablePrice: [{ occurrenceId: 'B' }, { occurrenceId: 'E' }],
      prices: ['A', 'C', 'D', 'F'].map((occurrenceId) => ({
        observedAt: instant(occurrenceId === 'A' ? 50 : 60),
        occurrenceId,
      })),
    },
  });
  const started = yield* Deferred.make<boolean>();
  const siblingCancelled = yield* Deferred.make<boolean>();
  const waiting = yield* Deferred.make<boolean>();
  const events: string[] = [];
  const failingTx: ScopedTransactionExecutor = {
    ...tx,
    invoke: () =>
      Effect.gen(function* slowStatement() {
        events.push('started');
        yield* Deferred.succeed(started, true);
        yield* Deferred.await(siblingCancelled);
        events.push('drained');
        return [];
      }),
  };
  const failure = yield* runPublicationBatch(purchases, failingTx, {
    duringEvaluation: (id, [source, fence]) =>
      Effect.gen(function* contend() {
        assert(source !== undefined && fence !== undefined);
        if (id === 'A') {
          yield* source.invoke(readExactPriceCandidateSetRoutine, [{}]).pipe(Effect.orDie);
          return;
        }
        if (id === 'B') {
          yield* Deferred.await(waiting);
          yield* Effect.yieldNow;
          events.push('failed');
          return;
        }
        expect(id).toBe('C');
        yield* Deferred.await(started);
        events.push('waiting');
        yield* Deferred.succeed(waiting, true);
        yield* fence.invoke(readExactPriceCandidateSetRoutine, [{}]).pipe(
          Effect.orDie,
          Effect.onInterrupt(() => {
            events.push('cancelled');
            return Deferred.succeed(siblingCancelled, true).pipe(Effect.asVoid);
          }),
        );
      }),
    outcomes: { B: 'configuration' },
  });
  expect(failure.result).toEqual({ kind: 'unavailable' });
  expect(failure.confirmations).toBe(0);
  expect(failure.evaluations).toBe(3);
  yield* Effect.yieldNow;
  expect(events).toEqual(['started', 'waiting', 'failed', 'cancelled', 'drained']);
});

it.layer(services)('Current Pricing alternatives', (suite) => {
  suite.effect('prepares six alternatives before publishing three at a time and drains one SQL lane on failure', () =>
    withModuleOperationExecution(execution, withTransaction(sixAlternatives)),
  );

  suite.effect('rejects a missing lease, another verified scope or different composition before asking CCC', () => {
    const owner = customerContext();
    return withTransaction((transaction) =>
      Effect.gen(function* wrongScope() {
        const { line } = yield* choice('A');
        const purchase = purchaseFor([line]);
        yield* DateTime.makeUnsafe(unitPriceFixtureEffectiveAt).pipe(DateTime.toEpochMillis, TestClock.setTime);
        expect(
          yield* evaluateCurrentPricingAlternatives([purchase], transaction, scope, testCompositionRevision).pipe(
            Effect.provideService(
              CurrentPricingDecisionEvaluationFactory,
              makeCurrentPricingDecisionEvaluationFactory(unexpected),
            ),
          ),
        ).toEqual({ kind: 'unavailable' });
        expect(
          yield* evaluateCurrentPricingAlternatives([purchase], transaction, scope, testCompositionRevision),
        ).toEqual({ kind: 'unavailable' });
        expect(
          yield* withModuleOperationExecution(
            { ...execution, registration: currentPricingDecisionRead },
            evaluateCurrentPricingAlternatives([purchase], transaction, scope, testCompositionRevision),
          ),
        ).toEqual({ kind: 'unavailable' });
        const otherScope = verifiedTestScope({ ...scope, legalEntityId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' });
        for (const [principal, revision] of [
          [otherScope, testCompositionRevision],
          [
            verifiedTestScope({
              correlationId: scope.correlationId,
              legalEntityId: sellingLegalEntityId,
              principalId: scope.principalId,
              tenantId: scope.tenantId,
            }),
            testCompositionRevision,
          ],
          [{ ...scope }, testCompositionRevision],
          [scope, 'b'.repeat(64)],
          [scope, undefined],
        ] as const) {
          expect(
            yield* withModuleOperationExecution(
              execution,
              evaluateCurrentPricingAlternatives([purchase], transaction, principal, revision),
            ),
          ).toEqual({
            kind: 'unavailable',
          });
        }
        expect(owner.calls).toEqual([]);
      }),
    ).pipe(...owner.services);
  });

  suite.effect('holds the original CCC cutoff through release and bounds each validation by its dispatch', () =>
    withModuleOperationExecution(
      execution,
      withTransaction((tx) =>
        Effect.gen(function* publicationWindow() {
          const purchases = [yield* publicationPurchase('A'), yield* publicationPurchase('B')] as const;
          const second = purchases[1].verificationMaterial.line;
          // A rollback between authority verification and dispatch is independent of every proof timestamp.
          expect(yield* runPublicationBatch(purchases, tx, { firstDispatch: 49 })).toStrictEqual({
            confirmations: 0,
            evaluations: 0,
            result: { kind: 'unavailable' },
          });
          expect(yield* runPublicationBatch(purchases, tx)).toMatchObject({
            confirmations: 2,
            result: {
              kind: 'verified',
              noApplicablePrice: [],
              prices: [
                { nextApplicabilityBoundary: instant(100), occurrenceId: 'A' },
                { nextApplicabilityBoundary: instant(100), occurrenceId: 'B' },
              ],
            },
          });
          // Without a CCC cutoff each price ends with the lease of its own Catalog line.
          expect(yield* runPublicationBatch(purchases, tx, { expiry: null })).toMatchObject({
            result: {
              kind: 'verified',
              prices: purchases.map(({ verificationMaterial: { line } }) => ({
                nextApplicabilityBoundary: line.catalog.evidence.validUntil,
                occurrenceId: line.occurrenceId,
              })),
            },
          });
          // When all material is ready by dispatch, each ordinary owner fence already covers the set.
          expect(yield* runPublicationBatch(purchases, tx, { secondValidation: 50 })).toMatchObject({
            confirmations: 0,
            evaluations: 2,
            result: { kind: 'verified' },
          });
          for (const instantOverride of [49, 61]) {
            expect(
              (yield* runPublicationBatch(purchases, tx, { instantOverride, secondValidation: 50 })).result.kind,
            ).toBe('unavailable');
          }
          for (const timing of [
            { release: 100 },
            { release: 70 },
            { release: 101, secondReturn: 100 },
            { secondProof: 59 },
            // Above the common cut (60), but before the second dispatch (80). Local time advances to 99.
            { secondProof: 79, secondReturn: 80 },
            { secondProof: 100 },
          ]) {
            expect(yield* runPublicationBatch(purchases, tx, timing)).toStrictEqual({
              confirmations: timing.secondReturn === 100 ? 0 : 2,
              evaluations: 2,
              result: { kind: 'unavailable' },
            });
          }
          const { validUntil } = second.catalog.evidence;
          assert(validUntil !== undefined);
          const catalogExpiry = DateTime.toEpochMillis(DateTime.makeUnsafe(validUntil)) - start;
          for (const timing of [
            { expiry: instant(60) },
            { expiry: null, firstReturn: catalogExpiry, secondReturn: catalogExpiry },
          ]) {
            expect(yield* runPublicationBatch(purchases, tx, timing)).toStrictEqual({
              confirmations: 0,
              evaluations: 2,
              result: { kind: 'unavailable' },
            });
          }
          for (const invalid of [49, 61]) {
            expect(yield* runPublicationBatch(purchases, tx, { secondValidation: invalid })).toStrictEqual({
              confirmations: 0,
              evaluations: 2,
              result: { kind: 'unavailable' },
            });
          }
        }),
      ),
    ),
  );

  suite.effect('withholds single, all-absent and mixed answers when rights are revoked before the last absence', () =>
    withModuleOperationExecution(
      execution,
      withTransaction((tx) =>
        Effect.gen(function* revokedBeforeAbsence() {
          const a = boundableByAbsence(yield* publicationPurchase('A'));
          const b = boundableByAbsence(yield* publicationPurchase('B'));
          const results = [];
          for (const [purchases, outcomes] of [
            [[a], { A: 'absent' }],
            [[a, b], { A: 'absent', B: 'absent' }],
            [[a, b], { B: 'absent' }],
          ] as const) {
            const batch = yield* runPublicationBatch(purchases, tx, { authorityChange: 'revoked', outcomes });
            results.push(batch.result.kind);
          }
          expect(results).toEqual(['unavailable', 'unavailable', 'unavailable']);
          for (const authorityChange of ['substituted', 'stale', 'expired', 'missing'] as const) {
            const batch = yield* runPublicationBatch([a], tx, { authorityChange, outcomes: { A: 'absent' } });
            expect(batch.result.kind).toBe('unavailable');
          }
          let grants = 0;
          const issuing = Effect.sync(() => {
            grants += 1;
          });
          const success = yield* runPublicationBatch([a, b], tx, {
            issuing,
            outcomes: { A: 'absent', B: 'absent' },
          });
          expect(success.result.kind).toBe('verified');
          // Once before any evaluation, and once more after the last absence, for all purchases together.
          expect(grants).toBe(2);
          grants = 0;
          expect((yield* runPublicationBatch([a, b], tx, { issuing })).result.kind).toBe('verified');
          expect(grants).toBe(1);
        }),
      ),
    ),
  );

  suite.effect('answers a proven absence per purchase beside the prices, and any other outcome for none', () =>
    withModuleOperationExecution(
      execution,
      withTransaction((tx) =>
        Effect.gen(function* perPurchase() {
          const purchases = [
            boundableByAbsence(yield* publicationPurchase('A')),
            boundableByAbsence(yield* publicationPurchase('B')),
          ] as const;
          const priced = yield* runPublicationBatch(purchases, tx, { expiry: null, outcomes: { B: 'absent' } });
          const [, second] = purchases;
          const secondLease = second.verificationMaterial.line.catalog.evidence.validUntil;
          assert(secondLease !== undefined);
          // B was proven absent last, at the cut, so it is not asked again; its absence ends with its Catalog lease.
          expect(priced).toMatchObject({
            confirmations: 1,
            evaluations: 2,
            result: {
              kind: 'verified',
              noApplicablePrice: [
                {
                  nextApplicabilityBoundary: DateTime.formatIso(DateTime.makeUnsafe(secondLease)),
                  observedAt: instant(60),
                  occurrenceId: 'B',
                },
              ],
              prices: [{ occurrenceId: 'A' }],
            },
          });
          assert(priced.result.kind === 'verified');
          expect(priced.result.prices).toHaveLength(1);
          expect(yield* runPublicationBatch(purchases, tx, { outcomes: { A: 'absent' } })).toMatchObject({
            confirmations: 1,
            evaluations: 2,
            result: {
              kind: 'verified',
              // The customer context verified for A ends at 100, and so does A's absence.
              noApplicablePrice: [
                { nextApplicabilityBoundary: instant(100), observedAt: instant(60), occurrenceId: 'A' },
              ],
              prices: [{ occurrenceId: 'B' }],
            },
          });
          // No price fence when no purchase has a price: the answer is still a verified fact for each.
          expect(yield* runPublicationBatch(purchases, tx, { outcomes: { A: 'absent', B: 'absent' } })).toMatchObject({
            confirmations: 0,
            evaluations: 2,
            result: {
              kind: 'verified',
              noApplicablePrice: [{ occurrenceId: 'A' }, { occurrenceId: 'B' }],
              prices: [],
            },
          });
          // A failed evaluation is never mistaken for an absence, beside a priced or an absent purchase.
          for (const outcomes of [
            { B: 'configuration' },
            { A: 'absent', B: 'configuration' },
            { B: 'absent-elsewhere' },
          ] as const) {
            expect(yield* runPublicationBatch(purchases, tx, { outcomes })).toStrictEqual({
              confirmations: 0,
              evaluations: 2,
              result: { kind: 'unavailable' },
            });
          }
          // The price beside an absence is still withheld once its own boundary has passed at release.
          expect(
            yield* runPublicationBatch(purchases, tx, { outcomes: { B: 'absent' }, secondReturn: 100 }),
          ).toStrictEqual({ confirmations: 0, evaluations: 2, result: { kind: 'unavailable' } });
        }),
      ),
    ),
  );

  suite.effect('proves an absence again after the cut, at one instant with the prices, or answers none', () =>
    withModuleOperationExecution(
      execution,
      withTransaction((tx) =>
        Effect.gen(function* absenceAtTheCut() {
          const purchases = [
            boundableByAbsence(yield* publicationPurchase('A')),
            boundableByAbsence(yield* publicationPurchase('B')),
          ] as const;
          // A is proven absent at 55, before B's price at 60: the answer's instant is 60, so A is proven again after it.
          const early = { firstReturn: 55, outcomes: { A: 'absent' } } as const;
          // A's replay must be able to start while B's independent price fence is still open.
          const replaying = yield* Deferred.make<boolean>();
          let attempts = 0;
          const mixed = yield* runPublicationBatch(purchases, tx, {
            ...early,
            duringConfirmation: Deferred.await(replaying).pipe(Effect.asVoid),
            duringEvaluation: (id) => {
              if (id === 'A') {
                attempts += 1;
                if (attempts === 2) {
                  return Deferred.succeed(replaying, true).pipe(Effect.asVoid);
                }
              }
              return Effect.void;
            },
          });
          expect(mixed).toMatchObject({
            confirmations: 1,
            evaluations: 3,
            result: {
              kind: 'verified',
              noApplicablePrice: [
                { nextApplicabilityBoundary: instant(100), observedAt: instant(90), occurrenceId: 'A' },
              ],
              prices: [{ occurrenceId: 'B' }],
            },
          });
          // A price that started meanwhile, or any other material under the absence, is never answered as no price.
          for (const reconfirmed of ['priced', 'changed'] as const) {
            expect(yield* runPublicationBatch(purchases, tx, { ...early, reconfirmed })).toMatchObject({
              evaluations: 3,
              result: { kind: 'unavailable' },
            });
          }
          // An absence its own evaluation did not prove, here one stated before that evaluation began, answers nothing.
          expect(yield* runPublicationBatch(purchases, tx, { absentAt: 10, outcomes: { B: 'absent' } })).toStrictEqual({
            confirmations: 0,
            evaluations: 2,
            result: { kind: 'unavailable' },
          });
        }),
      ),
    ),
  );

  suite.effect('ends an absence where a price of its exact key starts', () =>
    withModuleOperationExecution(
      execution,
      withTransaction((tx) =>
        Effect.gen(function* absenceBoundary() {
          const purchases = [
            boundableByAbsence(yield* publicationPurchase('A')),
            boundableByAbsence(yield* publicationPurchase('B')),
          ] as const;
          // A price of B's key starts at 95: B has no price only until then, earlier than its lease.
          expect(
            yield* runPublicationBatch(purchases, tx, { outcomes: { B: 'absent' }, priceStartsAt: 95 }),
          ).toMatchObject({
            result: {
              kind: 'verified',
              noApplicablePrice: [{ nextApplicabilityBoundary: instant(95), occurrenceId: 'B' }],
            },
          });
          // Starting at 70, the price has started before the answer is released at 80: no stale absence is answered.
          expect(
            yield* runPublicationBatch(purchases, tx, { outcomes: { B: 'absent' }, priceStartsAt: 70 }),
          ).toMatchObject({ confirmations: 1, result: { kind: 'unavailable' } });
        }),
      ),
    ),
  );

  suite.effect('one CCC denial withholds every amount before any Pricing evaluation', () => {
    const owner = customerContext(true);
    return withModuleOperationExecution(
      execution,
      withTransaction((tx) =>
        Effect.gen(function* denied() {
          const a = yield* choice('A');
          const b = yield* choice('B');
          yield* DateTime.makeUnsafe(unitPriceFixtureEffectiveAt).pipe(DateTime.toEpochMillis, TestClock.setTime);
          const requests = [purchaseFor([a.line]), purchaseFor([b.line])];
          const result = yield* evaluateCurrentPricingAlternatives(requests, tx, scope, testCompositionRevision).pipe(
            Effect.provideService(CurrentPricingDecisionEvaluationFactory, {
              make: () => ({ evaluate: unexpected }),
              makeScoped: () => ({ confirmThrough: unexpected, prepare: unexpected }),
            }),
          );
          expect(owner.calls.map(({ headers }) => headers.get('authorization'))).toEqual(['Bearer grant-1']);
          expect(result).toStrictEqual({ kind: 'unavailable' });
        }),
      ),
    ).pipe(...owner.services);
  });

  suite.effect('two independent six-unit choices never receive the ten-unit tier of a joint purchase', () =>
    withModuleOperationExecution(execution, compareTiers),
  );
});
