import {
  defineOntosModuleManifest,
  defineTenantModuleEntrypoint,
  defineVerticalRuntimeRegistration,
  extractVerticalRuntimeSafeDescriptors,
  ONTOS_SHELL_CONTRIBUTION_ABI,
  trustVerifiedGatewayPrincipalContext,
  validateActiveApplicationCompositionSnapshot,
} from '@app/core-runtime';
import {
  STAFF_AUTHENTICATION_NAMESPACE_ID,
  staffAuthenticationNamespaceRegistryLayer,
} from '@app/core-runtime/auth/staff-authentication-namespace';
import { makeActiveApplicationCompositionService } from '@app/core-runtime/modules/active-application-composition';
import {
  makeModuleContractFixture,
  makePublishedApplicationCompositionSnapshotFixture,
} from '@app/core-runtime/testing/module-contract';
import { makeReadTestHarness } from '@app/core-runtime/testing/reads';
import { NodeCrypto } from '@effect/platform-node';
import { commerceCustomerContextManifest } from '../../vertical.manifest.ts';
import type { CurrentStorefrontApplicationResponse } from '@app/storefront-registry-contracts/current-storefront-application';
import {
  GuestStorefrontDiscoveryContextApi,
  GuestStorefrontDiscoveryContextRequestSchema,
} from '@app/commerce-customer-context-contracts/guest-storefront-discovery-context';
import {
  guestStorefrontDiscoveryContextCalls,
  guestStorefrontDiscoveryContextRead,
  runGuestStorefrontDiscoveryContext,
} from '../../src/api/guest-storefront-discovery-context.read.ts';
import type {
  GuestStorefrontDiscoveryContextRunContext,
  GuestStorefrontDiscoveryContextServices,
} from '../../src/api/guest-storefront-discovery-context.read.ts';
import type {
  EligibleMarketTuplesRequest,
  EligibleMarketTuplesResponse,
} from '@app/commerce-market-catalog/api/client';
import type {
  ResolveCommerceMarketRequest,
  ResolveCommerceMarketResponse,
} from '@app/commerce-market-catalog-contracts/resolve-commerce-market';
import { EligibleMarketTuplesResponseSchema } from '@app/commerce-market-catalog/api/client';
import { ResolveCommerceMarketResponseSchema } from '@app/commerce-market-catalog-contracts/resolve-commerce-market';
import { CallForbiddenSchema, CallUnavailableSchema, RequestExecutionSchema } from '@app/core-runtime/sdk';
import type { CallOutcome } from '@app/core-runtime/sdk';
import { makeExecutionStandIn } from '@app/core-runtime/testing/sdk';
import { Layer, DateTime, Deferred, Effect, Option, Schema } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect, it } from 'effect-rstest';

import { MarketBootstrapPolicyBatchCurrentResponseSchema } from '../../shared/domain/customer-commerce-policy-administration.ts';
import type { MarketBootstrapPolicyBatchCurrentResponse } from '../../shared/domain/customer-commerce-policy-administration.ts';
import { MarketBootstrapDependencyUnavailable } from '../../shared/domain/market-bootstrap-dependency.ts';
import {
  MarketBootstrapResolutionRequestSchema,
  resolveMarketBootstrapPolicy,
} from '../../shared/domain/market-bootstrap-resolution.ts';
import {
  marketBootstrapResolutionCalls,
  runMarketBootstrapResolution,
} from '../../src/api/market-bootstrap-resolution.read.ts';
import type {
  MarketBootstrapResolutionRunContext,
  MarketBootstrapResolutionServices,
} from '../../src/api/market-bootstrap-resolution.read.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

/* oxlint-disable anti-slop/no-conditional-empty-object-spread -- Test fixtures preserve exact optional schema fields. */

const tenantId = '11111111-1111-4111-8111-111111111111';
const sellerOneId = '22222222-2222-4222-8222-222222222221';
const sellerTwoId = '22222222-2222-4222-8222-222222222222';
const storefrontId = 'shop-b2b';
const storefrontApplicationId = 'c8888888-8888-4888-8888-88888888888a';
const evaluatedAt = '2030-06-01T00:00:00.000Z';
const evaluatedAtInstant = Schema.decodeUnknownSync(Schema.DateTimeUtcFromString)(evaluatedAt);
const catalogBoundary = '2030-09-01T00:00:00.000Z';
const marketBoundary = '2030-08-01T00:00:00.000Z';
const policyBoundary = '2030-07-01T00:00:00.000Z';
const marketSnapshotRevision = 'market-eligibility:v1:17';

type CompleteEligibleMarketResponse = Extract<
  EligibleMarketTuplesResponse,
  { readonly outcome: 'ELIGIBLE_MARKET_TUPLES' }
>;
type EligibleMarketTuple = CompleteEligibleMarketResponse['tuples'][number];
type ResolvedMarketResponse = Extract<ResolveCommerceMarketResponse, { readonly outcome: 'MARKET_RESOLVED' }>;
type PolicyCandidate = MarketBootstrapPolicyBatchCurrentResponse['sellers'][number]['candidates'][number];

const storefrontRef = { appId: storefrontId, tenantId } as const;
const sellerRef = (resourceId: string) => ({
  moduleId: 'core.identity' as const,
  resourceId,
  resourceType: 'core.identity.legal-entity' as const,
  tenantId,
});
const marketRef = (resourceId: string) => ({
  moduleId: 'commerce.market-catalog' as const,
  resourceId,
  resourceType: 'commerce.market-catalog.market' as const,
  tenantId,
});
const tuple = (index: 1 | 2, sellerId = sellerOneId): EligibleMarketTuple => ({
  associationRef: {
    moduleId: 'commerce.market-catalog',
    resourceId: `40000000-0000-4000-8000-00000000000${index}`,
    resourceType: 'commerce.market-catalog.storefront-association',
    tenantId,
  },
  associationRevision: index,
  channel: 'B2B',
  marketDefinitionRevisionRef: {
    moduleId: 'commerce.market-catalog',
    resourceId: `50000000-0000-4000-8000-00000000000${index}`,
    resourceType: 'commerce.market-catalog.market-definition-revision',
    tenantId,
  },
  marketRef: marketRef(`60000000-0000-4000-8000-00000000000${index}`),
  sellingLegalEntityRef: sellerRef(sellerId),
  supportedLocales: ['cs-CZ'],
});
const firstTuple = tuple(1);
const secondTuple = tuple(2, sellerTwoId);

const bootstrapRequest = (overrides: Partial<typeof MarketBootstrapResolutionRequestSchema.Encoded> = {}) =>
  Schema.decodeUnknownSync(MarketBootstrapResolutionRequestSchema)({
    channel: 'B2B',
    storefrontRef,
    ...overrides,
  });

const eligible = (
  tuples: readonly EligibleMarketTuple[],
  nextApplicabilityBoundary?: string,
): CompleteEligibleMarketResponse => {
  const response = Schema.decodeUnknownSync(EligibleMarketTuplesResponseSchema)({
    completenessEvidence: {
      ...(nextApplicabilityBoundary === undefined ? {} : { nextApplicabilityBoundary }),
      observedAt: evaluatedAt,
      ownerRevision: marketSnapshotRevision,
      scope: { kind: 'EXACT_PREDICATE', predicateRef: 'market-catalog:shop-b2b:B2B:all-sellers' },
    },
    effectiveAt: evaluatedAt,
    evaluatedAt,
    ...(nextApplicabilityBoundary === undefined ? {} : { nextApplicabilityBoundary }),
    outcome: 'ELIGIBLE_MARKET_TUPLES',
    tuples,
  });
  if (response.outcome !== 'ELIGIBLE_MARKET_TUPLES') {
    throw new Error('Expected a complete eligible Market tuple fixture');
  }
  return response;
};

const resolved = (
  selectedTuple: EligibleMarketTuple,
  selectionSource: 'BOOTSTRAP_DEFAULT' | 'EXPLICIT' | 'SOLE_ELIGIBLE',
  nextApplicabilityBoundary?: string,
  ownerRevision = marketSnapshotRevision,
): ResolvedMarketResponse => {
  const response = Schema.decodeUnknownSync(ResolveCommerceMarketResponseSchema)({
    associationRevision: selectedTuple.associationRevision,
    completenessEvidence: {
      ...(nextApplicabilityBoundary === undefined ? {} : { nextApplicabilityBoundary }),
      observedAt: evaluatedAt,
      ownerRevision,
      scope: { kind: 'EXACT_PREDICATE', predicateRef: 'market-catalog:shop-b2b:B2B:all-sellers' },
    },
    effectiveAt: evaluatedAt,
    evaluatedAt,
    marketDefinitionRevisionRef: selectedTuple.marketDefinitionRevisionRef,
    ...(nextApplicabilityBoundary === undefined ? {} : { nextApplicabilityBoundary }),
    outcome: 'MARKET_RESOLVED',
    selectedTuple,
    selectionSource,
  });
  if (response.outcome !== 'MARKET_RESOLVED') {
    throw new Error('Expected a resolved Market fixture');
  }
  return response;
};

const selectionRequired = (
  choices: readonly [EligibleMarketTuple, EligibleMarketTuple],
): ResolveCommerceMarketResponse =>
  Schema.decodeUnknownSync(ResolveCommerceMarketResponseSchema)({
    choices,
    completenessEvidence: {
      observedAt: evaluatedAt,
      ownerRevision: 'market-catalog:resolution:18',
      scope: { kind: 'EXACT_PREDICATE', predicateRef: 'market-catalog:shop-b2b:B2B:all-sellers' },
    },
    effectiveAt: evaluatedAt,
    evaluatedAt,
    outcome: 'MARKET_SELECTION_REQUIRED',
  });

const policyCandidate = (
  policyRevisionId: string,
  scope: PolicyCandidate['scope'],
  selectedTuple: EligibleMarketTuple = firstTuple,
): PolicyCandidate => ({
  defaultTuple: {
    channelId: selectedTuple.channel,
    commerceMarketId: selectedTuple.marketRef.resourceId,
    sellingLegalEntityId: selectedTuple.sellingLegalEntityRef.resourceId,
  },
  policyRevisionId,
  scope,
});

const sellerScope = (sellingLegalEntityId = sellerOneId) =>
  ({ kind: 'SELLER', sellingLegalEntityId }) satisfies PolicyCandidate['scope'];
const channelScope = (sellingLegalEntityId = sellerOneId) =>
  ({ channelId: 'B2B', kind: 'CHANNEL_SELLER', sellingLegalEntityId }) satisfies PolicyCandidate['scope'];
const storefrontScope = (sellingLegalEntityId = sellerOneId) =>
  ({
    channelId: 'B2B',
    kind: 'STOREFRONT_CHANNEL_SELLER',
    sellingLegalEntityId,
    storefrontId,
  }) satisfies PolicyCandidate['scope'];

const partition = (
  sellingLegalEntityId: string,
  candidates: readonly PolicyCandidate[],
  nextApplicabilityBoundary?: string,
) => ({
  candidates,
  completeness: {
    observedAt: evaluatedAt,
    ownerRevision: `market-bootstrap:${sellingLegalEntityId}`,
    scope: {
      kind: 'EXACT_PREDICATE' as const,
      predicateRef: `commerce.customer-context.market-bootstrap:${sellingLegalEntityId}`,
    },
    ...(nextApplicabilityBoundary === undefined ? {} : { nextApplicabilityBoundary }),
  },
  sellingLegalEntityId,
});

const policy = (sellers: readonly ReturnType<typeof partition>[]): MarketBootstrapPolicyBatchCurrentResponse =>
  Schema.decodeUnknownSync(MarketBootstrapPolicyBatchCurrentResponseSchema)({ sellers });

const scope = {
  authMethod: 'system' as const,
  correlationId: 'market-bootstrap-test',
  legalEntityId: sellerOneId,
  principalId: '33333333-3333-4333-8333-333333333333',
  tenantId,
  trustedStorefrontId: storefrontId,
};

/** What the Market owner and the bootstrap policy owner answer in one scenario. */
interface MarketBootstrapScenario extends MarketBootstrapResolutionServices {
  readonly loadEligibleTuples: (
    input: EligibleMarketTuplesRequest,
  ) => Effect.Effect<EligibleMarketTuplesResponse, MarketBootstrapDependencyUnavailable>;
  readonly resolveMarket: (
    input: ResolveCommerceMarketRequest,
  ) => Effect.Effect<ResolveCommerceMarketResponse, MarketBootstrapDependencyUnavailable>;
}

/** A Market owner answer as Core's call reports it: the decoded answer, or unavailable. */
const asCallOutcome = <Value>(
  answer: Effect.Effect<Value, MarketBootstrapDependencyUnavailable>,
): Effect.Effect<CallOutcome<Value>> =>
  answer.pipe(
    Effect.map((value): CallOutcome<Value> => ({ _tag: 'Ok', value })),
    Effect.catchTag('MARKET_BOOTSTRAP_DEPENDENCY_UNAVAILABLE', ({ reason }) =>
      Effect.succeed(CallUnavailableSchema.make({ reason, retryable: true })),
    ),
  );

/**
 * Core's capability stand-ins over one scenario: the two Market calls answer from the scenario, every
 * transaction gets its policy owner. A call while a transaction is open dies, as it does in Core.
 */
const bootstrapHarness = (scenario: MarketBootstrapScenario) => {
  const standIn = makeExecutionStandIn(marketBootstrapResolutionCalls, {
    answers: {
      eligibleTuples: (input) => asCallOutcome(scenario.loadEligibleTuples(input)),
      resolveMarket: (input) => asCallOutcome(scenario.resolveMarket(input)),
    },
    operationAt: evaluatedAtInstant,
    services: () => ({ loadPolicyCandidates: scenario.loadPolicyCandidates }),
  });
  const context: MarketBootstrapResolutionRunContext = {
    access: {},
    call: standIn.call,
    execution: {
      compositionRevision: 'composition-revision-1',
      identity: RequestExecutionSchema.make({ via: 'system' }),
      operationKey: 'commerce.customer-context.api.market-bootstrap-resolution',
      owningModuleKey: 'commerce.customer-context',
    },
    readKey: 'commerce.customer-context.api.market-bootstrap-resolution',
    scope,
    transaction: standIn.transaction,
  };
  return {
    context,
    steps: () => standIn.steps.map((step) => step.kind),
  };
};

const bootstrapContext = (scenario: MarketBootstrapScenario) => bootstrapHarness(scenario).context;

describe('Market bootstrap policy resolution', () => {
  it('selects Storefront + Channel + Seller over Channel + Seller over Seller', () => {
    const decision = resolveMarketBootstrapPolicy(
      bootstrapRequest(),
      eligible([firstTuple]),
      policy([
        partition(sellerOneId, [
          policyCandidate('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1', sellerScope()),
          policyCandidate('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2', channelScope()),
          policyCandidate('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3', storefrontScope()),
        ]),
      ]),
      evaluatedAtInstant,
    );

    expect(decision).toMatchObject({
      evidence: {
        selectedPolicyRevisionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3',
        status: 'APPLIED',
      },
      kind: 'DEFAULT',
    });
  });

  it('applies a Channel + Seller default across eligible Storefront contexts', () => {
    const decision = resolveMarketBootstrapPolicy(
      bootstrapRequest({ storefrontRef: { appId: 'another-shop', tenantId } }),
      eligible([firstTuple]),
      policy([partition(sellerOneId, [policyCandidate('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2', channelScope())])]),
      evaluatedAtInstant,
    );

    expect(decision).toMatchObject({
      evidence: { selectedPolicyRevisionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2' },
      kind: 'DEFAULT',
    });
  });

  it('falls through only to the highest applicable Market-free rank', () => {
    const wrongStorefront = policyCandidate('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3', {
      ...storefrontScope(),
      storefrontId: 'another-shop',
    });
    const wrongChannel = policyCandidate('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2', {
      ...channelScope(),
      channelId: 'B2C',
    });
    const decision = resolveMarketBootstrapPolicy(
      bootstrapRequest(),
      eligible([firstTuple]),
      policy([
        partition(sellerOneId, [
          policyCandidate('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1', sellerScope()),
          {
            ...wrongChannel,
            defaultTuple: { ...wrongChannel.defaultTuple, channelId: 'B2C' },
          },
          wrongStorefront,
        ]),
      ]),
      evaluatedAtInstant,
    );

    expect(decision).toMatchObject({
      evidence: { selectedPolicyRevisionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1' },
      kind: 'DEFAULT',
    });
  });

  it('distinguishes missing policy, same-rank conflict, and an ineligible configured default', () => {
    const completeEligible = eligible([firstTuple]);
    expect(
      resolveMarketBootstrapPolicy(
        bootstrapRequest(),
        completeEligible,
        policy([partition(sellerOneId, [])]),
        evaluatedAtInstant,
      ),
    ).toMatchObject({ evidence: { status: 'MISSING' }, kind: 'NONE' });

    expect(
      resolveMarketBootstrapPolicy(
        bootstrapRequest(),
        completeEligible,
        policy([
          partition(sellerOneId, [
            policyCandidate('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1', channelScope()),
            policyCandidate('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2', channelScope()),
          ]),
        ]),
        evaluatedAtInstant,
      ),
    ).toMatchObject({ evidence: { status: 'INCONSISTENT' }, kind: 'CONFLICT' });

    expect(
      resolveMarketBootstrapPolicy(
        bootstrapRequest(),
        completeEligible,
        policy([
          partition(sellerTwoId, [
            policyCandidate('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3', sellerScope(sellerTwoId), secondTuple),
          ]),
        ]),
        evaluatedAtInstant,
      ),
    ).toMatchObject({ evidence: { status: 'BROKEN' }, kind: 'BROKEN' });
  });

  it('makes Market-dependent bootstrap scope impossible through the schema', () => {
    expect(() =>
      Schema.decodeUnknownSync(MarketBootstrapPolicyBatchCurrentResponseSchema)({
        sellers: [
          partition(sellerOneId, [
            {
              ...policyCandidate('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1', sellerScope()),
              scope: {
                channelId: 'B2B',
                commerceMarketId: firstTuple.marketRef.resourceId,
                // @ts-expect-error -- Bootstrap policy deliberately rejects Market-dependent scopes.
                kind: 'MARKET_CHANNEL_SELLER',
                sellingLegalEntityId: sellerOneId,
              },
            },
          ]),
        ],
      }),
    ).toThrow();
  });
});

describe('Governed Market bootstrap resolution', () => {
  it.effect('preserves valid and invalid explicit selections without loading policy or falling back', () =>
    Effect.gen(function* explicitSelectionIsFinal() {
      const explicitRequest = bootstrapRequest({
        explicitSelection: {
          marketRef: firstTuple.marketRef,
          sellingLegalEntityRef: firstTuple.sellingLegalEntityRef,
        },
      });
      const explicitOutcomes: readonly ResolveCommerceMarketResponse[] = [
        resolved(firstTuple, 'EXPLICIT'),
        yield* Schema.decodeUnknownEffect(ResolveCommerceMarketResponseSchema)({
          outcome: 'MARKET_NOT_ALLOWED_FOR_STOREFRONT',
          reason: 'The explicitly selected Market is not eligible for this Storefront',
        }),
      ];

      for (const explicitOutcome of explicitOutcomes) {
        let policyCalls = 0;
        let observedRequest: ResolveCommerceMarketRequest | undefined;
        const result = yield* runMarketBootstrapResolution(
          explicitRequest,
          bootstrapContext({
            loadEligibleTuples: () => Effect.succeed(eligible([firstTuple, secondTuple])),
            loadPolicyCandidates: () => {
              policyCalls += 1;
              return Effect.die('Explicit resolution must not load bootstrap policy');
            },
            resolveMarket: (input) => {
              observedRequest = input;
              return Effect.succeed(explicitOutcome);
            },
          }),
        );

        expect(result.result.marketResolution).toEqual(explicitOutcome);
        expect(result.result.policyEvidence.status).toBe('NOT_EVALUATED_EXPLICIT');
        expect(policyCalls).toBe(0);
        expect(observedRequest?.bootstrapDefault).toBeUndefined();
      }
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('overlaps explicit Market reads but never admits a resolution without eligibility', () =>
    Effect.gen(function* explicitMarketOutage() {
      const started = yield* Deferred.make<boolean>();
      const result = yield* runMarketBootstrapResolution(
        bootstrapRequest({
          explicitSelection: {
            marketRef: firstTuple.marketRef,
            sellingLegalEntityRef: firstTuple.sellingLegalEntityRef,
          },
        }),
        bootstrapContext({
          loadEligibleTuples: () =>
            Deferred.await(started).pipe(
              Effect.andThen(
                Effect.fail(
                  new MarketBootstrapDependencyUnavailable({
                    dependency: 'MARKET',
                    reason: 'Eligibility unavailable',
                    retryable: true,
                  }),
                ),
              ),
            ),
          loadPolicyCandidates: () => Effect.die('Explicit selection must not load a default'),
          resolveMarket: () => Deferred.succeed(started, true).pipe(Effect.as(resolved(firstTuple, 'EXPLICIT'))),
        }),
      );
      expect(result.result.marketResolution.outcome).toBe('MARKET_ELIGIBILITY_UNAVAILABLE');
      expect(result.result.policyEvidence.status).toBe('NOT_EVALUATED_MARKET_UNAVAILABLE');
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('uses SOLE_ELIGIBLE for one complete tuple when no bootstrap policy exists', () =>
    Effect.gen(function* soleEligibleWithoutPolicy() {
      let observedRequest: ResolveCommerceMarketRequest | undefined;
      const result = yield* runMarketBootstrapResolution(
        bootstrapRequest(),
        bootstrapContext({
          loadEligibleTuples: () => Effect.succeed(eligible([firstTuple])),
          loadPolicyCandidates: () => Effect.succeed(policy([partition(sellerOneId, [])])),
          resolveMarket: (input) => {
            observedRequest = input;
            return Effect.succeed(resolved(firstTuple, 'SOLE_ELIGIBLE'));
          },
        }),
      );

      expect(result.result.marketResolution).toMatchObject({
        outcome: 'MARKET_RESOLVED',
        selectionSource: 'SOLE_ELIGIBLE',
      });
      expect(result.result.policyEvidence.status).toBe('MISSING');
      expect(observedRequest?.bootstrapDefault).toBeUndefined();
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('returns MARKET_SELECTION_REQUIRED for a complete multi-Market set without policy', () =>
    Effect.gen(function* selectionRequiredWithoutPolicy() {
      const result = yield* runMarketBootstrapResolution(
        bootstrapRequest(),
        bootstrapContext({
          loadEligibleTuples: () => Effect.succeed(eligible([firstTuple, secondTuple])),
          loadPolicyCandidates: () => Effect.succeed(policy([partition(sellerOneId, []), partition(sellerTwoId, [])])),
          resolveMarket: () => Effect.succeed(selectionRequired([firstTuple, secondTuple])),
        }),
      );

      expect(result.result.marketResolution).toMatchObject({ outcome: 'MARKET_SELECTION_REQUIRED' });
      expect(result.result.policyEvidence.status).toBe('MISSING');
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('turns a Market owner outage into a retryable legitimate outcome without consulting policy', () =>
    Effect.gen(function* marketOutage() {
      let policyCalled = false;
      const result = yield* runMarketBootstrapResolution(
        bootstrapRequest(),
        bootstrapContext({
          loadEligibleTuples: () =>
            Effect.fail(
              new MarketBootstrapDependencyUnavailable({
                dependency: 'MARKET',
                reason: 'Catalog is unavailable',
                retryable: true,
              }),
            ),
          loadPolicyCandidates: () => {
            policyCalled = true;
            return Effect.die('Market outage must short-circuit policy resolution');
          },
          resolveMarket: () => Effect.die('Market outage must short-circuit final resolution'),
        }),
      );

      expect(result.result.eligibleMarketResponse).toMatchObject({
        outcome: 'MARKET_ELIGIBILITY_UNAVAILABLE',
        retryable: true,
      });
      expect(result.result.marketResolution).toMatchObject({
        outcome: 'MARKET_ELIGIBILITY_UNAVAILABLE',
        retryable: true,
      });
      expect(result.result.policyEvidence.status).toBe('NOT_EVALUATED_MARKET_UNAVAILABLE');
      expect(policyCalled).toBe(false);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('fails closed when the Current bootstrap policy owner is unavailable', () =>
    Effect.gen(function* policyOutage() {
      let resolveCalled = false;
      const result = yield* runMarketBootstrapResolution(
        bootstrapRequest(),
        bootstrapContext({
          loadEligibleTuples: () => Effect.succeed(eligible([firstTuple])),
          loadPolicyCandidates: () =>
            Effect.fail(
              new MarketBootstrapDependencyUnavailable({
                dependency: 'POLICY',
                reason: 'Policy store is unavailable',
                retryable: true,
              }),
            ),
          resolveMarket: () => {
            resolveCalled = true;
            return Effect.die('Unverifiable policy must not permit Market resolution');
          },
        }),
      );

      expect(result.result.marketResolution).toMatchObject({
        outcome: 'MARKET_ELIGIBILITY_UNAVAILABLE',
        retryable: true,
      });
      expect(result.result.policyEvidence.status).toBe('UNVERIFIABLE');
      expect(resolveCalled).toBe(false);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('passes one valid configured default to the Market owner', () =>
    Effect.gen(function* validBootstrapDefault() {
      let observedRequest: ResolveCommerceMarketRequest | undefined;
      const policyRevisionId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
      const result = yield* runMarketBootstrapResolution(
        bootstrapRequest(),
        bootstrapContext({
          loadEligibleTuples: () => Effect.succeed(eligible([firstTuple, secondTuple])),
          loadPolicyCandidates: () =>
            Effect.succeed(
              policy([
                partition(sellerOneId, [policyCandidate(policyRevisionId, sellerScope())]),
                partition(sellerTwoId, []),
              ]),
            ),
          resolveMarket: (input) => {
            observedRequest = input;
            return Effect.succeed(resolved(firstTuple, 'BOOTSTRAP_DEFAULT'));
          },
        }),
      );

      expect(observedRequest?.bootstrapDefault).toEqual({
        marketRef: firstTuple.marketRef,
        policyRevision: policyRevisionId,
        sellingLegalEntityRef: firstTuple.sellingLegalEntityRef,
      });
      expect(result.result.marketResolution).toMatchObject({
        outcome: 'MARKET_RESOLVED',
        selectionSource: 'BOOTSTRAP_DEFAULT',
      });
      expect(result.result.policyEvidence).toMatchObject({
        selectedPolicyRevisionId: policyRevisionId,
        status: 'APPLIED',
      });
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('uses the actual evaluation instant and publishes the earliest owner boundary with evidence', () =>
    Effect.gen(function* authoritativeTimeAndBoundary() {
      yield* TestClock.setTime(Date.parse(evaluatedAt));
      let eligibleAt = '';
      let policyAt = '';
      let marketAt = '';
      const result = yield* runMarketBootstrapResolution(
        bootstrapRequest(),
        bootstrapContext({
          loadEligibleTuples: (input) => {
            eligibleAt = DateTime.formatIso(input.effectiveAt);
            return Effect.succeed(eligible([firstTuple], catalogBoundary));
          },
          loadPolicyCandidates: (_sellerIds, at) => {
            policyAt = at;
            return Effect.succeed(
              policy([
                partition(
                  sellerOneId,
                  [policyCandidate('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1', sellerScope())],
                  policyBoundary,
                ),
              ]),
            );
          },
          resolveMarket: (input) => {
            marketAt = DateTime.formatIso(input.effectiveAt);
            return Effect.succeed(resolved(firstTuple, 'BOOTSTRAP_DEFAULT', marketBoundary));
          },
        }),
      );

      expect({ eligibleAt, marketAt, policyAt }).toEqual({
        eligibleAt: evaluatedAt,
        marketAt: evaluatedAt,
        policyAt: evaluatedAt,
      });
      expect(result.evidence).toEqual({ resultCount: 1 });
      expect(DateTime.formatIso(result.result.evaluatedAt)).toBe(evaluatedAt);
      expect(
        result.result.nextApplicabilityBoundary === undefined
          ? undefined
          : DateTime.formatIso(result.result.nextApplicabilityBoundary),
      ).toBe(policyBoundary);
      expect(DateTime.formatIso(result.result.policyEvidence.evaluatedAt)).toBe(evaluatedAt);
      expect(result.result.policyEvidence.status).toBe('APPLIED');
    }).pipe(withStandInDatabaseClock),
  );
});

describe('Market bootstrap resolution on the SDK kernel', () => {
  it.effect('answers a retryable Market outcome for every resolution call outcome other than an answer', () =>
    Effect.gen(function* resolutionWithoutAnswer() {
      const fixture = bootstrapHarness({
        loadEligibleTuples: () => Effect.succeed(eligible([firstTuple])),
        loadPolicyCandidates: () => Effect.succeed(policy([partition(sellerOneId, [])])),
        resolveMarket: () =>
          Effect.fail(
            new MarketBootstrapDependencyUnavailable({ dependency: 'MARKET', reason: 'Owner down', retryable: true }),
          ),
      });
      const result = yield* runMarketBootstrapResolution(bootstrapRequest(), fixture.context);

      expect(result.result.marketResolution).toMatchObject({
        outcome: 'MARKET_ELIGIBILITY_UNAVAILABLE',
        reason: expect.any(String),
        retryable: true,
      });
      expect(result.result.policyEvidence.status).toBe('MISSING');
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('denies a Storefront outside the trusted scope before any call or transaction', () =>
    Effect.gen(function* outsideScope() {
      const fixture = bootstrapHarness({
        loadEligibleTuples: () => Effect.die('must not call the Market owner'),
        loadPolicyCandidates: () => Effect.die('must not load policy'),
        resolveMarket: () => Effect.die('must not call the Market owner'),
      });
      const failure = yield* Effect.flip(
        runMarketBootstrapResolution(
          bootstrapRequest({ storefrontRef: { appId: 'another-shop', tenantId } }),
          fixture.context,
        ),
      );
      expect(failure).toMatchObject({ code: 'read_permission_denied' });
      expect(fixture.steps()).toEqual([]);
    }),
  );
});
/* oxlint-enable anti-slop/no-conditional-empty-object-spread */

const guestRequest = Schema.decodeUnknownSync(GuestStorefrontDiscoveryContextRequestSchema)({
  channel: 'B2C',
  languageTag: 'cs-cz',
  marketId: firstTuple.marketRef.resourceId,
  storefrontAppId: storefrontId,
  tenantId,
});
const guestMarketProof = (
  {
    effectiveAt,
    sellingLegalEntityRestriction,
    storefrontRef: requestedStorefront,
  }: Pick<ResolveCommerceMarketRequest, 'effectiveAt' | 'storefrontRef' | 'sellingLegalEntityRestriction'>,
  stamp: ReturnType<typeof eligible>['completenessEvidence'],
) =>
  ({
    completenessEvidence: {
      ...stamp,
      scope: {
        kind: 'EXACT_PREDICATE',
        predicateRef: `market-eligibility:v1:${requestedStorefront.tenantId}:${requestedStorefront.appId}:B2C:${DateTime.formatIso(effectiveAt)}:${sellingLegalEntityRestriction?.resourceId}:guest-or-unrestricted:none:none`,
      },
    },
    guestPredicateCoveredToObservation: true,
  }) as const;

const storefrontScopeForGuest = (revision = 'a'.repeat(64)) =>
  trustVerifiedGatewayPrincipalContext(
    {
      ...scope,
      authBindingId: '55555555-5555-4555-8555-555555555555',
      authContextRef: 'unit:shop-service',
      authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
      authMethod: 'api_key',
    },
    revision,
    undefined,
    { appId: 'assortment', buildMarker: 'assortment-build', principalId: scope.principalId },
  );
const guestHarness = (
  options: {
    readonly market?: 'FOREIGN_SELLER' | 'OUTAGE' | 'SNAPSHOT_REVISED' | 'UNSUPPORTED_LANGUAGE';
    readonly registry?: 'DISABLED' | 'STALE' | 'OUTAGE';
    readonly registryAfterMarket?: 'BINDING_REVOKED' | 'BINDING_UNAVAILABLE' | 'APPLICATION_REVISED';
    readonly registryRevision?: string;
    readonly sealed?: boolean;
  } = {},
) => {
  let registryObservations = 0;
  let marketResolved = false;
  const marketTuple = {
    ...(options.market === 'FOREIGN_SELLER' ? secondTuple : firstTuple),
    channel: 'B2C' as const,
    supportedLocales: options.market === 'UNSUPPORTED_LANGUAGE' ? ['en'] : ['cs-CZ'],
  };
  const marketInputs: ResolveCommerceMarketRequest[] = [];
  const standIn = makeExecutionStandIn(guestStorefrontDiscoveryContextCalls, {
    answers: {
      currentStorefront: (input) => {
        registryObservations += 1;
        if (options.registry === 'OUTAGE') {
          return Effect.succeed(CallUnavailableSchema.make({ reason: 'Registry down', retryable: true }));
        }
        const change = marketResolved ? options.registryAfterMarket : undefined;
        if (change === 'BINDING_REVOKED') {
          return Effect.succeed(CallForbiddenSchema.make({ reason: 'Storefront client binding revoked' }));
        }
        if (change === 'BINDING_UNAVAILABLE') {
          return Effect.succeed({
            _tag: 'Ok',
            value: { ...input, outcome: 'UNAVAILABLE', reason: 'Binding authority unavailable', retryable: true },
          });
        }
        const ownerRevision =
          change === 'APPLICATION_REVISED' ? 'registry:2' : (options.registryRevision ?? 'registry:1');
        let fact: CurrentStorefrontApplicationResponse;
        if (options.registry === 'DISABLED') {
          fact = {
            ...input,
            allowedChannels: ['B2B'],
            outcome: 'CHANNEL_NOT_ALLOWED',
            ownerRevision,
            reason: 'Disabled',
          };
        } else if (options.registry === 'STALE') {
          fact = { ...input, observedAt: evaluatedAt, outcome: 'STALE', ownerRevision, reason: 'Stale' };
        } else {
          fact = {
            ...input,
            allowedChannels: ['B2C'],
            allowedOrigins: [],
            effectiveInterval: { effectiveFrom: evaluatedAt },
            lifecycle: 'ACTIVE',
            observedAt: evaluatedAt,
            outcome: 'CURRENT',
            ownerRevision,
            storefrontApplicationId,
          };
        }
        return Effect.succeed({ _tag: 'Ok', value: fact });
      },
      eligibleTuples: (input) =>
        Effect.sync(() => {
          marketInputs.push(input);
          const answer = eligible([marketTuple], marketBoundary);
          return { _tag: 'Ok', value: { ...answer, ...guestMarketProof(input, answer.completenessEvidence) } };
        }),
      resolveMarket: (input) => {
        marketInputs.push(input);
        marketResolved = true;
        if (options.market === 'OUTAGE') {
          return Effect.succeed(CallUnavailableSchema.make({ reason: 'Market down', retryable: true }));
        }
        const answer = resolved(
          marketTuple,
          'EXPLICIT',
          marketBoundary,
          options.market === 'SNAPSHOT_REVISED' ? 'market-eligibility:v1:18' : marketSnapshotRevision,
        );
        return Effect.succeed({
          _tag: 'Ok',
          value: { ...answer, ...guestMarketProof(input, answer.completenessEvidence) },
        });
      },
    },
    operationAt: evaluatedAtInstant,
    services: (): GuestStorefrontDiscoveryContextServices => ({
      loadPolicyCandidates: () => Effect.die('Explicit selection must not load policy'),
      storefrontClientAdmission: Option.some(true),
    }),
  });
  const sealedScope = storefrontScopeForGuest();
  const context: GuestStorefrontDiscoveryContextRunContext = {
    access: {},
    call: standIn.call,
    execution: {
      compositionRevision: 'a'.repeat(64),
      identity: RequestExecutionSchema.make({ via: 'person' }),
      operationKey: 'commerce.customer-context.api.guest-storefront-discovery-context',
      owningModuleKey: 'commerce.customer-context',
    },
    readKey: 'commerce.customer-context.api.guest-storefront-discovery-context',
    scope: options.sealed === false ? { ...sealedScope } : sealedScope,
    transaction: standIn.transaction,
  };
  return { context, marketInputs, registryObservations: () => registryObservations };
};

describe('Public Guest storefront discovery', () => {
  it.effect('admits only a fresh exact storefront and Market binding as anonymous Guest', () =>
    Effect.gen(function* admitsGuest() {
      yield* TestClock.setTime(Date.parse(evaluatedAt));
      const fixture = guestHarness();
      const response = yield* runGuestStorefrontDiscoveryContext(guestRequest, fixture.context);
      expect(response.result).toMatchObject({
        context: {
          channel: 'B2C',
          evaluatedAt: evaluatedAtInstant,
          guestEvidence: {
            evidenceRef: {
              moduleId: 'commerce.customer-context',
              resourceId: expect.stringMatching(/^v1:[a-f0-9]{64}$/u),
              resourceType: 'commerce.customer-context.guest-storefront-discovery-admission',
              tenantId,
            },
            ownerModuleId: 'commerce.customer-context',
          },
          languageTag: 'cs-CZ',
          marketId: firstTuple.marketRef.resourceId,
          nextApplicabilityBoundary: DateTime.makeUnsafe(marketBoundary),
          sellingLegalEntityId: sellerOneId,
          storefrontAppId: storefrontId,
          subject: { kind: 'GUEST', subjectRef: expect.stringMatching(/^v1:[a-f0-9]{64}$/u) },
          tenantId,
        },
        outcome: 'ADMITTED',
      });
      expect(fixture.marketInputs).toHaveLength(2);
      for (const request of fixture.marketInputs) {
        expect(request.subject).toMatchObject({
          kind: 'GUEST',
          subjectRef: expect.stringMatching(/^v1:[a-f0-9]{64}$/u),
        });
        expect(request.sellingLegalEntityRestriction).toEqual(sellerRef(sellerOneId));
        expect(request.storefrontRef).toEqual(storefrontRef);
      }
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('keeps the public subject stable while binding admission evidence to the exact owner revision', () =>
    Effect.gen(function* stableGuest() {
      yield* TestClock.setTime(Date.parse(evaluatedAt));
      const first = yield* runGuestStorefrontDiscoveryContext(guestRequest, guestHarness().context);
      const revised = yield* runGuestStorefrontDiscoveryContext(
        guestRequest,
        guestHarness({ registryRevision: 'registry:2' }).context,
      );
      if (first.result.outcome !== 'ADMITTED' || revised.result.outcome !== 'ADMITTED') {
        yield* Effect.die('Both current owner revisions must admit');
        return;
      }
      expect(first.result.context.subject).toEqual(revised.result.context.subject);
      expect(first.result.context.guestEvidence.evidenceRef.resourceId).not.toBe(
        revised.result.context.guestEvidence.evidenceRef.resourceId,
      );
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('rejects copied gateway scope and foreign Storefront selectors before contacting owners', () =>
    Effect.gen(function* rejectsForeignGuest() {
      const copied = guestHarness({ sealed: false });
      const foreign = guestHarness();
      for (const { fixture, input } of [
        { fixture: copied, input: guestRequest },
        { fixture: foreign, input: { ...guestRequest, storefrontAppId: 'another-shop' } },
        { fixture: foreign, input: { ...guestRequest, channel: 'B2B' as const } },
        { fixture: foreign, input: { ...guestRequest, tenantId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' } },
      ]) {
        const answer = yield* runGuestStorefrontDiscoveryContext(input, fixture.context);
        expect(answer.result).toEqual(
          fixture === copied ? { outcome: 'UNAVAILABLE', retryable: true } : { outcome: 'DENIED' },
        );
        expect(fixture.registryObservations()).toBe(0);
      }
    }),
  );

  it.effect('separates changed or disabled owner facts from retryable owner outages', () =>
    Effect.gen(function* separatesOwnerFailures() {
      yield* TestClock.setTime(Date.parse(evaluatedAt));
      for (const options of [
        { registry: 'DISABLED' },
        { market: 'FOREIGN_SELLER' },
        { market: 'UNSUPPORTED_LANGUAGE' },
      ] as const) {
        const { context } = guestHarness(options);
        const answer = yield* runGuestStorefrontDiscoveryContext(guestRequest, context);
        expect(answer.result).toEqual({ outcome: 'DENIED' });
      }
      for (const options of [{ registry: 'OUTAGE' }, { registry: 'STALE' }, { market: 'OUTAGE' }] as const) {
        const { context } = guestHarness(options);
        const answer = yield* runGuestStorefrontDiscoveryContext(guestRequest, context);
        expect(answer.result).toEqual({ outcome: 'UNAVAILABLE', retryable: true });
      }
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('refuses Market answers from two different owner snapshots as retryable unavailable', () =>
    Effect.gen(function* refusesMixedMarketSnapshots() {
      yield* TestClock.setTime(Date.parse(evaluatedAt));
      const fixture = guestHarness({ market: 'SNAPSHOT_REVISED' });
      const answer = yield* runGuestStorefrontDiscoveryContext(guestRequest, fixture.context);
      expect(answer.result).toEqual({ outcome: 'UNAVAILABLE', retryable: true });
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('does not admit from stale Registry evidence after Market resolution', () =>
    Effect.gen(function* rechecksRegistry() {
      yield* TestClock.setTime(Date.parse(evaluatedAt));
      const baseline = guestHarness();
      const admitted = yield* runGuestStorefrontDiscoveryContext(guestRequest, baseline.context);
      expect(admitted.result.outcome).toBe('ADMITTED');

      for (const [registryAfterMarket, expected] of [
        ['BINDING_REVOKED', { outcome: 'DENIED' }],
        ['BINDING_UNAVAILABLE', { outcome: 'UNAVAILABLE', retryable: true }],
        ['APPLICATION_REVISED', { outcome: 'UNAVAILABLE', retryable: true }],
      ] as const) {
        const fixture = guestHarness({ registryAfterMarket });
        const answer = yield* runGuestStorefrontDiscoveryContext(guestRequest, fixture.context);
        expect(answer.result).toEqual(expected);
      }
    }).pipe(withStandInDatabaseClock),
  );

  it('refuses caller-supplied shopper identity, seller, or evaluation time', () => {
    const decode = Schema.decodeUnknownOption(GuestStorefrontDiscoveryContextRequestSchema, {
      onExcessProperty: 'error',
    });
    for (const evidence of [
      { subject: { kind: 'RETAIL_PROFILE', subjectRef: 'buyer' } },
      { sellingLegalEntityId: sellerOneId },
      { evaluatedAt },
    ]) {
      expect(Option.isNone(decode({ ...guestRequest, ...evidence }))).toBe(true);
    }
  });
});

const discoveryComposition = Effect.gen(function* discoveryComposition() {
  const { entrypoint } = guestStorefrontDiscoveryContextRead.descriptor;
  const consumer = makeModuleContractFixture({ appId: 'commerce-customer-context', moduleId: entrypoint.moduleKey });
  const providers = Object.values(guestStorefrontDiscoveryContextCalls).map(({ operation }) => operation.provider);
  const requirements = {
    coreCapabilities: [],
    intrinsic: [],
    operations:
      commerceCustomerContextManifest.requirements?.operations?.filter(
        (item) => item.entrypointKey === entrypoint.entrypointKey,
      ) ?? [],
    schemaVersion: '1' as const,
  };
  const operationContracts =
    commerceCustomerContextManifest.publicSurface.operationContracts?.filter(
      ({ registration }) => registration === guestStorefrontDiscoveryContextRead,
    ) ?? [];
  const host = defineVerticalRuntimeRegistration({
    actions: [],
    manifest: defineOntosModuleManifest({
      ...consumer.manifest,
      publicSurface: {
        ...consumer.manifest.publicSurface,
        actions: [],
        api: { 'guest-storefront-discovery-context': GuestStorefrontDiscoveryContextApi },
        components: {},
        operationContracts,
      },
      requirements,
    }),
    outboxWorkers: [],
    reads: [guestStorefrontDiscoveryContextRead],
  });
  const owner = extractVerticalRuntimeSafeDescriptors(host);
  const contracts = [
    {
      ...consumer,
      manifest: {
        ...consumer.manifest,
        publicSurface: {
          ...consumer.manifest.publicSurface,
          api: [
            {
              key: 'commerce.customer-context.guest-storefront-discovery-context',
              operationKeys: ['guestStorefrontDiscoveryContext.execute'],
            },
          ],
          operationContracts: owner.operationContracts,
        },
        requirements,
      },
    },
    ...[
      { appId: 'storefront-registry', moduleId: 'commerce.storefront-registry' },
      { appId: 'commerce-market-catalog', moduleId: 'commerce.market-catalog' },
    ].map(({ appId, moduleId }) => {
      const module = makeModuleContractFixture({ appId, moduleId });
      const operations = providers
        .filter((provider) => provider.moduleId === moduleId)
        .map((provider) => ({
          apiKey: `${moduleId}.current`,
          entrypoint: defineTenantModuleEntrypoint({
            access: 'read',
            authorization: { kind: 'protected' },
            entrypointKey: provider.entrypointKey,
            moduleKey: moduleId,
            role: 'api',
          }),
          operationKey: provider.entrypointKey,
          schemaVersion: provider.schemaVersion,
        }));
      return {
        ...module,
        manifest: {
          ...module.manifest,
          publicSurface: {
            ...module.manifest.publicSurface,
            api: [{ key: `${moduleId}.current`, operationKeys: operations.map(({ operationKey }) => operationKey) }],
            operationContracts: operations,
          },
        },
      };
    }),
  ];
  const receiverDeployment = { appId: 'shell-super-app', buildMarker: 'guest-discovery-shell' } as const;
  const snapshot = yield* makePublishedApplicationCompositionSnapshotFixture({
    contractInputs: contracts,
    publishedShellRuntime: {
      document: JSON.stringify({
        contributionAbi: ONTOS_SHELL_CONTRIBUTION_ABI,
        coreCapabilities: [],
        deployment: receiverDeployment,
        schemaVersion: '2',
      }),
      receiverDeployment,
    },
    validityMs: 3_600_000,
  }).pipe(Effect.flatMap(validateActiveApplicationCompositionSnapshot));
  return { deployment: consumer.deployment, host, snapshot };
});

const guestCompositionScenario = Effect.gen(function* guestComposition() {
  const { deployment, host, snapshot } = yield* discoveryComposition;
  const { revision } = snapshot.composition;
  const principal = storefrontScopeForGuest(revision);
  const marketTuple = { ...firstTuple, channel: 'B2C' as const, supportedLocales: ['cs-CZ'] };
  const callContext = { ...principal, correlationId: scope.correlationId };
  const harness = yield* makeReadTestHarness({
    access: 'allowed',
    applicationComposition: makeActiveApplicationCompositionService(Effect.succeed(snapshot)),
    compositionRevision: revision,
    executeOwnerQuery: () => Effect.die('Explicit Guest discovery has no local business query'),
    expectedDeployment: deployment,
    moduleCallRoute: {
      send: ({ encodedInput, operation }) =>
        Effect.gen(function* send() {
          const provider = operation.provider.entrypointKey;
          if (provider === guestStorefrontDiscoveryContextCalls.currentStorefront.operation.provider.entrypointKey) {
            const request = yield* Schema.decodeUnknownEffect(
              guestStorefrontDiscoveryContextCalls.currentStorefront.operation.request,
            )(encodedInput).pipe(Effect.orDie);
            return {
              _tag: 'Answered' as const,
              encoded: {
                ...request,
                allowedChannels: ['B2C'],
                allowedOrigins: [],
                effectiveInterval: { effectiveFrom: request.effectiveAt },
                lifecycle: 'ACTIVE',
                observedAt: request.effectiveAt,
                outcome: 'CURRENT',
                ownerRevision: 'registry:1',
                storefrontApplicationId,
              },
            };
          }
          if (provider === guestStorefrontDiscoveryContextCalls.eligibleTuples.operation.provider.entrypointKey) {
            const request = yield* Schema.decodeUnknownEffect(
              guestStorefrontDiscoveryContextCalls.eligibleTuples.operation.request,
            )(encodedInput).pipe(Effect.orDie);
            const at = request.effectiveAt;
            const answer = eligible([marketTuple]);
            return {
              _tag: 'Answered' as const,
              encoded: yield* Schema.encodeEffect(EligibleMarketTuplesResponseSchema)({
                ...answer,
                ...guestMarketProof(request, { ...answer.completenessEvidence, observedAt: at }),
                effectiveAt: at,
                evaluatedAt: at,
              }).pipe(Effect.orDie),
            };
          }
          const request = yield* Schema.decodeUnknownEffect(
            guestStorefrontDiscoveryContextCalls.resolveMarket.operation.request,
          )(encodedInput).pipe(Effect.orDie);
          const at = request.effectiveAt;
          const answer = resolved(marketTuple, 'EXPLICIT');
          return {
            _tag: 'Answered' as const,
            encoded: yield* Schema.encodeEffect(ResolveCommerceMarketResponseSchema)({
              ...answer,
              ...guestMarketProof(request, { ...answer.completenessEvidence, observedAt: at }),
              effectiveAt: at,
              evaluatedAt: at,
            }).pipe(Effect.orDie),
          };
        }),
    },
    operationTime: yield* DateTime.nowAsDate,
    ownerAuthorizationDecision: 'allowed',
    ownerRegistration: host,
    permissionDecision: 'denied',
    scope: callContext,
    scopeAccess: 'allowed',
    selectedWorkloads: ['commerce.storefront-client'],
  });
  const result = yield* harness.runtime.runRead({
    audience: 'commerce-customer-context',
    input: guestRequest,
    principal,
    registration: guestStorefrontDiscoveryContextRead,
    transport: { correlationId: scope.correlationId },
  });
  expect(result).toMatchObject({
    context: {
      channel: 'B2C',
      languageTag: 'cs-CZ',
      marketId: firstTuple.marketRef.resourceId,
      sellingLegalEntityId: sellerOneId,
      storefrontAppId: storefrontId,
      subject: { kind: 'GUEST' },
      tenantId,
    },
    outcome: 'ADMITTED',
  });
  expect(harness.snapshot().routedCalls).toHaveLength(4);
  for (const call of harness.snapshot().routedCalls) {
    expect(call.execution.callerSource.principal).toMatchObject({
      authMethod: 'api_key',
      legalEntityId: sellerOneId,
      principalId: principal.principalId,
      trustedStorefrontId: storefrontId,
    });
  }
});

it.layer(NodeCrypto.layer)('Guest discovery through Core admission and declared owner routes', (suite) => {
  suite.effect('admits through the production read without a human or shopper permission', () =>
    Effect.flatMap(
      Layer.build(staffAuthenticationNamespaceRegistryLayer(['commerce-customer-context'])),
      (testServices) => guestCompositionScenario.pipe(Effect.provideContext(testServices)),
    ),
  );
});
