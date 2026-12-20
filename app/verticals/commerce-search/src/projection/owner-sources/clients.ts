import { executeSealGuestDiscoveryCoverageWithAuthorization } from '@app/assortment-contracts/seal-guest-discovery-coverage/client';
import { executeCatalogSearchPricingWithAuthorization } from '@app/catalog-selection-contracts/catalog-search-pricing/client';
import { executeCatalogSearchSelectionsWithAuthorization } from '@app/catalog-selection-contracts/catalog-search-selections/client';
import { executeCatalogSearchSourceWithAuthorization } from '@app/catalog-selection-contracts/catalog-search-source/client';
import { executeGuestDiscoverySliceBasisWithAuthorization } from '@app/commerce-customer-context-contracts/guest-discovery-slice-basis/client';
import type { CoreSearchProjectionUnavailable, OutboxWorkerHandlerContext } from '@app/core-runtime';
import { acquireDelegatedGatewayContext } from '@app/shared-contracts/gateway-context-server';
import type { ProblemDetailsStatus } from '@app/shared-contracts/problem-details';
import { Context, Effect, Layer, Match, Predicate } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { HttpClientError } from 'effect/http';

import type { RunStallCode, RunStallOwner } from '../../database/run-stall.ts';
import { DiscoveryOwnerUnavailable } from './discovery-owner-unavailable.ts';
import { discoveryBuildDestinations } from './requirements.ts';

/** The class of every status an owner answers with: declared Problem Details statuses, HTTP Gone and gateway failures. */
const statusClasses = {
  400: 'INVALID',
  401: 'REFUSED',
  403: 'REFUSED',
  404: 'NOT_FOUND',
  405: 'INVALID',
  409: 'CONFLICT',
  410: 'NOT_FOUND',
  411: 'INVALID',
  422: 'REFUSED',
  428: 'CONFLICT',
  429: 'UNAVAILABLE',
  500: 'INTERNAL',
  502: 'UNAVAILABLE',
  503: 'UNAVAILABLE',
  504: 'TIMEOUT',
} as const satisfies Record<ProblemDetailsStatus | 410 | 502, RunStallCode>;
const statusClass = new Map<number, RunStallCode>(
  Object.entries(statusClasses).map(([status, code]) => [Number(status), code]),
);
const classOfStatus = (status: number) => statusClass.get(status) ?? 'UNKNOWN';

/** A transport failure never reached the owner; a request it could not encode or address is invalid. */
const classOfClientError = ({ reason }: HttpClientError.HttpClientError): RunStallCode =>
  Match.value(reason).pipe(
    Match.tag('TransportError', () => 'UNAVAILABLE' as const),
    Match.tag('EncodeError', 'InvalidUrlError', () => 'INVALID' as const),
    // An answer of a declared status that does not decode is invalid; any other status keeps its own class.
    Match.tag('DecodeError', 'EmptyBodyError', 'StatusCodeError', ({ response }) =>
      response.status < 300 ? 'INVALID' : classOfStatus(response.status),
    ),
    Match.exhaustive,
  );

/** The class of one declared owner failure, read from the failure the owner client returned and nothing it wraps. */
const classOf = <Failure>(failure: Failure): RunStallCode => {
  if (HttpClientError.isHttpClientError(failure)) {
    return classOfClientError(failure);
  }
  // A success answer outside the owner's contract.
  if (Predicate.isTagged(failure, 'SchemaError')) {
    return 'INVALID';
  }
  return Predicate.hasProperty(failure, 'status') && Predicate.isNumber(failure.status)
    ? classOfStatus(failure.status)
    : 'UNKNOWN';
};

/** The owner's failure, classified where its client returned it; the failure itself stays the cause. */
const ownerUnavailable = <Failure>(owner: RunStallOwner, cause: Failure) =>
  new DiscoveryOwnerUnavailable({
    cause,
    code: 'core_search_projection_unavailable',
    failure: classOf(cause),
    owner,
    reason: `Governed discovery build source unavailable: ${owner}`,
  });

const crypto = SecureRandom.make((size) => globalThis.crypto.getRandomValues(new Uint8Array(size)));

type Destination = (typeof discoveryBuildDestinations)[keyof typeof discoveryBuildDestinations];
type Acquirer = typeof acquireDelegatedGatewayContext;
type Authorization = Effect.Success<ReturnType<Acquirer>>;

/** One verified worker delivery: its handler context and the seller it runs for. */
export interface DiscoveryBuildDelivery {
  readonly context: OutboxWorkerHandlerContext;
  readonly legalEntityId: string;
}

/**
 * A governed owner call of one delivery. Each execution exchanges the verified worker delivery for a new seller-scoped
 * owner assertion of exactly that destination; any failure of the exchange or the call is unavailable.
 */
export const governedDiscoveryCall =
  ({ context, legalEntityId }: DiscoveryBuildDelivery, acquire: Acquirer = acquireDelegatedGatewayContext) =>
  <Request, Response, Failure>(
    { audience, declarationKey, operationRequirementKey }: Destination,
    execute: (
      request: Request,
      authorization: Authorization['authorization'],
      correlation: string,
      options: { readonly baseUrl: string; readonly compositionRevision: string },
    ) => Effect.Effect<Response, Failure>,
  ) =>
  (request: Request): Effect.Effect<Response, InstanceType<typeof CoreSearchProjectionUnavailable>> => {
    const requestCorrelation = context.correlationId ?? context.messageId;
    return Effect.suspend(() =>
      acquire(
        {
          audience,
          callingAppId: 'commerce-search',
          legalEntityScope: 'subject',
          requestCorrelation,
          subject: { _tag: 'RegisteredWorkload', context, declarationKey, legalEntityId, operationRequirementKey },
        },
        crypto,
      ),
    ).pipe(
      Effect.flatMap((authority) =>
        execute(request, authority.authorization, requestCorrelation, {
          baseUrl: authority.apiBaseUrl,
          compositionRevision: authority.compositionRevision,
        }),
      ),
      Effect.mapError((failure) => ownerUnavailable(audience, failure)),
    );
  };

/** The Guest discovery build reads of one delivery. */
export const makeDiscoveryBuildSources = (
  delivery: DiscoveryBuildDelivery,
  acquire: Acquirer = acquireDelegatedGatewayContext,
) => {
  const call = governedDiscoveryCall(delivery, acquire);
  return {
    catalog: call(discoveryBuildDestinations.catalog, executeCatalogSearchSourceWithAuthorization),
    catalogPricing: call(discoveryBuildDestinations.catalogPricing, executeCatalogSearchPricingWithAuthorization),
    catalogSelections: call(
      discoveryBuildDestinations.catalogSelections,
      executeCatalogSearchSelectionsWithAuthorization,
    ),
    coverage: call(discoveryBuildDestinations.coverage, executeSealGuestDiscoveryCoverageWithAuthorization),
    sliceBasis: call(discoveryBuildDestinations.sliceBasis, executeGuestDiscoverySliceBasisWithAuthorization),
  };
};

/** Shared Guest lanes never request purchase handoffs or customer-specific alternatives. */
export type GuestDiscoverySources = Pick<
  ReturnType<typeof makeDiscoveryBuildSources>,
  'catalog' | 'coverage' | 'sliceBasis'
>;

/** The governed owner reads of one verified delivery; the runner yields it instead of constructing it. */
export class DiscoveryBuildSourcesService extends Context.Service<
  DiscoveryBuildSourcesService,
  { readonly forDelivery: typeof makeDiscoveryBuildSources }
>()('@app/commerce-search/projection/owner-sources/clients/DiscoveryBuildSourcesService') {}

export const DiscoveryBuildSourcesLive = Layer.succeed(DiscoveryBuildSourcesService, {
  forDelivery: makeDiscoveryBuildSources,
});
