import {
  defineOntosModuleManifest,
  defineTenantModuleEntrypoint,
  defineVerticalRuntimeRegistration,
  extractVerticalRuntimeSafeDescriptors,
  ONTOS_SHELL_CONTRIBUTION_ABI,
  trustVerifiedGatewayPrincipalContext,
  validateActiveApplicationCompositionSnapshot,
  TrustedClock,
} from '@app/core-runtime';
import { makeActiveApplicationCompositionService } from '@app/core-runtime/modules/active-application-composition';
import {
  makeModuleContractFixture,
  makePublishedApplicationCompositionSnapshotFixture,
} from '@app/core-runtime/testing/module-contract';
import {
  STAFF_AUTHENTICATION_NAMESPACE_ID,
  staffAuthenticationNamespaceRegistryLayer,
} from '@app/core-runtime/auth/staff-authentication-namespace';
import { RequestExecutionSchema } from '@app/core-runtime/sdk';
import { makeReadTestHarness } from '@app/core-runtime/testing/reads';
import { makeExecutionStandIn } from '@app/core-runtime/testing/sdk';
import {
  GuestStorefrontDiscoveryContextApi,
  GuestStorefrontDiscoveryContextRequestSchema,
  GuestStorefrontDiscoveryContextResponseSchema,
} from '@app/commerce-customer-context-contracts/guest-storefront-discovery-context';
import type { OwnerVerifiableSetCompletenessEvidence } from '@app/shared-contracts';
import type { CallOutcome } from '@app/core-runtime/sdk';
import { CurrentStorefrontApplicationCurrentSchema } from '@app/storefront-registry-contracts/current-storefront-application';
import type {
  CurrentStorefrontApplicationRequest,
  CurrentStorefrontApplicationResponse,
} from '@app/storefront-registry-contracts/current-storefront-application';
import { NodeCrypto } from '@effect/platform-node';
import { DateTime, Effect, Layer, Logger, Option, Schema } from 'effect';
import type { Duration } from 'effect';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';
import {
  guestStorefrontDiscoveryContextCalls,
  guestStorefrontDiscoveryContextRead,
  runGuestStorefrontDiscoveryContext,
} from '../../src/api/guest-storefront-discovery-context.read.ts';
import type {
  GuestStorefrontDiscoveryContextRunContext,
  GuestStorefrontDiscoveryContextServices,
} from '../../src/api/guest-storefront-discovery-context.read.ts';
import { assessGuestProjectionBasis } from '../../src/services/guest-projection-basis.ts';
import type { MarketBootstrapPolicyBatchCurrentResponse } from '../../shared/domain/customer-commerce-policy-administration.ts';
import { MarketBootstrapDependencyUnavailable } from '../../shared/domain/market-bootstrap-dependency.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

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
const storefrontApplicationId = 'c8888888-8888-4888-8888-88888888888a';
const registryRevision = `storefront-application:${storefrontApplicationId}:r1`;
const otherStorefrontApplicationId = 'c9999999-9999-4999-8999-99999999999b';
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
const foreignTenantId = '12121212-1212-4212-8212-121212121212';
/** The same resource IDs, revisions, channel and locales, but every ref belongs to another tenant. */
const foreignTenantTuple = (index: number) => {
  const tuple = marketTuple(index);
  return {
    ...tuple,
    associationRef: { ...tuple.associationRef, tenantId: foreignTenantId },
    marketDefinitionRevisionRef: { ...tuple.marketDefinitionRevisionRef, tenantId: foreignTenantId },
    marketRef: { ...tuple.marketRef, tenantId: foreignTenantId },
    sellingLegalEntityRef: { ...tuple.sellingLegalEntityRef, tenantId: foreignTenantId },
  } as const;
};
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

type RegistryCurrent = Extract<CurrentStorefrontApplicationResponse, { readonly outcome: 'CURRENT' }>;
type RegistryAnswer = (
  leg: number,
  current: RegistryCurrent,
  input: CurrentStorefrontApplicationRequest,
) => CallOutcome<CurrentStorefrontApplicationResponse>;

interface RelayedPrincipal {
  readonly authenticationNamespaceId?: string;
  readonly authMethod?: 'api_key' | 'session';
  /** False signs the otherwise-valid API key without the binding it was issued under. */
  readonly bound?: boolean;
  /** The immediate caller Shell signed as actor; `none` carries the subject without an actor. */
  readonly relay?: 'assortment' | 'commerce-search' | 'commerce-storefront-api' | 'none';
}

/** The signed tenant's tuple, but sold by another seller than the signed one. */
const otherSellerTuple = (index: number) => {
  const tuple = marketTuple(index);
  return { ...tuple, sellingLegalEntityRef: { ...tuple.sellingLegalEntityRef, resourceId: principalId } } as const;
};
type EligibleTuple =
  | ReturnType<typeof marketTuple>
  | ReturnType<typeof foreignTenantTuple>
  | ReturnType<typeof otherSellerTuple>;

const compositionRevision = 'a'.repeat(64);

const fixture = ({
  advanceAfterRecheck,
  correlationId = 'guest-basis-test',
  eligibleSnapshot = marketSnapshot,
  eligibleTuples = [first, replacement],
  eligibleUnavailable = false,
  oauthExpiry,
  policyFails = false,
  principal = {},
  recheckExpiry = oauthExpiry,
  registry = (_leg, current) => ({ _tag: 'Ok', value: current }),
  registryExpiry,
  resolveSnapshot = marketSnapshot,
  storefrontClientAdmission = Option.some(true),
}: {
  /** Time that passes after the second Registry leg answers, before CCC publishes its admission. */
  readonly advanceAfterRecheck?: Duration.Input;
  readonly correlationId?: string;
  readonly eligibleSnapshot?: typeof marketSnapshot;
  readonly eligibleTuples?: readonly EligibleTuple[];
  readonly eligibleUnavailable?: boolean;
  readonly oauthExpiry?: DateTime.Utc | undefined;
  readonly policyFails?: boolean;
  readonly principal?: RelayedPrincipal;
  readonly recheckExpiry?: DateTime.Utc | undefined;
  readonly registry?: RegistryAnswer;
  readonly registryExpiry?: DateTime.Utc | undefined;
  readonly resolveSnapshot?: typeof marketSnapshot;
  readonly storefrontClientAdmission?: Option.Option<boolean>;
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
        const leg = registryRead;
        const expiry = leg % 2 === 0 ? oauthExpiry : recheckExpiry;
        registryRead += 1;
        const fact = {
          ...input,
          allowedChannels: [channel] as const,
          allowedOrigins: [],
          effectiveInterval:
            registryExpiry === undefined
              ? { effectiveFrom: start }
              : { effectiveFrom: start, effectiveTo: DateTime.formatIso(registryExpiry) },
          lifecycle: 'ACTIVE' as const,
          observedAt: input.effectiveAt,
          outcome: 'CURRENT' as const,
          ownerRevision: registryRevision,
          storefrontApplicationId,
        };
        const answer = registry(
          leg,
          expiry === undefined ? fact : { ...fact, nextApplicabilityBoundary: DateTime.formatIso(expiry) },
          input,
        );
        return leg % 2 === 1 && advanceAfterRecheck !== undefined
          ? Effect.as(TestClock.adjust(advanceAfterRecheck), answer)
          : Effect.succeed(answer);
      },
      eligibleTuples: ({ effectiveAt }) =>
        Effect.succeed(
          eligibleUnavailable
            ? ({ _tag: 'Unavailable', reason: 'Market is down', retryable: true } as const)
            : {
                _tag: 'Ok' as const,
                value: {
                  ...eligibleSnapshot(effectiveAt, effectiveAt),
                  effectiveAt,
                  outcome: 'ELIGIBLE_MARKET_TUPLES' as const,
                  tuples: eligibleTuples,
                },
              },
        ),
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
    services: (): GuestStorefrontDiscoveryContextServices => ({
      loadPolicyCandidates: (_sellerIds, at) =>
        // The policy the owner store answers; `pipe` below would otherwise drop its contextual type.
        Effect.sync((): MarketBootstrapPolicyBatchCurrentResponse => {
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
        }).pipe(
          Effect.flatMap((policy) =>
            policyFails
              ? Effect.fail(
                  new MarketBootstrapDependencyUnavailable({
                    dependency: 'POLICY',
                    reason: 'The policy statement failed',
                    retryable: true,
                  }),
                )
              : Effect.succeed(policy),
          ),
        ),
      storefrontClientAdmission,
    }),
  });
  const { relay = 'assortment' } = principal;
  const readKey = 'commerce.customer-context.api.guest-storefront-discovery-context';
  const signed = {
    authContextRef: 'unit:shop-service',
    authenticationNamespaceId: principal.authenticationNamespaceId ?? STAFF_AUTHENTICATION_NAMESPACE_ID,
    authMethod: principal.authMethod ?? 'api_key',
    correlationId,
    legalEntityId: sellerId,
    principalId,
    tenantId,
    trustedStorefrontId: storefrontAppId,
  };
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
      principal.bound === false ? signed : { ...signed, authBindingId: '88888888-8888-4888-8888-888888888888' },
      compositionRevision,
      undefined,
      relay === 'none' ? undefined : { appId: relay, buildMarker: `${relay}-build`, principalId },
    ),
    transaction: standIn.transaction,
  };
  return { context, policyReads: () => policyReads, selectDefault, steps: () => standIn.steps };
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
      storefrontApplicationId,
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
    expect(initial.materialBasis.storefrontApplicationId).toBe(storefrontApplicationId);
    expect(initial.materialBasis.tuple.storefrontAppId).toBe(storefrontAppId);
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
  compareLiveAndBuild().pipe(withStandInDatabaseClock),
);

it.effect('caps the live and build basis at the Registry effective end when it precedes the Market end', () =>
  compareLiveAndBuild(registryBoundary).pipe(withStandInDatabaseClock),
);

it.effect('caps admission at the shorter OAuth recheck end without changing the build basis', () =>
  compareLiveAndBuild(registryBoundary, oauthBoundary, earlierOauthBoundary).pipe(withStandInDatabaseClock),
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
  }).pipe(withStandInDatabaseClock),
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
  }).pipe(withStandInDatabaseClock),
);

it.effect('returns retryable unavailability when only the Market owner revisions disagree', () =>
  expectMarketUnavailable((snapshot) => ({
    ...snapshot,
    completenessEvidence: { ...snapshot.completenessEvidence, ownerRevision: 'market-snapshot-r2' },
  })).pipe(withStandInDatabaseClock),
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
  })).pipe(withStandInDatabaseClock),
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
  expectMarketUnavailable((snapshot) => ({ ...snapshot, guestPredicateCoveredToObservation: false }), leg).pipe(
    withStandInDatabaseClock,
  ),
);

it.effect.each(['eligible', 'resolved'] as const)('rejects absent Guest coverage on the %s leg', (leg) =>
  expectMarketUnavailable(({ guestPredicateCoveredToObservation: _coverage, ...snapshot }) => snapshot, leg).pipe(
    withStandInDatabaseClock,
  ),
);

it.effect.each(['eligible', 'resolved', 'both'] as const)('rejects a wrong seller predicate on %s', (leg) =>
  expectMarketUnavailable(changePredicate(predicateRef(firstAt, principalId)), leg).pipe(withStandInDatabaseClock),
);

it.effect('rejects two matching predicates for the wrong effective instant', () =>
  expectMarketUnavailable(changePredicate(predicateRef(secondAt)), 'both').pipe(withStandInDatabaseClock),
);

it.effect('rejects a Market observation that contradicts its own evaluation instant', () =>
  expectMarketUnavailable((snapshot) => ({
    ...snapshot,
    completenessEvidence: { ...snapshot.completenessEvidence, observedAt: firstAt },
  })).pipe(withStandInDatabaseClock),
);

it.effect('rejects a Market stamp missing the boundary reported in its answer', () =>
  expectMarketUnavailable(
    ({ completenessEvidence: { nextApplicabilityBoundary: _boundary, ...stamp }, ...snapshot }) => ({
      ...snapshot,
      completenessEvidence: stamp,
    }),
  ).pipe(withStandInDatabaseClock),
);

it.effect('rejects a Market stamp whose boundary differs from the one reported in its answer', () =>
  expectMarketUnavailable((snapshot) => ({
    ...snapshot,
    completenessEvidence: {
      ...snapshot.completenessEvidence,
      nextApplicabilityBoundary: DateTime.add(marketBoundary, { days: 1 }),
    },
  })).pipe(withStandInDatabaseClock),
);

const deniedOutcome = { outcome: 'DENIED' } as const;
const unavailableOutcome = { outcome: 'UNAVAILABLE', retryable: true } as const;
const ownerCalls = (steps: ReturnType<ReturnType<typeof fixture>['steps']>) =>
  steps.flatMap((step) => (step.kind === 'call' ? [step.name] : []));

it.effect.each(['assortment', 'commerce-search'] as const)('admits the managed client relayed by %s', (relay) =>
  Effect.gen(function* admitRelay() {
    const { context, steps } = fixture({ principal: { relay } });
    yield* TestClock.setTime(DateTime.toEpochMillis(firstAt));
    const admission = yield* requireAdmission(explicit, context);
    expect(admission.materialBasis.storefrontApplicationId).toBe(storefrontApplicationId);
    const registryRequests = steps().flatMap((step) =>
      step.kind === 'call' && step.name === 'currentStorefront' ? [step.input] : [],
    );
    expect(registryRequests).toHaveLength(2);
    expect(registryRequests).toEqual([
      expect.objectContaining({ requestedChannel: channel, storefrontAppId, tenantId }),
      expect.objectContaining({ requestedChannel: channel, storefrontAppId, tenantId }),
    ]);
    expect(registryRequests).not.toContainEqual(
      expect.objectContaining({ expectedStorefrontApplicationId: storefrontApplicationId }),
    );
  }).pipe(withStandInDatabaseClock),
);

const expectRefusedBeforeOwners = (
  options: Parameters<typeof fixture>[0],
  expected: typeof deniedOutcome | typeof unavailableOutcome,
  input: typeof request = explicit,
) =>
  Effect.gen(function* refuseScope() {
    const { context, steps } = fixture(options);
    yield* TestClock.setTime(DateTime.toEpochMillis(firstAt));
    const { result } = yield* runGuestStorefrontDiscoveryContext(input, context);
    expect(result).toStrictEqual(expected);
    expect(ownerCalls(steps())).toEqual([]);
  });

it.effect.each([
  ['the edge as immediate actor', { principal: { relay: 'commerce-storefront-api' } }],
  ['a subject without an actor', { principal: { relay: 'none' } }],
  ['a session credential', { principal: { authMethod: 'session' } }],
  ['an unrelated credential namespace', { principal: { authenticationNamespaceId: 'unit.other-namespace.v1' } }],
  ['a governed decision without the storefront-client enrollment', { storefrontClientAdmission: Option.some(false) }],
] as const)('denies %s before any owner call', ([, options]) =>
  expectRefusedBeforeOwners(options, deniedOutcome).pipe(withStandInDatabaseClock),
);

it.effect.each(['assortment', 'commerce-search'] as const)(
  'refuses a %s relay of an API key signed without its bound credential before any owner call',
  (relay) =>
    Effect.gen(function* unboundCredential() {
      yield* TestClock.setTime(DateTime.toEpochMillis(firstAt));
      const control = yield* requireAdmission(explicit, fixture({ principal: { relay } }).context);
      expect(control.storefrontAppId).toBe(storefrontAppId);
      // Core never verifies an API key context without its binding, so no verified scope reaches the relay guard.
      yield* expectRefusedBeforeOwners({ principal: { bound: false, relay } }, unavailableOutcome);
    }).pipe(withStandInDatabaseClock),
);

it.effect('returns retryable unavailability when the subject branch cannot be read', () =>
  expectRefusedBeforeOwners({ storefrontClientAdmission: Option.none() }, unavailableOutcome).pipe(
    withStandInDatabaseClock,
  ),
);

it.effect('denies a B2B request before any owner call', () =>
  expectRefusedBeforeOwners({}, deniedOutcome, { ...explicit, channel: 'B2B' }),
);

const forbidden = { _tag: 'Forbidden', reason: 'The client binding does not admit this request' } as const;
const withoutApplicationId = ({ storefrontApplicationId: _omitted, ...current }: RegistryCurrent) => current;

const expectRegistryOutcome = (
  registry: RegistryAnswer,
  expected: typeof deniedOutcome | typeof unavailableOutcome,
  expectedCalls: readonly string[],
) =>
  Effect.gen(function* checkRegistry() {
    const { context, steps } = fixture({ registry });
    yield* TestClock.setTime(DateTime.toEpochMillis(firstAt));
    const { result } = yield* runGuestStorefrontDiscoveryContext(explicit, context);
    expect(result).toStrictEqual(expected);
    expect(ownerCalls(steps())).toEqual(expectedCalls);
  });

const firstLegOnly = ['currentStorefront'] as const;
const bothLegs = ['currentStorefront', 'eligibleTuples', 'resolveMarket', 'currentStorefront'] as const;

it.effect('denies a binding the Registry refuses for the signed seller before Market', () =>
  expectRegistryOutcome(
    (leg, current) => (leg === 0 ? forbidden : { _tag: 'Ok', value: current }),
    deniedOutcome,
    firstLegOnly,
  ).pipe(withStandInDatabaseClock),
);

it.effect('denies when the Registry authoritatively refuses B2C for the bound application', () =>
  expectRegistryOutcome(
    (_leg, current) => ({
      _tag: 'Ok',
      value: {
        allowedChannels: ['B2B'],
        effectiveAt: current.effectiveAt,
        outcome: 'CHANNEL_NOT_ALLOWED',
        ownerRevision: current.ownerRevision,
        reason: 'The Storefront application is not registered for the requested channel',
        requestedChannel: current.requestedChannel,
        storefrontAppId: current.storefrontAppId,
        tenantId: current.tenantId,
      },
    }),
    deniedOutcome,
    firstLegOnly,
  ).pipe(withStandInDatabaseClock),
);

it.effect('denies when the binding is revoked before the second Registry leg', () =>
  expectRegistryOutcome(
    (leg, current) => (leg === 1 ? forbidden : { _tag: 'Ok', value: current }),
    deniedOutcome,
    bothLegs,
  ).pipe(withStandInDatabaseClock),
);

it.effect.each([
  [
    'the same slug names another application UUID',
    (current: RegistryCurrent) => ({ ...current, storefrontApplicationId: otherStorefrontApplicationId }),
  ],
  [
    'the application revision changed',
    (current: RegistryCurrent) => ({
      ...current,
      ownerRevision: `storefront-application:${storefrontApplicationId}:r2`,
    }),
  ],
  ['the second leg omits the application UUID', withoutApplicationId],
] as const)('returns retryable unavailability when %s between the Registry legs', ([, change]) =>
  expectRegistryOutcome(
    (leg, current) => ({ _tag: 'Ok', value: leg === 1 ? change(current) : current }),
    unavailableOutcome,
    bothLegs,
  ).pipe(withStandInDatabaseClock),
);

it.effect('returns retryable unavailability when a current application has no UUID', () =>
  expectRegistryOutcome(
    (_leg, current) => ({ _tag: 'Ok', value: withoutApplicationId(current) }),
    unavailableOutcome,
    firstLegOnly,
  ).pipe(withStandInDatabaseClock),
);

it.effect.each([
  ['the call is unavailable', () => ({ _tag: 'Unavailable', reason: 'Registry is down', retryable: true }) as const],
  [
    'the owner reports an outage',
    (current: RegistryCurrent) =>
      ({
        _tag: 'Ok',
        value: {
          effectiveAt: current.effectiveAt,
          outcome: 'UNAVAILABLE',
          reason: 'Current Storefront application authority is temporarily unavailable',
          requestedChannel: current.requestedChannel,
          retryable: true,
          storefrontAppId: current.storefrontAppId,
          tenantId: current.tenantId,
        },
      }) as const,
  ],
] as const)('returns retryable unavailability when %s', ([, answer]) =>
  Effect.gen(function* registryOutage() {
    yield* expectRegistryOutcome((_leg, current) => answer(current), unavailableOutcome, firstLegOnly);
    yield* expectRegistryOutcome(
      (leg, current) => (leg === 1 ? answer(current) : { _tag: 'Ok', value: current }),
      unavailableOutcome,
      bothLegs,
    );
  }).pipe(withStandInDatabaseClock),
);

/** The production Guest read hosted as its own owner release, with its two declared providers composed. */
const guestReadComposition = Effect.gen(function* guestReadComposition() {
  const { entrypoint } = guestStorefrontDiscoveryContextRead.descriptor;
  const consumer = makeModuleContractFixture({ appId: 'commerce-customer-context', moduleId: entrypoint.moduleKey });
  // The read's own declared calls, relayed as the subject (the whole vertical manifest is not needed here).
  const requirements = {
    coreCapabilities: [],
    intrinsic: [],
    operations: Object.values(guestStorefrontDiscoveryContextCalls).map(({ operation, requirementKey }) => ({
      callers: [{ kind: 'person' as const, legalEntityScope: 'subject' as const }],
      condition: 'commerce.customer-context.condition.guest-storefront-discovery',
      entrypointKey: entrypoint.entrypointKey,
      evidence: [requirementKey.replace('.requirement.', '.evidence.')],
      key: requirementKey,
      provider: operation.provider,
    })),
    schemaVersion: '1' as const,
  };
  const host = defineVerticalRuntimeRegistration({
    actions: [],
    manifest: defineOntosModuleManifest({
      ...consumer.manifest,
      publicSurface: {
        ...consumer.manifest.publicSurface,
        actions: [],
        api: { 'guest-storefront-discovery-context': GuestStorefrontDiscoveryContextApi },
        components: {},
        operationContracts: [
          {
            apiKey: 'guest-storefront-discovery-context',
            operationKey: 'guestStorefrontDiscoveryContext.execute',
            registration: guestStorefrontDiscoveryContextRead,
          },
        ],
      },
      requirements,
    }),
    outboxWorkers: [],
    reads: [guestStorefrontDiscoveryContextRead],
  });
  const providers = Object.values(guestStorefrontDiscoveryContextCalls).map(({ operation }) => operation.provider);
  const providerContracts = [
    { appId: 'storefront-registry', moduleId: 'commerce.storefront-registry' },
    { appId: 'commerce-market-catalog', moduleId: marketModule },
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
  });
  const receiverDeployment = { appId: 'shell-super-app', buildMarker: 'guest-basis-shell' } as const;
  const snapshot = yield* makePublishedApplicationCompositionSnapshotFixture({
    contractInputs: [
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
            operationContracts: extractVerticalRuntimeSafeDescriptors(host).operationContracts,
          },
          requirements,
        },
      },
      ...providerContracts,
    ],
    publishedShellRuntime: {
      document: yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))({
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

it.layer(Layer.merge(NodeCrypto.layer, staffAuthenticationNamespaceRegistryLayer(['commerce-customer-context'])))(
  (suite) => {
    suite.effect(
      'denies through the production read when the governed decision selected no storefront-client enrollment',
      () =>
        Effect.gen(function* governedWithoutEnrollment() {
          const { deployment, host, snapshot } = yield* guestReadComposition;
          const { revision } = snapshot.composition;
          // The scripted gate allows the read but seals no subject workload, so Core's own factory selects none.
          const relayed = fixture({ principal: { relay: 'commerce-search' } }).context.scope;
          const principal = trustVerifiedGatewayPrincipalContext(relayed, revision, undefined, {
            appId: 'commerce-search',
            buildMarker: 'commerce-search-build',
            principalId,
          });
          const harness = yield* makeReadTestHarness({
            access: 'allowed',
            applicationComposition: makeActiveApplicationCompositionService(Effect.succeed(snapshot)),
            compositionRevision: revision,
            executeOwnerQuery: () => Effect.die('Guest discovery has no local business query'),
            expectedDeployment: deployment,
            moduleCallRoute: { send: () => Effect.die('No owner call may run without the subject enrollment') },
            operationTime: DateTime.toDateUtc(firstAt),
            ownerAuthorizationDecision: 'allowed',
            ownerRegistration: host,
            scope: principal,
            scopeAccess: 'allowed',
          });
          const result = yield* harness.runtime.runRead({
            audience: 'commerce-customer-context',
            input: explicit,
            principal,
            registration: guestStorefrontDiscoveryContextRead,
            transport: { correlationId: principal.correlationId },
          });
          expect(result).toStrictEqual(deniedOutcome);
          expect(harness.snapshot().routedCalls).toEqual([]);
        }),
    );
  },
);
const laterRecheckBoundary = DateTime.makeUnsafe('2030-08-15T00:00:00.000Z');
const applicationFirst = { oauthExpiry: laterRecheckBoundary, registryExpiry: registryBoundary } as const;

it.effect('ends admission at the application end when it precedes the Registry recheck boundary', () =>
  Effect.gen(function* applicationEndFirst() {
    yield* TestClock.setTime(DateTime.toEpochMillis(firstAt));
    const admission = yield* requireAdmission(explicit, fixture(applicationFirst).context);
    expect(admission.nextApplicabilityBoundary).toEqual(registryBoundary);
    expect(admission.materialBasis.interval.validUntil).toEqual(registryBoundary);

    // Both legs answer before the application ends; the answer is ready only after it ended.
    const afterApplicationEnd =
      DateTime.toEpochMillis(DateTime.add(registryBoundary, { days: 1 })) - DateTime.toEpochMillis(firstAt);
    const late = fixture({ ...applicationFirst, advanceAfterRecheck: afterApplicationEnd });
    yield* TestClock.setTime(DateTime.toEpochMillis(firstAt));
    const { result } = yield* runGuestStorefrontDiscoveryContext(explicit, late.context);
    expect(result).toStrictEqual(deniedOutcome);
  }).pipe(withStandInDatabaseClock),
);

it.effect('denies when eligibility proves only another tenant tuple with the same IDs and stamps', () =>
  Effect.gen(function* foreignTenantEligibility() {
    const { context } = fixture({ eligibleTuples: [foreignTenantTuple(1), foreignTenantTuple(2)] });
    yield* TestClock.setTime(DateTime.toEpochMillis(firstAt));
    const results = yield* Effect.forEach([explicit, request], (input) =>
      runGuestStorefrontDiscoveryContext(input, context),
    );
    expect(results.map(({ result }) => result)).toStrictEqual([deniedOutcome, deniedOutcome]);
  }).pipe(withStandInDatabaseClock),
);

const registryResponse = guestStorefrontDiscoveryContextCalls.currentStorefront.operation.response;
const decodeRegistryWire = Schema.decodeUnknownOption(registryResponse);
const encodeRegistry = Schema.encodeSync(CurrentStorefrontApplicationCurrentSchema);
const undecodable = 'The provider answer does not match the operation response';
/** Core's call step 5: an answer that fails the operation response schema is a non-retryable outage. */
const throughRegistryDecoder = (
  wire: (typeof registryResponse)['Encoded'],
): CallOutcome<CurrentStorefrontApplicationResponse> =>
  Option.match(decodeRegistryWire(wire), {
    onNone: () => ({ _tag: 'Unavailable', reason: undecodable, retryable: false }),
    onSome: (value) => ({ _tag: 'Ok', value }),
  });

it.effect.each([
  ['the first', 0, firstLegOnly],
  ['the second', 1, bothLegs],
] as const)(
  'returns retryable unavailability for a malformed wire UUID on %s Registry leg',
  ([, malformedLeg, calls]) =>
    expectRegistryOutcome(
      (leg, current) =>
        throughRegistryDecoder(
          leg === malformedLeg
            ? { ...encodeRegistry(current), storefrontApplicationId: `${storefrontApplicationId}-x` }
            : encodeRegistry(current),
        ),
      unavailableOutcome,
      calls,
    ).pipe(withStandInDatabaseClock),
);

const admitThroughRegistryWire = (registry: RegistryAnswer) =>
  Effect.gen(function* admitThroughWire() {
    yield* TestClock.setTime(DateTime.toEpochMillis(firstAt));
    return yield* requireAdmission(explicit, fixture({ registry }).context);
  });

it.effect('admits one canonical application when the Registry legs spell its UUID in different case', () =>
  Effect.gen(function* canonicalApplicationId() {
    const uppercaseApplicationId = storefrontApplicationId.toUpperCase();
    expect(uppercaseApplicationId).not.toBe(storefrontApplicationId);
    const control = yield* admitThroughRegistryWire((_leg, current) => throughRegistryDecoder(encodeRegistry(current)));
    const mixed = yield* admitThroughRegistryWire((leg, current) =>
      throughRegistryDecoder(
        leg === 0
          ? { ...encodeRegistry(current), storefrontApplicationId: uppercaseApplicationId }
          : encodeRegistry(current),
      ),
    );
    expect(mixed.materialBasis.storefrontApplicationId).toBe(storefrontApplicationId);
    expect(mixed.materialBasis.basisKey).toBe(control.materialBasis.basisKey);
    expect(mixed.materialBasis).toEqual(control.materialBasis);
  }).pipe(withStandInDatabaseClock),
);

const earlierStart = '2030-05-01T00:00:00.000Z';
const registryEnd = DateTime.formatIso(registryBoundary);
const laterRegistryEnd = DateTime.formatIso(laterRecheckBoundary);

it.effect.each([
  [
    'the registered starts differ',
    { effectiveFrom: start, effectiveTo: registryEnd },
    { effectiveFrom: earlierStart, effectiveTo: registryEnd },
  ],
  [
    'the second finite end is earlier',
    { effectiveFrom: start, effectiveTo: laterRegistryEnd },
    { effectiveFrom: start, effectiveTo: registryEnd },
  ],
  // The finite end precedes the Market boundary, so taking it as agreed would shorten the material interval.
  ['an open end becomes finite', { effectiveFrom: start }, { effectiveFrom: start, effectiveTo: registryEnd }],
  ['a finite end becomes open', { effectiveFrom: start, effectiveTo: registryEnd }, { effectiveFrom: start }],
] as const)(
  'returns retryable unavailability without a basis when %s between the Registry legs',
  ([, initialInterval, recheckInterval]) =>
    expectRegistryOutcome(
      (leg, current) =>
        throughRegistryDecoder({
          ...encodeRegistry(current),
          effectiveInterval: leg === 0 ? initialInterval : recheckInterval,
        }),
      unavailableOutcome,
      bothLegs,
    ).pipe(withStandInDatabaseClock),
);

const transactionsOf = (steps: ReturnType<ReturnType<typeof fixture>['steps']>) =>
  steps.filter((step) => step.kind === 'begin').length;

/** Market, as its database answers: it covers only an instant its own clock has reached. */
const coveredAt =
  (database: DateTime.Utc): typeof marketSnapshot =>
  (effectiveAt, evaluatedAt) => ({
    ...marketSnapshot(effectiveAt, evaluatedAt),
    guestPredicateCoveredToObservation: DateTime.Order(effectiveAt, database) <= 0,
  });

it.effect.each([-300_000, -5000, -20, 20, 5000, 300_000])(
  'admits a Guest with the application clock %i ms off the database',
  (offset) =>
    Effect.gen(function* applicationClockOff() {
      yield* TestClock.setTime(DateTime.toEpochMillis(firstAt) + offset);
      const { context } = fixture({
        eligibleSnapshot: coveredAt(firstAt),
        resolveSnapshot: coveredAt(firstAt),
      });
      const admission = yield* requireAdmission(request, context);
      expect(DateTime.toEpochMillis(admission.evaluatedAt)).toBe(DateTime.toEpochMillis(firstAt));
    }).pipe(Effect.provideService(TrustedClock, Effect.succeed(firstAt))),
);

it.effect('opens one owner transaction per admission, which also reads the default policy once', () =>
  Effect.gen(function* oneTransaction() {
    yield* TestClock.setTime(DateTime.toEpochMillis(firstAt));
    const defaultMarket = fixture();
    yield* requireAdmission(request, defaultMarket.context);
    // Before: one transaction for the enrollment, then a second one for the policy between the Market calls.
    expect(transactionsOf(defaultMarket.steps())).toBe(1);
    expect(defaultMarket.policyReads()).toBe(1);
    // The transaction ends before the first owner call starts.
    expect(defaultMarket.steps().slice(0, 2)).toEqual([
      { kind: 'begin', sequence: 1 },
      { kind: 'end', sequence: 1 },
    ]);
    expect(ownerCalls(defaultMarket.steps())).toEqual(bothLegs);

    const namedMarket = fixture();
    yield* requireAdmission(explicit, namedMarket.context);
    expect(transactionsOf(namedMarket.steps())).toBe(1);
    expect(namedMarket.policyReads()).toBe(0);

    const notEnrolled = fixture({ storefrontClientAdmission: Option.some(false) });
    const { result } = yield* runGuestStorefrontDiscoveryContext(request, notEnrolled.context);
    expect(result).toStrictEqual(deniedOutcome);
    expect(transactionsOf(notEnrolled.steps())).toBe(1);
    expect(notEnrolled.policyReads()).toBe(0);
  }).pipe(withStandInDatabaseClock),
);

const captureLogs = () => {
  const entries: {
    readonly annotations: unknown;
    readonly level: string;
    readonly message: unknown;
    readonly spans: unknown;
  }[] = [];
  const logger = Logger.make((options) => {
    const { annotations, level, message, spans } = Logger.formatStructured.log(options);
    entries.push({ annotations, level, message, spans });
  });
  const warnings = () => entries.flatMap((entry) => (entry.level === 'WARN' ? [entry.message] : []));
  return { entries, record: Effect.provideService(Logger.CurrentLoggers, new Set([logger])), warnings };
};
const loggedCorrelation = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';

it.effect('admits the signed seller when Market eligibility also names another seller, as before', () =>
  Effect.gen(function* otherSeller() {
    const { context, policyReads, steps } = fixture({
      correlationId: loggedCorrelation,
      eligibleTuples: [first, otherSellerTuple(2)],
    });
    const { record, warnings } = captureLogs();
    yield* TestClock.setTime(DateTime.toEpochMillis(firstAt));
    const admission = yield* requireAdmission(request, context).pipe(record);
    expect(admission.marketId).toBe(first.marketRef.resourceId);
    expect(admission.sellingLegalEntityId).toBe(sellerId);
    // The seller set differs from the one the owner transaction read for, so it is read in its own transaction.
    expect(transactionsOf(steps())).toBe(2);
    expect(policyReads()).toBe(2);
    expect(ownerCalls(steps())).toEqual(bothLegs);
    expect(warnings()).toEqual([]);
  }).pipe(withStandInDatabaseClock),
);

it.effect('answers unavailable when the policy statement fails inside the one owner transaction', () =>
  Effect.gen(function* policyFailure() {
    const { context, policyReads, steps } = fixture({ correlationId: loggedCorrelation, policyFails: true });
    const { record, warnings } = captureLogs();
    yield* TestClock.setTime(DateTime.toEpochMillis(firstAt));
    const { result } = yield* runGuestStorefrontDiscoveryContext(request, context).pipe(record);
    expect(result).toStrictEqual(unavailableOutcome);
    expect(warnings()).toEqual([`storefront-read-failure ${loggedCorrelation} CccMarketPolicyUnavailable`]);
    expect(policyReads()).toBe(1);
    // The failure is the body's answer, not the transaction's: it settles once, before any owner call.
    expect(steps().slice(0, 2)).toEqual([
      { kind: 'begin', sequence: 1 },
      { kind: 'end', sequence: 1 },
    ]);
    expect(transactionsOf(steps())).toBe(1);
    expect(ownerCalls(steps())).toEqual(['currentStorefront', 'eligibleTuples']);
  }).pipe(withStandInDatabaseClock),
);

it.effect('denies a Registry refusal without asking Market, even when Market is unavailable', () =>
  Effect.gen(function* refusedBeforeMarket() {
    const { context, steps } = fixture({
      eligibleUnavailable: true,
      registry: () => forbidden,
    });
    yield* TestClock.setTime(DateTime.toEpochMillis(firstAt));
    for (const input of [explicit, request]) {
      const { result } = yield* runGuestStorefrontDiscoveryContext(input, context);
      expect(result).toStrictEqual(deniedOutcome);
    }
    expect(ownerCalls(steps())).toEqual(['currentStorefront', 'currentStorefront']);
  }).pipe(withStandInDatabaseClock),
);

it.effect('logs one private timing line per admission and keeps timing out of the answer', () =>
  Effect.gen(function* timingLine() {
    const entries: unknown[] = [];
    const logger = Logger.make((options) => {
      const { annotations, level, message, spans } = Logger.formatStructured.log(options);
      entries.push({ annotations, level, message, spans });
    });
    const record = Effect.provideService(Logger.CurrentLoggers, new Set([logger]));
    const correlationId = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
    yield* TestClock.setTime(DateTime.toEpochMillis(firstAt));
    const { result } = yield* runGuestStorefrontDiscoveryContext(
      request,
      fixture({ advanceAfterRecheck: 7, correlationId }).context,
    ).pipe(Effect.annotateLogs({ query: 'private search' }), Effect.withLogSpan('private span'), record);
    // The answer is exactly the response schema, with nothing added.
    const wire = yield* Schema.encodeEffect(GuestStorefrontDiscoveryContextResponseSchema)(result);
    const decoded = yield* Schema.decodeUnknownEffect(GuestStorefrontDiscoveryContextResponseSchema, {
      onExcessProperty: 'error',
    })(wire);
    expect(decoded.outcome).toBe(admitted);
    expect(JSON.stringify(wire)).not.toMatch(/Millis|timing/iu);
    expect(entries).toEqual([
      {
        annotations: {
          correlationId,
          eligibleMillis: 0,
          outcome: admitted,
          policyMillis: 0,
          recheckMillis: 7,
          registryMillis: 0,
          resolveMillis: 0,
          totalMillis: 7,
          transactionMillis: 0,
          transactionOpenMillis: 0,
        },
        level: 'INFO',
        message: expect.any(String),
        spans: {},
      },
    ]);

    // A request without a well-formed correlation id cannot be joined, so it logs nothing.
    entries.length = 0;
    yield* runGuestStorefrontDiscoveryContext(request, fixture().context).pipe(record);
    expect(entries).toEqual([]);
  }).pipe(withStandInDatabaseClock),
);
