import { trustVerifiedGatewayPrincipalContext } from '@app/core-runtime';
import { STOREFRONT_OAUTH_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { RequestExecutionSchema } from '@app/core-runtime/sdk';
import { makeExecutionStandIn } from '@app/core-runtime/testing/sdk';
import {
  GuestStorefrontDiscoveryContextRequestSchema,
  GuestStorefrontDiscoveryContextResponseSchema,
} from '@app/commerce-customer-context-contracts/guest-storefront-discovery-context';
import type { OwnerVerifiableSetCompletenessEvidence } from '@app/shared-contracts';
import { DateTime, Effect, Schema } from 'effect';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';
import {
  guestStorefrontDiscoveryContextCalls,
  runGuestStorefrontDiscoveryContext,
} from '../../src/api/guest-storefront-discovery-context.read.ts';
import type { GuestStorefrontDiscoveryContextRunContext } from '../../src/api/guest-storefront-discovery-context.read.ts';
import type { MarketBootstrapResolutionServices } from '../../src/api/market-bootstrap-resolution-services.ts';
import { assessGuestProjectionBasis } from '../../src/services/guest-projection-basis.ts';

const tenantId = '11111111-1111-4111-8111-111111111111';
const sellerId = '22222222-2222-4222-8222-222222222222';
const principalId = '33333333-3333-4333-8333-333333333333';
const storefrontAppId = 'retail-web';
const channel = 'B2C';
const languageTag = 'cs-CZ';
const start = '2030-06-01T00:00:00.000Z';
const marketBoundary = DateTime.makeUnsafe('2030-09-01T00:00:00.000Z');
const registryBoundary = DateTime.makeUnsafe('2030-08-01T00:00:00.000Z');
const oauthBoundary = DateTime.makeUnsafe('2030-07-15T00:00:00.000Z');
const earlierOauthBoundary = DateTime.subtract(oauthBoundary, { days: 1 });
const policyBoundary = DateTime.makeUnsafe('2030-07-01T00:00:00.000Z');
const registryRevision = 'storefront-application:retail-web:r1:g1';
const admitted = 'ADMITTED';
const firstAt = DateTime.makeUnsafe(start);
const secondAt = DateTime.add(firstAt, { minutes: 1 });
const marketModule = 'commerce.market-catalog';
const sellingLegalEntityRef = {
  moduleId: 'core.identity',
  resourceId: sellerId,
  resourceType: 'core.identity.legal-entity',
  tenantId,
} as const;
const marketTuple = (index: number) =>
  ({
    associationRef: {
      moduleId: marketModule,
      resourceId: `40000000-0000-4000-8000-00000000000${index}`,
      resourceType: 'commerce.market-catalog.storefront-association',
      tenantId,
    },
    associationRevision: index,
    channel,
    marketDefinitionRevisionRef: {
      moduleId: marketModule,
      resourceId: `50000000-0000-4000-8000-00000000000${index}`,
      resourceType: 'commerce.market-catalog.market-definition-revision',
      tenantId,
    },
    marketRef: {
      moduleId: marketModule,
      resourceId: `60000000-0000-4000-8000-00000000000${index}`,
      resourceType: 'commerce.market-catalog.market',
      tenantId,
    },
    sellingLegalEntityRef,
    supportedLocales: [languageTag],
  }) as const;
const first = marketTuple(1);
const replacement = marketTuple(2);
const request = Schema.decodeUnknownSync(GuestStorefrontDiscoveryContextRequestSchema)({
  channel,
  languageTag: 'cs-cz',
  storefrontAppId,
  tenantId,
});
const explicit = { ...request, marketId: first.marketRef.resourceId };
const completeness = (ownerRevision: string, observedAt: DateTime.Utc) =>
  ({
    observedAt,
    ownerRevision,
    scope: { kind: 'EXACT_PREDICATE', predicateRef: ownerRevision },
  }) as const;

interface MarketSnapshot {
  readonly completenessEvidence: OwnerVerifiableSetCompletenessEvidence;
  readonly evaluatedAt: DateTime.Utc;
  readonly guestPredicateCoveredToObservation?: boolean;
  readonly nextApplicabilityBoundary: DateTime.Utc;
}

const predicateRef = (effectiveAt: DateTime.Utc, seller = sellerId) =>
  `market-eligibility:v1:${tenantId}:${storefrontAppId}:${channel}:${DateTime.formatIso(effectiveAt)}:${seller}:guest-or-unrestricted:none:none`;

const marketSnapshot = (effectiveAt: DateTime.Utc, evaluatedAt: DateTime.Utc): MarketSnapshot => ({
  completenessEvidence: {
    ...completeness('market-snapshot-r1', evaluatedAt),
    nextApplicabilityBoundary: marketBoundary,
    scope: { kind: 'EXACT_PREDICATE', predicateRef: predicateRef(effectiveAt) },
  },
  evaluatedAt,
  guestPredicateCoveredToObservation: true,
  nextApplicabilityBoundary: marketBoundary,
});

const fixture = ({
  eligibleSnapshot = marketSnapshot,
  oauthExpiry,
  recheckExpiry = oauthExpiry,
  registryExpiry,
  resolveSnapshot = marketSnapshot,
}: {
  readonly eligibleSnapshot?: typeof marketSnapshot;
  readonly oauthExpiry?: DateTime.Utc | undefined;
  readonly recheckExpiry?: DateTime.Utc | undefined;
  readonly registryExpiry?: DateTime.Utc | undefined;
  readonly resolveSnapshot?: typeof marketSnapshot;
} = {}) => {
  let current = first;
  let policyReads = 0;
  let registryRead = 0;
  const selectDefault = (tuple: typeof first) => {
    current = tuple;
  };
  const standIn = makeExecutionStandIn(guestStorefrontDiscoveryContextCalls, {
    answers: {
      currentStorefront: (input) => {
        const expiry = registryRead % 2 === 0 ? oauthExpiry : recheckExpiry;
        registryRead += 1;
        const fact = {
          ...input,
          allowedChannels: [channel] as const,
          effectiveInterval:
            registryExpiry === undefined
              ? { effectiveFrom: start }
              : { effectiveFrom: start, effectiveTo: DateTime.formatIso(registryExpiry) },
          lifecycle: 'ACTIVE' as const,
          observedAt: input.effectiveAt,
          outcome: 'CURRENT' as const,
          ownerRevision: registryRevision,
        };
        return Effect.succeed({
          _tag: 'Ok',
          value: expiry === undefined ? fact : { ...fact, nextApplicabilityBoundary: DateTime.formatIso(expiry) },
        });
      },
      eligibleTuples: ({ effectiveAt }) =>
        Effect.succeed({
          _tag: 'Ok',
          value: {
            ...eligibleSnapshot(effectiveAt, effectiveAt),
            effectiveAt,
            outcome: 'ELIGIBLE_MARKET_TUPLES',
            tuples: [first, replacement],
          },
        }),
      resolveMarket: ({ bootstrapDefault, effectiveAt, explicitSelection }) => {
        const marketId = explicitSelection?.marketRef.resourceId ?? bootstrapDefault?.marketRef.resourceId;
        const selectedTuple = [first, replacement].find((tuple) => tuple.marketRef.resourceId === marketId);
        if (selectedTuple === undefined) {
          return Effect.die('Expected an explicit or policy-selected market');
        }
        const resolution = {
          associationRevision: selectedTuple.associationRevision,
          // The two calls can observe at different instants for the same requested effectiveAt.
          ...resolveSnapshot(effectiveAt, DateTime.add(effectiveAt, { milliseconds: 1 })),
          effectiveAt,
          marketDefinitionRevisionRef: selectedTuple.marketDefinitionRevisionRef,
          outcome: 'MARKET_RESOLVED',
          selectedTuple,
        } as const;
        return Effect.succeed({
          _tag: 'Ok',
          value:
            bootstrapDefault === undefined
              ? { ...resolution, selectionSource: 'EXPLICIT' }
              : {
                  ...resolution,
                  bootstrapPolicyRevision: bootstrapDefault.policyRevision,
                  selectionSource: 'BOOTSTRAP_DEFAULT',
                },
        });
      },
    },
    operationAt: firstAt,
    services: (): MarketBootstrapResolutionServices => ({
      loadPolicyCandidates: (_sellerIds, at) =>
        Effect.sync(() => {
          policyReads += 1;
          return {
            sellers: [
              {
                candidates: [
                  {
                    defaultTuple: {
                      channelId: channel,
                      commerceMarketId: current.marketRef.resourceId,
                      sellingLegalEntityId: sellerId,
                    },
                    policyRevisionId: `70000000-0000-4000-8000-00000000000${current.associationRevision}`,
                    scope: { kind: 'SELLER', sellingLegalEntityId: sellerId },
                  },
                ],
                completeness: {
                  ...completeness('bootstrap-policy', DateTime.makeUnsafe(at)),
                  nextApplicabilityBoundary: DateTime.formatIso(policyBoundary),
                  observedAt: at,
                },
                sellingLegalEntityId: sellerId,
              },
            ],
          };
        }),
    }),
  });
  const compositionRevision = 'a'.repeat(64);
  const readKey = 'commerce.customer-context.api.guest-storefront-discovery-context';
  const context: GuestStorefrontDiscoveryContextRunContext = {
    access: {},
    call: standIn.call,
    execution: {
      compositionRevision,
      identity: RequestExecutionSchema.make({ via: 'person' }),
      operationKey: readKey,
      owningModuleKey: 'commerce.customer-context',
    },
    readKey,
    scope: trustVerifiedGatewayPrincipalContext(
      {
        authBindingId: '88888888-8888-4888-8888-888888888888',
        authContextRef: 'unit:shop-service',
        authenticationNamespaceId: STOREFRONT_OAUTH_AUTHENTICATION_NAMESPACE_ID,
        authMethod: 'oauth_client',
        correlationId: 'guest-basis-test',
        legalEntityId: sellerId,
        principalId,
        tenantId,
        trustedStorefrontChannel: channel,
        trustedStorefrontId: storefrontAppId,
      },
      compositionRevision,
      undefined,
      { appId: 'assortment', buildMarker: 'assortment-build', principalId },
    ),
    transaction: standIn.transaction,
  };
  return { context, policyReads: () => policyReads, selectDefault };
};

const requireAdmission = Effect.fn('GuestBasisTest.requireAdmission')(function* requireAdmission(
  input: typeof request,
  context: GuestStorefrontDiscoveryContextRunContext,
) {
  const { result } = yield* runGuestStorefrontDiscoveryContext(input, context);
  const wire = yield* Schema.encodeEffect(GuestStorefrontDiscoveryContextResponseSchema)(result);
  const decoded = yield* Schema.decodeUnknownEffect(GuestStorefrontDiscoveryContextResponseSchema, {
    onExcessProperty: 'error',
  })(wire);
  if (decoded.outcome !== admitted || decoded.context.materialBasis === undefined) {
    return yield* Effect.die('Expected admitted Guest with a material basis');
  }
  return { ...decoded.context, materialBasis: decoded.context.materialBasis };
});

const compareLiveAndBuild = (registryExpiry?: DateTime.Utc, oauthExpiry?: DateTime.Utc, recheckExpiry?: DateTime.Utc) =>
  Effect.gen(function* compareAdmissions() {
    const { context, policyReads } = fixture({ oauthExpiry, recheckExpiry, registryExpiry });
    yield* TestClock.setTime(DateTime.toEpochMillis(firstAt));
    const initial = yield* requireAdmission(explicit, context);
    const tuple = {
      channel,
      languageTag,
      marketId: first.marketRef.resourceId,
      sellingLegalEntityId: sellerId,
      storefrontAppId,
      tenantId,
    };
    const registry = {
      channel,
      effectiveAt: firstAt,
      kind: 'CURRENT',
      ownerRevision: registryRevision,
      storefrontAppId,
      tenantId,
    } as const;
    const build = yield* assessGuestProjectionBasis({
      evaluatedAt: firstAt,
      market: {
        associationId: first.associationRef.resourceId,
        associationRevision: first.associationRevision,
        channel,
        effectiveAt: firstAt,
        kind: 'ELIGIBLE',
        marketDefinitionRevisionId: first.marketDefinitionRevisionRef.resourceId,
        marketId: tuple.marketId,
        sellingLegalEntityId: sellerId,
        storefrontAppId,
        supportedLocales: first.supportedLocales,
        tenantId,
        unchangedUntil: marketBoundary,
      },
      registry: registryExpiry === undefined ? registry : { ...registry, unchangedUntil: registryExpiry },
      tuple,
    });
    expect(initial.materialBasis.interval.validUntil).toEqual(registryExpiry ?? marketBoundary);
    expect(build).toEqual({ basis: initial.materialBasis, outcome: 'ELIGIBLE_PROJECTION_BASIS' });
    yield* TestClock.setTime(DateTime.toEpochMillis(secondAt));
    const later = yield* requireAdmission(explicit, context);
    expect(later.materialBasis).toEqual(initial.materialBasis);
    expect(later.guestEvidence.evidenceRef.resourceId).not.toBe(initial.guestEvidence.evidenceRef.resourceId);
    expect(policyReads()).toBe(0);
    if (recheckExpiry !== undefined) {
      expect(initial.nextApplicabilityBoundary).toEqual(recheckExpiry);
      expect(later.nextApplicabilityBoundary).toEqual(recheckExpiry);
      yield* TestClock.setTime(DateTime.toEpochMillis(recheckExpiry));
      const { result } = yield* runGuestStorefrontDiscoveryContext(explicit, context);
      expect(result).toStrictEqual({ outcome: 'DENIED' });
    }
  });

it.effect('returns the build evaluator basis while keeping evidence specific to each admission', () =>
  compareLiveAndBuild(),
);

it.effect('caps the live and build basis at the Registry effective end when it precedes the Market end', () =>
  compareLiveAndBuild(registryBoundary),
);

it.effect('caps admission at the shorter OAuth recheck end without changing the build basis', () =>
  compareLiveAndBuild(registryBoundary, oauthBoundary, earlierOauthBoundary),
);

it.effect('re-resolves the default policy per request and keeps policy expiry outside the material key', () =>
  Effect.gen(function* replaceDefault() {
    const { context, policyReads, selectDefault } = fixture();
    yield* TestClock.setTime(DateTime.toEpochMillis(firstAt));
    const explicitAdmission = yield* requireAdmission(explicit, context);
    const initial = yield* requireAdmission(request, context);
    expect(initial.materialBasis).toEqual(explicitAdmission.materialBasis);
    expect(initial.nextApplicabilityBoundary).toEqual(policyBoundary);
    expect(initial.materialBasis.interval.validUntil).toEqual(marketBoundary);
    selectDefault(replacement);
    const revised = yield* requireAdmission(request, context);
    expect(revised.marketId).toBe(replacement.marketRef.resourceId);
    expect(revised.materialBasis.tuple.marketId).toBe(replacement.marketRef.resourceId);
    expect(revised.materialBasis.basisKey).not.toBe(initial.materialBasis.basisKey);
    expect(policyReads()).toBe(2);
  }),
);

const expectMarketUnavailable = (
  change: (snapshot: MarketSnapshot) => MarketSnapshot,
  leg: 'eligible' | 'resolved' | 'both' = 'resolved',
) =>
  Effect.gen(function* rejectMarketSnapshot() {
    const changed: typeof marketSnapshot = (effectiveAt, observedAt) => change(marketSnapshot(effectiveAt, observedAt));
    const { context } = fixture({
      eligibleSnapshot: leg === 'resolved' ? marketSnapshot : changed,
      resolveSnapshot: leg === 'eligible' ? marketSnapshot : changed,
    });
    yield* TestClock.setTime(DateTime.toEpochMillis(firstAt));
    const { result } = yield* runGuestStorefrontDiscoveryContext(explicit, context);
    expect(result).toStrictEqual({ outcome: 'UNAVAILABLE', retryable: true });
  });

it.effect('returns retryable unavailability when only resolution sees a future suspension', () =>
  expectMarketUnavailable((snapshot) => {
    const suspensionAt = DateTime.subtract(marketBoundary, { days: 1 });
    return {
      ...snapshot,
      completenessEvidence: { ...snapshot.completenessEvidence, nextApplicabilityBoundary: suspensionAt },
      nextApplicabilityBoundary: suspensionAt,
    };
  }),
);

it.effect('returns retryable unavailability when only the Market owner revisions disagree', () =>
  expectMarketUnavailable((snapshot) => ({
    ...snapshot,
    completenessEvidence: { ...snapshot.completenessEvidence, ownerRevision: 'market-snapshot-r2' },
  })),
);

it.effect('rejects a broader Market stamp even with the same predicate reference', () =>
  expectMarketUnavailable((snapshot) => ({
    ...snapshot,
    completenessEvidence: {
      ...snapshot.completenessEvidence,
      scope: {
        declaredScopeRef: 'market-eligibility:retail-web:B2C:all-sellers',
        kind: 'SAFELY_BROADER_SCOPE',
        predicateRef: snapshot.completenessEvidence.scope.predicateRef,
      },
    },
  })),
);

const changePredicate =
  (ref: string) =>
  (snapshot: MarketSnapshot): MarketSnapshot => ({
    ...snapshot,
    completenessEvidence: {
      ...snapshot.completenessEvidence,
      scope: { kind: 'EXACT_PREDICATE', predicateRef: ref },
    },
  });

it.effect.each(['eligible', 'resolved'] as const)('rejects false Guest coverage on the %s leg', (leg) =>
  expectMarketUnavailable((snapshot) => ({ ...snapshot, guestPredicateCoveredToObservation: false }), leg),
);

it.effect.each(['eligible', 'resolved'] as const)('rejects absent Guest coverage on the %s leg', (leg) =>
  expectMarketUnavailable(({ guestPredicateCoveredToObservation: _coverage, ...snapshot }) => snapshot, leg),
);

it.effect.each(['eligible', 'resolved', 'both'] as const)('rejects a wrong seller predicate on %s', (leg) =>
  expectMarketUnavailable(changePredicate(predicateRef(firstAt, principalId)), leg),
);

it.effect('rejects two matching predicates for the wrong effective instant', () =>
  expectMarketUnavailable(changePredicate(predicateRef(secondAt)), 'both'),
);

it.effect('rejects a Market observation that contradicts its own evaluation instant', () =>
  expectMarketUnavailable((snapshot) => ({
    ...snapshot,
    completenessEvidence: { ...snapshot.completenessEvidence, observedAt: firstAt },
  })),
);

it.effect('rejects a Market stamp missing the boundary reported in its answer', () =>
  expectMarketUnavailable(
    ({ completenessEvidence: { nextApplicabilityBoundary: _boundary, ...stamp }, ...snapshot }) => ({
      ...snapshot,
      completenessEvidence: stamp,
    }),
  ),
);

it.effect('rejects a Market stamp whose boundary differs from the one reported in its answer', () =>
  expectMarketUnavailable((snapshot) => ({
    ...snapshot,
    completenessEvidence: {
      ...snapshot.completenessEvidence,
      nextApplicabilityBoundary: DateTime.add(marketBoundary, { days: 1 }),
    },
  })),
);
