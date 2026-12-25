import { isVerifiedGatewayPrincipalContext, readVerifiedGatewayActor } from '@app/core-runtime';
import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { readScopedAdmittedWorkload } from '@app/core-runtime/access/enforcement';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import type { CallCapability, DeclaredCall } from '@app/core-runtime/sdk';
import { CurrentStorefrontApplicationRequestSchema } from '@app/storefront-registry-contracts/current-storefront-application';
import type { currentStorefrontApplicationOperation } from '@app/storefront-registry-contracts/current-storefront-application';
import type { ResolveCommerceMarketResponse } from '@app/commerce-market-catalog-contracts/resolve-commerce-market';
import { sha256 } from '@noble/hashes/sha2.js';
import { utf8ToBytes } from '@noble/hashes/utils.js';
import { DateTime, Effect, Match, Option, Predicate, Schema } from 'effect';
import { Hex } from 'effect/encoding';
import type { MarketBootstrapResolutionResponse } from '../../shared/apis/market-bootstrap-resolution.ts';
import { currentRegistryFact } from '../services/guest-projection-basis.ts';
import type { GuestProjectionBasisFacts } from '../services/guest-projection-basis.ts';
import { marketBootstrapResolutionServicesForTransaction } from './market-bootstrap-resolution-services.ts';
import type { MarketBootstrapResolutionServices } from './market-bootstrap-resolution.read.ts';

// Only the enrolled application, seller and unrestricted Market predicate are shared. The subject
// and the decision about what that subject may see are specific to each Read.
interface DiscoveryRequest {
  readonly channel: 'B2C' | 'B2B';
  readonly languageTag: string;
  readonly marketId?: string;
  readonly storefrontAppId: string;
  readonly tenantId: string;
}
interface RegistryContext {
  readonly call: CallCapability<{
    currentStorefront: DeclaredCall<typeof currentStorefrontApplicationOperation, never>;
  }>;
  readonly scope: OperationalScope;
}

const storefrontClientWorkload = 'commerce.storefront-client';
/** The immediate callers that relay the managed storefront client; the edge itself is never the actor here. */
const relayingActors: ReadonlySet<string> = new Set(['assortment', 'commerce-search']);

export type StorefrontDiscoveryServices = MarketBootstrapResolutionServices & {
  /** Core's own selection of the enrolled storefront-client subject branch; none when it cannot be read. */
  readonly storefrontClientAdmission: Option.Option<boolean>;
};

export const storefrontDiscoveryServicesForTransaction = Effect.fn('StorefrontDiscovery.serviceFactory')(
  function* storefrontDiscoveryServiceFactory(transaction: ScopedTransactionExecutor, scope: OperationalScope) {
    const market = yield* marketBootstrapResolutionServicesForTransaction(transaction, scope);
    const storefrontClientAdmission = yield* Effect.option(
      readScopedAdmittedWorkload(transaction, scope, storefrontClientWorkload),
    );
    return { ...market, storefrontClientAdmission } satisfies StorefrontDiscoveryServices;
  },
);

const encodeDigestBasis = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Array(Schema.Union([Schema.String, Schema.Finite, Schema.Null]))),
);
export const versionedDigest = (values: readonly (string | number | null)[]) =>
  encodeDigestBasis(values).pipe(Effect.map((encoded) => `v1:${Hex.encode(sha256(utf8ToBytes(encoded)))}`));
const DiscoveryCorrelationSchema = Schema.String.check(Schema.isUUID());
export const logDiscoveryFailure = (
  scope: OperationalScope,
  stage:
    | 'CccScopeUnavailable'
    | 'CccScopeEnrollmentUnavailable'
    | 'CccRegistryInitialUnavailable'
    | 'CccMaterialBasisUnavailable'
    | 'CccMarketEligibleUnavailable'
    | 'CccMarketPolicyUnavailable'
    | 'CccMarketResolutionUnavailable'
    | 'CccMarketSnapshotMismatch'
    | 'CccRegistryRecheckUnavailable'
    | 'CccRegistrySnapshotMismatch'
    | 'CccRegistryApplicationUnverifiable'
    | 'CccRegistryCallUnavailable'
    | 'CccRegistryFactUnavailable'
    | 'CccRegistryFactUnverifiable',
) =>
  Schema.is(DiscoveryCorrelationSchema)(scope.correlationId)
    ? Effect.logWarning(`storefront-read-failure ${scope.correlationId} ${stage}`)
    : Effect.void;

export const discoveryChannel = 'B2C';
const deniedRegistry = { kind: 'DENIED' } as const;
const unavailableRegistry = { kind: 'UNAVAILABLE' } as const;
const applicationUnverifiable = { kind: 'UNVERIFIABLE' } as const;
export const readCurrentStorefront = Effect.fn('StorefrontDiscovery.readCurrentStorefront')(
  function* readCurrentStorefront(input: DiscoveryRequest, context: RegistryContext, at: DateTime.Utc) {
    const effectiveAt = DateTime.formatIso(at);
    // The Registry relays the managed client and its seller; it answers for the bound application only.
    const request = Schema.decodeUnknownOption(CurrentStorefrontApplicationRequestSchema)({
      effectiveAt,
      requestedChannel: input.channel,
      storefrontAppId: input.storefrontAppId,
      tenantId: input.tenantId,
    });
    if (Option.isNone(request)) {
      return deniedRegistry;
    }
    const ownerCall = yield* context.call('currentStorefront', request.value);
    if (Predicate.isTagged(ownerCall, 'Unavailable')) {
      yield* logDiscoveryFailure(context.scope, 'CccRegistryCallUnavailable');
    }
    if ('value' in ownerCall) {
      if (ownerCall.value.outcome === 'UNAVAILABLE') {
        yield* logDiscoveryFailure(context.scope, 'CccRegistryFactUnavailable');
      }
      if (ownerCall.value.outcome === 'UNVERIFIABLE') {
        yield* logDiscoveryFailure(context.scope, 'CccRegistryFactUnverifiable');
      }
    }
    return Match.value(ownerCall).pipe(
      Match.tagsExhaustive({
        Forbidden: () => deniedRegistry,
        NotFound: () => deniedRegistry,
        Ok: ({ value: fact }) => {
          if (
            fact.tenantId !== input.tenantId ||
            fact.storefrontAppId !== input.storefrontAppId ||
            fact.requestedChannel !== input.channel ||
            fact.effectiveAt !== effectiveAt
          ) {
            return deniedRegistry;
          }
          if (fact.outcome === 'UNAVAILABLE' || fact.outcome === 'UNVERIFIABLE' || fact.outcome === 'STALE') {
            return unavailableRegistry;
          }
          if (fact.outcome !== 'CURRENT') {
            return deniedRegistry;
          }
          // A current application without its own identity is unverifiable, never a guessed one.
          const { storefrontApplicationId } = fact;
          return storefrontApplicationId === undefined || !fact.allowedChannels.includes(input.channel)
            ? applicationUnverifiable
            : ({ fact, kind: 'CURRENT', storefrontApplicationId: storefrontApplicationId.toLowerCase() } as const);
        },
        Rejected: () => deniedRegistry,
        Unavailable: () => unavailableRegistry,
      }),
    );
  },
);

/** Market's resolution of exactly the asked tenant, seller, Channel, Market and language at `evaluatedAt`, or none. */
export const resolvedDiscoveryMarket = (
  input: DiscoveryRequest,
  sellerId: string,
  market: ResolveCommerceMarketResponse,
  evaluatedAt: DateTime.Utc,
) => {
  if (market.outcome !== 'MARKET_RESOLVED') {
    return Option.none();
  }
  const tuple = market.selectedTuple;
  const [languageTag] = Intl.getCanonicalLocales(input.languageTag);
  if (
    languageTag === undefined ||
    !tuple.supportedLocales.includes(languageTag) ||
    tuple.marketRef.tenantId !== input.tenantId ||
    tuple.sellingLegalEntityRef.tenantId !== input.tenantId ||
    tuple.sellingLegalEntityRef.resourceId !== sellerId ||
    tuple.channel !== input.channel ||
    (input.marketId !== undefined && tuple.marketRef.resourceId !== input.marketId) ||
    !DateTime.Equivalence(market.effectiveAt, evaluatedAt)
  ) {
    return Option.none();
  }
  return Option.some({ languageTag, market, tuple });
};

export const selectedDiscoveryMarket = (
  input: DiscoveryRequest,
  sellerId: string,
  { eligibleMarketResponse: eligible, marketResolution }: MarketBootstrapResolutionResponse,
  evaluatedAt: DateTime.Utc,
) => {
  const resolved = Option.getOrUndefined(resolvedDiscoveryMarket(input, sellerId, marketResolution, evaluatedAt));
  if (resolved === undefined || eligible.outcome !== 'ELIGIBLE_MARKET_TUPLES') {
    return Option.none();
  }
  const { languageTag, tuple } = resolved;
  if (
    !DateTime.Equivalence(eligible.effectiveAt, evaluatedAt) ||
    // Same IDs under another tenant are another tuple: each ref of the eligible candidate must be the signed tenant's.
    !eligible.tuples.some(
      (candidate) =>
        candidate.marketRef.tenantId === input.tenantId &&
        candidate.sellingLegalEntityRef.tenantId === input.tenantId &&
        candidate.associationRef.tenantId === input.tenantId &&
        candidate.marketDefinitionRevisionRef.tenantId === input.tenantId &&
        candidate.marketRef.resourceId === tuple.marketRef.resourceId &&
        candidate.sellingLegalEntityRef.resourceId === sellerId &&
        candidate.channel === tuple.channel &&
        candidate.associationRef.resourceId === tuple.associationRef.resourceId &&
        candidate.associationRevision === tuple.associationRevision &&
        candidate.marketDefinitionRevisionRef.resourceId === tuple.marketDefinitionRevisionRef.resourceId &&
        candidate.supportedLocales.includes(languageTag),
    )
  ) {
    return Option.none();
  }

  return Option.some({ ...resolved, eligible });
};

export type CurrentStorefront = Extract<
  Effect.Success<ReturnType<typeof readCurrentStorefront>>,
  { readonly kind: 'CURRENT' }
>;
type CurrentStorefrontFact = CurrentStorefront['fact'];

export const earlierExpiry = (left: DateTime.Utc | undefined, right: DateTime.Utc | undefined) =>
  left === undefined || (right !== undefined && DateTime.Order(right, left) < 0) ? right : left;

const instantOf = (value: string | undefined) => (value === undefined ? undefined : DateTime.makeUnsafe(value));

/** One Registry leg admits only until the earlier of its application end and its next recheck boundary. */
export const registryAdmissionExpiry = (fact: CurrentStorefrontFact) =>
  earlierExpiry(instantOf(fact.nextApplicabilityBoundary), instantOf(fact.effectiveInterval.effectiveTo));

/**
 * Both positive legs establish one material fact: same application UUID, revision and registered interval.
 * Instants are canonical UTC strings, and an absent end equals only another absent end.
 */
export const registryLegsAgree = (initial: CurrentStorefront, recheck: CurrentStorefront) =>
  recheck.storefrontApplicationId === initial.storefrontApplicationId &&
  recheck.fact.ownerRevision === initial.fact.ownerRevision &&
  recheck.fact.effectiveInterval.effectiveFrom === initial.fact.effectiveInterval.effectiveFrom &&
  recheck.fact.effectiveInterval.effectiveTo === initial.fact.effectiveInterval.effectiveTo;

/**
 * The relayed subject must be the managed D24 storefront client itself: an API key bound in the staff namespace,
 * relayed by Search or Assortment as the immediate actor, with the signed seller, tenant and storefront.
 */
const isManagedClientRelay = (scope: OperationalScope) => {
  const actor = readVerifiedGatewayActor(scope);
  return (
    actor !== undefined &&
    relayingActors.has(actor.appId) &&
    scope.authMethod === 'api_key' &&
    scope.authenticationNamespaceId === STAFF_AUTHENTICATION_NAMESPACE_ID &&
    scope.authBindingId !== undefined &&
    scope.impersonatedByPrincipalId === undefined
  );
};

export const admitScope = (input: DiscoveryRequest, scope: OperationalScope) => {
  const sellerId = scope.legalEntityId;
  if (!isVerifiedGatewayPrincipalContext(scope) || scope.trustedStorefrontId === undefined || sellerId === undefined) {
    return { kind: 'UNAVAILABLE' } as const;
  }
  if (
    !isManagedClientRelay(scope) ||
    scope.tenantId !== input.tenantId ||
    scope.trustedStorefrontId !== input.storefrontAppId
  ) {
    return { kind: 'DENIED' } as const;
  }

  return { kind: 'ADMITTED', sellerId } as const;
};

const sameBoundary = (left: DateTime.Utc | undefined, right: DateTime.Utc | undefined) =>
  left === undefined || right === undefined ? left === right : DateTime.Equivalence(left, right);

const noRestriction = 'none';

type MarketSnapshot = Pick<
  Option.Option.Value<ReturnType<typeof resolvedDiscoveryMarket>>['market'],
  | 'completenessEvidence'
  | 'effectiveAt'
  | 'evaluatedAt'
  | 'guestPredicateCoveredToObservation'
  | 'nextApplicabilityBoundary'
>;

/** Market certified exactly the subject-free predicate of the asked Channel, complete to its own observation. */
export const certifiesMarketPredicate = (
  snapshot: MarketSnapshot,
  { channel, storefrontAppId, tenantId }: DiscoveryRequest,
  sellerId: string,
  effectiveAt: DateTime.Utc,
) => {
  // Market certifies only the subject-free predicate of the asked Channel; the person's own restrictions are CCC's.
  const expectedPredicate = [
    'market-eligibility:v1',
    tenantId,
    storefrontAppId,
    channel,
    DateTime.formatIso(effectiveAt),
    sellerId,
    'guest-or-unrestricted',
    noRestriction,
    noRestriction,
  ].join(':');
  const { completenessEvidence: stamp } = snapshot;
  return (
    snapshot.guestPredicateCoveredToObservation === true &&
    stamp.scope.kind === 'EXACT_PREDICATE' &&
    stamp.scope.predicateRef === expectedPredicate &&
    DateTime.Equivalence(stamp.observedAt, snapshot.evaluatedAt) &&
    sameBoundary(stamp.nextApplicabilityBoundary, snapshot.nextApplicabilityBoundary)
  );
};

export const marketSnapshotsAgree = (
  { eligible, market }: Option.Option.Value<ReturnType<typeof selectedDiscoveryMarket>>,
  request: DiscoveryRequest,
  sellerId: string,
  effectiveAt: DateTime.Utc,
) =>
  certifiesMarketPredicate(eligible, request, sellerId, effectiveAt) &&
  certifiesMarketPredicate(market, request, sellerId, effectiveAt) &&
  eligible.completenessEvidence.ownerRevision === market.completenessEvidence.ownerRevision &&
  sameBoundary(eligible.nextApplicabilityBoundary, market.nextApplicabilityBoundary);

/**
 * The owner facts of the exact slice a live admission just observed: the Registry application and the selected Market
 * association, in the shape the build reads them, so the live and the build basis of one unchanged tuple are keyed alike.
 * The caller assesses them for its own Channel (the Guest basis on B2C, the B2B basis on B2B).
 */
export const liveMaterialBasisFacts = (
  input: DiscoveryRequest,
  sellerId: string,
  {
    eligible,
    languageTag,
    tuple,
  }: Pick<Option.Option.Value<ReturnType<typeof resolvedDiscoveryMarket>>, 'languageTag' | 'tuple'> & {
    readonly eligible: Pick<MarketSnapshot, 'effectiveAt' | 'nextApplicabilityBoundary'>;
  },
  { fact: storefront, storefrontApplicationId }: CurrentStorefront,
  evaluatedAt: DateTime.Utc,
): GuestProjectionBasisFacts => {
  // The build read uses the seller-scoped eligibility snapshot, not the default-policy boundary.
  const marketBoundary = eligible.nextApplicabilityBoundary;
  const requestedTuple = {
    channel: input.channel,
    languageTag,
    marketId: tuple.marketRef.resourceId,
    sellingLegalEntityId: sellerId,
    storefrontAppId: input.storefrontAppId,
    tenantId: input.tenantId,
  };
  const marketFact = {
    associationId: tuple.associationRef.resourceId,
    associationRevision: tuple.associationRevision,
    channel: tuple.channel,
    effectiveAt: eligible.effectiveAt,
    kind: 'ELIGIBLE',
    marketDefinitionRevisionId: tuple.marketDefinitionRevisionRef.resourceId,
    marketId: tuple.marketRef.resourceId,
    sellingLegalEntityId: tuple.sellingLegalEntityRef.resourceId,
    storefrontAppId: input.storefrontAppId,
    supportedLocales: tuple.supportedLocales,
    tenantId: tuple.marketRef.tenantId,
  } as const;
  return {
    evaluatedAt,
    market: marketBoundary === undefined ? marketFact : { ...marketFact, unchangedUntil: marketBoundary },
    registry: currentRegistryFact(storefront, storefrontApplicationId),
    tuple: requestedTuple,
  };
};
