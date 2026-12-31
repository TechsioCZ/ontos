import {
  GUEST_PROJECTION_BASIS_PARSE_OPTIONS,
  GuestProjectionTupleSchema,
} from '@app/commerce-customer-context-contracts/guest-projection-basis';
import type { B2bProjectionMarketTuple } from '@app/commerce-market-catalog/api/b2b-projection-market-tuple';
import { executeB2bProjectionMarketTupleWithAuthorization } from '@app/commerce-market-catalog/api/b2b-projection-market-tuple-client';
import type {
  GuestProjectionMarketTuple,
  GuestProjectionMarketTupleRequest,
} from '@app/commerce-market-catalog/api/guest-projection-market-tuple';
import {
  GuestProjectionMarketTupleExchangeSchema,
  GuestProjectionMarketTupleRequestSchema,
} from '@app/commerce-market-catalog/api/guest-projection-market-tuple';
import { executeGuestProjectionMarketTupleWithAuthorization } from '@app/commerce-market-catalog/api/guest-projection-market-tuple-client';
import type { OperationalScope } from '@app/core-runtime';
import { trustedNow } from '@app/core-runtime';
import {
  readVerifiedGatewayCompositionRevision,
  readVerifiedGatewayWorkload,
} from '@app/core-runtime/auth/system-principal-context-provenance';
import { acquireDelegatedGatewayContext } from '@app/shared-contracts/gateway-context-server';
import type { CurrentStorefrontApplicationResponse } from '@app/storefront-registry-contracts/current-storefront-application';
import { CurrentStorefrontApplicationRequestSchema } from '@app/storefront-registry-contracts/current-storefront-application';
import { executeCurrentStorefrontApplicationWithAuthorization } from '@app/storefront-registry-contracts/current-storefront-application/client';
import { DateTime, Effect, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { currentRegistryFact } from '../services/guest-projection-basis.ts';
import type {
  GuestProjectionBasisFacts,
  GuestProjectionMarketFact,
  GuestProjectionRequestedTuple,
} from '../services/guest-projection-basis.ts';
import {
  guestProjectionBasisEntrypoint,
  guestProjectionJobKey,
  guestProjectionMarketCall,
  guestProjectionRegistryCall,
  guestProjectionSourceWorkloads,
} from './guest-projection-requirements.ts';

export class GuestProjectionOwnerFactsUnavailable extends Schema.TaggedError<GuestProjectionOwnerFactsUnavailable>()(
  'GuestProjectionOwnerFactsUnavailable',
  { cause: Schema.optionalKey(Schema.Unknown), reason: Schema.String },
) {}

export const GuestProjectionSourceRefused = Schema.TaggedError<{ readonly _tag: 'GuestProjectionSourceRefused' }>()(
  'GuestProjectionSourceRefused',
  { reason: Schema.String, retryable: Schema.Literal(false) },
);

export const GuestProjectionInvalidTuple = Schema.TaggedError<{ readonly _tag: 'GuestProjectionInvalidTuple' }>()(
  'GuestProjectionInvalidTuple',
  { cause: Schema.Unknown, reason: Schema.String, retryable: Schema.Literal(false) },
);

const unavailable = (reason: string) => new GuestProjectionOwnerFactsUnavailable({ reason });
const strict = GUEST_PROJECTION_BASIS_PARSE_OPTIONS;
const marketModule = 'commerce.market-catalog';
const current = 'CURRENT';
const notApplicable = { kind: 'NOT_APPLICABLE' } as const;

/**
 * The Registry answers that settle a storefront as no slice of the requested Channel at the instant: no application,
 * one that is not active, one not registered for the Channel, or one no revision of which applies at the instant (not
 * yet valid or ended). Only `UNAVAILABLE` and `STALE` leave it unknown.
 */
export const registryNotApplicable: ReadonlySet<CurrentStorefrontApplicationResponse['outcome']> = new Set([
  'CHANNEL_NOT_ALLOWED',
  'NOT_CURRENT',
  'NOT_FOUND',
  'UNVERIFIABLE',
]);

const crypto = SecureRandom.make((size) => globalThis.crypto.getRandomValues(new Uint8Array(size)));

export const ownerPorts = {
  acquire: acquireDelegatedGatewayContext,
  b2bMarket: executeB2bProjectionMarketTupleWithAuthorization,
  market: executeGuestProjectionMarketTupleWithAuthorization,
  registry: executeCurrentStorefrontApplicationWithAuthorization,
};

export type GuestProjectionOwnerPorts = Pick<typeof ownerPorts, 'acquire' | 'market' | 'registry'>;

/** The owner instant and exclusive end of a Market projection answer. */
interface MarketStamp {
  readonly effectiveAt: DateTime.Utc;
  readonly nextApplicabilityBoundary?: DateTime.Utc;
}

/**
 * A Market projection answer of either Channel that Market's own published exchange already proved to be evidence for
 * the exact request: its stamped predicate, one owner instant and end, and the requested Market, seller, Storefront
 * and language. An unavailable or unproven answer never becomes one.
 */
export type ProjectionMarketAnswer =
  | { readonly kind: 'NOT_ELIGIBLE'; readonly stamp: MarketStamp }
  | {
      readonly kind: 'CURRENT';
      readonly stamp: MarketStamp;
      readonly tuple: B2bProjectionMarketTuple | GuestProjectionMarketTuple;
    };

/** The exact Market projection request of a slice: Tenant and seller from the verified caller, never a payload. */
export const marketProjectionRequestInput = (
  tuple: Pick<GuestProjectionRequestedTuple, 'languageTag' | 'marketId' | 'storefrontAppId'>,
  tenantId: string,
  legalEntityId: string,
) => ({
  languageTag: tuple.languageTag,
  marketRef: {
    moduleId: marketModule,
    resourceId: tuple.marketId,
    resourceType: `${marketModule}.market`,
    tenantId,
  },
  sellingLegalEntityRef: {
    moduleId: 'core.identity',
    resourceId: legalEntityId,
    resourceType: 'core.identity.legal-entity',
    tenantId,
  },
  storefrontRef: { appId: tuple.storefrontAppId, tenantId },
});

/** The seller-scoped build worker that called exactly `entrypointKey` for the requested Tenant and seller. */
export const verifyProjectionSource = (
  scope: OperationalScope,
  request: Pick<GuestProjectionRequestedTuple, 'sellingLegalEntityId' | 'tenantId'>,
  entrypointKey: string,
) => {
  const workload = readVerifiedGatewayWorkload(scope);
  const compositionRevision = readVerifiedGatewayCompositionRevision(scope);
  const { legalEntityId, tenantId } = scope;
  if (
    scope.authMethod !== 'system' ||
    workload === undefined ||
    compositionRevision === undefined ||
    workload.entrypointKey !== entrypointKey ||
    workload.jobKey !== guestProjectionJobKey ||
    workload.sourceMode !== 'worker' ||
    workload.recovery !== undefined ||
    workload.schemaVersion !== '1' ||
    workload.legalEntityScope !== 'required' ||
    legalEntityId === undefined ||
    workload.legalEntityId !== legalEntityId ||
    request.sellingLegalEntityId !== legalEntityId ||
    request.tenantId !== tenantId ||
    !Object.entries(guestProjectionSourceWorkloads).some(
      ([appId, workloadKey]) => appId === workload.sourceAppId && workloadKey === workload.workloadKey,
    )
  ) {
    return Effect.fail(
      new GuestProjectionSourceRefused({
        reason: 'Guest projection requires the verified seller-scoped discovery build workload',
        retryable: false,
      }),
    );
  }
  return Effect.succeed({ compositionRevision, legalEntityId, tenantId });
};

/** The tuple of a Current answer the exchange schema already proved to be the exact requested one. */
const mapEligibleMarket = (market: Extract<ProjectionMarketAnswer, { readonly kind: 'CURRENT' }>) => {
  const { effectiveAt } = market.stamp;
  const selected = market.tuple;
  const fact: Extract<GuestProjectionMarketFact, { kind: 'ELIGIBLE' }> & { unchangedUntil?: DateTime.Utc } = {
    associationId: selected.associationRef.resourceId,
    associationRevision: selected.associationRevision,
    channel: selected.channel,
    effectiveAt,
    kind: 'ELIGIBLE',
    marketDefinitionRevisionId: selected.marketDefinitionRevisionRef.resourceId,
    marketId: selected.marketRef.resourceId,
    sellingLegalEntityId: selected.sellingLegalEntityRef.resourceId,
    storefrontAppId: selected.storefrontRef.appId,
    supportedLocales: [selected.languageTag],
    tenantId: selected.storefrontRef.tenantId,
  };
  if (market.stamp.nextApplicabilityBoundary !== undefined) {
    fact.unchangedUntil = market.stamp.nextApplicabilityBoundary;
  }
  return fact;
};

const sameEnd = (left: DateTime.Utc | undefined, right: DateTime.Utc | undefined): boolean =>
  left === undefined || right === undefined ? left === right : DateTime.Equivalence(left, right);

const registryHorizon = (response: Extract<CurrentStorefrontApplicationResponse, { outcome: typeof current }>) => {
  const {
    effectiveInterval: { effectiveTo },
    nextApplicabilityBoundary,
  } = response;
  const intervalEnd = effectiveTo === undefined ? undefined : DateTime.makeUnsafe(effectiveTo);
  const boundary = nextApplicabilityBoundary === undefined ? undefined : DateTime.makeUnsafe(nextApplicabilityBoundary);
  if (intervalEnd === undefined) {
    return boundary;
  }
  if (boundary === undefined) {
    return intervalEnd;
  }
  return DateTime.isLessThan(intervalEnd, boundary) ? intervalEnd : boundary;
};

const hasExpired = (end: DateTime.Utc | undefined, at: DateTime.Utc): boolean =>
  end !== undefined && !DateTime.isLessThan(at, end);

type CurrentStorefrontApplication = Extract<CurrentStorefrontApplicationResponse, { outcome: typeof current }>;

/**
 * The Registry fact of a Storefront the owner confirmed as current before and after the Market read. Both legs must
 * state the same recheck boundary and horizon, and the answer must arrive before it.
 */
const mapCurrentRegistry = Effect.fn('GuestProjectionOwnerFacts.registryFact')(function* mapCurrent(
  answeredAt: DateTime.Utc,
  before: CurrentStorefrontApplication,
  after: CurrentStorefrontApplication,
) {
  const registryBoundary = after.nextApplicabilityBoundary;
  const horizon = registryHorizon(after);
  if (
    before.nextApplicabilityBoundary !== registryBoundary ||
    !sameEnd(registryHorizon(before), horizon) ||
    (registryBoundary !== undefined && registryBoundary <= after.effectiveAt)
  ) {
    return yield* unavailable('Registry applicability boundary changed around the Market read');
  }
  if (hasExpired(horizon, answeredAt)) {
    return yield* unavailable('Registry projection facts expired before the answer');
  }
  const { storefrontApplicationId } = after;
  if (storefrontApplicationId === undefined || storefrontApplicationId !== before.storefrontApplicationId) {
    return yield* unavailable('Registry did not return the Storefront application identity');
  }
  // The horizon fenced the read above; the fact itself is the one the live admission states for the same answer.
  return currentRegistryFact(after, storefrontApplicationId);
});

const mapOwnerFacts = Effect.fn('GuestProjectionOwnerFacts.map')(function* mapFacts(
  tuple: GuestProjectionRequestedTuple,
  answeredAt: DateTime.Utc,
  before: CurrentStorefrontApplicationResponse,
  market: ProjectionMarketAnswer,
  after: CurrentStorefrontApplicationResponse,
) {
  const { effectiveAt } = market.stamp;
  if (
    before.outcome !== after.outcome ||
    ('ownerRevision' in before ? before.ownerRevision : undefined) !==
      ('ownerRevision' in after ? after.ownerRevision : undefined)
  ) {
    return yield* unavailable('Registry applicability changed around the Market read');
  }
  const marketFact = market.kind === 'NOT_ELIGIBLE' ? notApplicable : mapEligibleMarket(market);
  if (after.outcome !== current || before.outcome !== current) {
    if (registryNotApplicable.has(after.outcome)) {
      return {
        evaluatedAt: effectiveAt,
        market: marketFact,
        registry: notApplicable,
        tuple,
      } satisfies GuestProjectionBasisFacts;
    }
    return yield* unavailable('Registry could not confirm the requested Storefront');
  }
  const registry = yield* mapCurrentRegistry(answeredAt, before, after);
  return { evaluatedAt: effectiveAt, market: marketFact, registry, tuple } satisfies GuestProjectionBasisFacts;
});

/** A registered owner call of a discovery build read: which owner, under which declaration and requirement. */
export interface ProjectionOwnerCall {
  readonly audience: string;
  readonly declarationKey: string;
  readonly operationRequirementKey: string;
}

/** Issues the registered owner assertion of one call, current under the caller's own composition. */
export const ownerCredential = (
  scope: OperationalScope,
  compositionRevision: string,
  acquire: (typeof ownerPorts)['acquire'],
) =>
  Effect.fn('GuestProjectionOwnerFacts.issue')(function* issueCredential(call: ProjectionOwnerCall) {
    const authority = yield* acquire(
      {
        audience: call.audience,
        callingAppId: 'commerce-customer-context',
        legalEntityScope: 'subject',
        requestCorrelation: scope.correlationId,
        subject: {
          _tag: 'RegisteredAssertion',
          declarationKey: call.declarationKey,
          operationRequirementKey: call.operationRequirementKey,
          scope,
        },
      },
      crypto,
    ).pipe(
      Effect.mapError(
        (cause) =>
          new GuestProjectionOwnerFactsUnavailable({
            cause,
            reason: 'Could not acquire the registered owner assertion',
          }),
      ),
    );
    const now = yield* DateTime.now;
    if (
      authority.compositionRevision !== compositionRevision ||
      authority.expiresAt * 1000 <= DateTime.toEpochMillis(now)
    ) {
      return yield* unavailable('The owner assertion is not current');
    }
    return [
      authority.authorization,
      scope.correlationId,
      {
        baseUrl: authority.apiBaseUrl,
        compositionRevision: authority.compositionRevision,
      },
    ] as const;
  });

/** Reads the Storefront Registry for the exact storefront and Channel at one instant, under one registered call. */
export const registryReader = (
  issue: ReturnType<typeof ownerCredential>,
  registryPort: (typeof ownerPorts)['registry'],
  call: ProjectionOwnerCall,
  storefront: { readonly channel: 'B2B' | 'B2C'; readonly storefrontAppId: string; readonly tenantId: string },
) =>
  Effect.fn('GuestProjectionOwnerFacts.registry')(function* readRegistryAt(at: DateTime.Utc) {
    const payload = yield* Schema.decodeUnknownEffect(CurrentStorefrontApplicationRequestSchema)(
      {
        effectiveAt: DateTime.formatIso(at),
        requestedChannel: storefront.channel,
        storefrontAppId: storefront.storefrontAppId,
        tenantId: storefront.tenantId,
      },
      strict,
    ).pipe(
      Effect.mapError(
        (cause) => new GuestProjectionOwnerFactsUnavailable({ cause, reason: 'Invalid Registry projection request' }),
      ),
    );
    const authorization = yield* issue(call);
    const registry = yield* registryPort(payload, ...authorization).pipe(
      Effect.mapError(
        (cause) =>
          new GuestProjectionOwnerFactsUnavailable({ cause, reason: 'Could not read Registry projection facts' }),
      ),
    );
    if (
      registry.effectiveAt !== payload.effectiveAt ||
      registry.requestedChannel !== payload.requestedChannel ||
      registry.storefrontAppId !== payload.storefrontAppId ||
      registry.tenantId !== payload.tenantId
    ) {
      return yield* unavailable('Registry did not answer the exact projection request');
    }
    return registry;
  });

type OwnerAuthorization = Effect.Success<ReturnType<ReturnType<typeof ownerCredential>>>;

/** One Channel's Market projection read of the exact request, under its own registered call. */
export interface ProjectionMarketLeg {
  readonly call: ProjectionOwnerCall;
  readonly read: (
    authorization: OwnerAuthorization,
  ) => Effect.Effect<ProjectionMarketAnswer, GuestProjectionOwnerFactsUnavailable>;
}

export const marketReadFailed = (cause: unknown) =>
  new GuestProjectionOwnerFactsUnavailable({ cause, reason: 'Could not read Market projection facts' });
export const marketNotAttested = () => unavailable('Market could not attest the requested projection tuple');
export const marketNotEstablished = () =>
  unavailable('Market answer does not establish the requested projection tuple');

/** The Guest B2C Market leg: Market's Guest projection read and its published exchange check. */
const guestMarketLeg = (
  request: GuestProjectionMarketTupleRequest,
  port: GuestProjectionOwnerPorts['market'],
): ProjectionMarketLeg => ({
  call: guestProjectionMarketCall,
  read: (authorization) =>
    port(request, ...authorization).pipe(
      Effect.mapError(marketReadFailed),
      Effect.flatMap((market) => {
        if (market.outcome === 'GUEST_PROJECTION_MARKET_TUPLE_UNAVAILABLE') {
          return Effect.fail(marketNotAttested());
        }
        // Market's published exchange decides whether this answer is evidence for this exact request: its stamped
        // Guest predicate, one owner instant and end, and the requested Market, seller, Storefront and language.
        if (!Schema.is(GuestProjectionMarketTupleExchangeSchema)({ request, response: market })) {
          return Effect.fail(marketNotEstablished());
        }
        return Effect.succeed<ProjectionMarketAnswer>(
          market.outcome === 'GUEST_PROJECTION_MARKET_TUPLE_CURRENT'
            ? { kind: 'CURRENT', stamp: market, tuple: market.tuple }
            : { kind: 'NOT_ELIGIBLE', stamp: market },
        );
      }),
    ),
});

/**
 * The Market leg of one slice, fenced by the Registry: the first Registry read fences its revision and horizon, the
 * Market leg is read under its own registered call, and the Registry is read again at the Market-owned instant. That
 * second read is the Registry fact the basis evaluator uses.
 */
export const readMarketBetweenRegistryReads = Effect.fn('ProjectionOwnerFacts.marketLeg')(function* readMarketLeg(
  tuple: GuestProjectionRequestedTuple,
  before: CurrentStorefrontApplicationResponse,
  issue: ReturnType<typeof ownerCredential>,
  readRegistry: ReturnType<typeof registryReader>,
  leg: ProjectionMarketLeg,
) {
  const market = yield* leg.read(yield* issue(leg.call));
  const after = yield* readRegistry(market.stamp.effectiveAt);
  const answeredAt = yield* trustedNow;
  if (hasExpired(market.stamp.nextApplicabilityBoundary, answeredAt)) {
    return yield* unavailable('Market projection facts expired before the answer');
  }
  return yield* mapOwnerFacts(tuple, answeredAt, before, market, after);
});

export const readGuestProjectionOwnerFacts = Effect.fn('GuestProjectionOwnerFacts.read')(function* readFacts(
  scope: OperationalScope,
  request: GuestProjectionRequestedTuple,
  ports: GuestProjectionOwnerPorts = ownerPorts,
) {
  const { compositionRevision, legalEntityId, tenantId } = yield* verifyProjectionSource(
    scope,
    request,
    guestProjectionBasisEntrypoint,
  );
  const tuple = yield* Schema.decodeUnknownEffect(GuestProjectionTupleSchema)(request, strict).pipe(
    Effect.mapError(
      (cause) => new GuestProjectionInvalidTuple({ cause, reason: 'Invalid Guest projection tuple', retryable: false }),
    ),
  );
  const marketRequest = yield* Schema.decodeUnknownEffect(GuestProjectionMarketTupleRequestSchema)(
    marketProjectionRequestInput(tuple, tenantId, legalEntityId),
    strict,
  ).pipe(
    Effect.mapError(
      (cause) =>
        new GuestProjectionInvalidTuple({ cause, reason: 'Invalid Market projection request', retryable: false }),
    ),
  );
  const issue = ownerCredential(scope, compositionRevision, ports.acquire);
  const readRegistry = registryReader(issue, ports.registry, guestProjectionRegistryCall, {
    channel: tuple.channel,
    storefrontAppId: tuple.storefrontAppId,
    tenantId,
  });

  const startedAt = yield* trustedNow;
  const before = yield* readRegistry(startedAt);
  if (before.outcome === 'STALE' || before.outcome === 'UNAVAILABLE') {
    return yield* unavailable('Registry could not attest the requested Storefront');
  }
  return yield* readMarketBetweenRegistryReads(
    tuple,
    before,
    issue,
    readRegistry,
    guestMarketLeg(marketRequest, ports.market),
  );
});
