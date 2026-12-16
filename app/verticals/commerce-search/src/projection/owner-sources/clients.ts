import { executeSealGuestDiscoveryCoverageWithAuthorization } from '@app/assortment-contracts/seal-guest-discovery-coverage/client';
import { executeCatalogSearchPricingWithAuthorization } from '@app/catalog-selection-contracts/catalog-search-pricing/client';
import { executeCatalogSearchSelectionsWithAuthorization } from '@app/catalog-selection-contracts/catalog-search-selections/client';
import { executeCatalogSearchSourceWithAuthorization } from '@app/catalog-selection-contracts/catalog-search-source/client';
import { executeGuestDiscoverySliceBasisWithAuthorization } from '@app/commerce-customer-context-contracts/guest-discovery-slice-basis/client';
import { CoreSearchProjectionUnavailable } from '@app/core-runtime';
import type { OutboxWorkerHandlerContext } from '@app/core-runtime';
import { acquireDelegatedGatewayContext } from '@app/shared-contracts/gateway-context-server';
import { Context, Effect, Layer } from 'effect';
import { SecureRandom } from 'effect/crypto';

import { discoveryBuildDestinations } from './requirements.ts';

const crypto = SecureRandom.make((size) => globalThis.crypto.getRandomValues(new Uint8Array(size)));

type Destination = (typeof discoveryBuildDestinations)[keyof typeof discoveryBuildDestinations];
type Acquirer = typeof acquireDelegatedGatewayContext;
type Authorization = Effect.Success<ReturnType<Acquirer>>;

/** Each execution exchanges the verified worker delivery for a new seller-scoped owner assertion. */
export const makeDiscoveryBuildSources = (
  { context, legalEntityId }: { readonly context: OutboxWorkerHandlerContext; readonly legalEntityId: string },
  acquire: Acquirer = acquireDelegatedGatewayContext,
) => {
  const requestCorrelation = context.correlationId ?? context.messageId;
  const call =
    <Request, Response, Failure>(
      { audience, declarationKey, operationRequirementKey }: Destination,
      execute: (
        request: Request,
        authorization: Authorization['authorization'],
        correlation: string,
        options: { readonly baseUrl: string; readonly compositionRevision: string },
      ) => Effect.Effect<Response, Failure>,
    ) =>
    (request: Request): Effect.Effect<Response, InstanceType<typeof CoreSearchProjectionUnavailable>> =>
      Effect.suspend(() =>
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
        Effect.mapError(
          (cause) =>
            new CoreSearchProjectionUnavailable({
              cause,
              code: 'core_search_projection_unavailable',
              reason: `Governed discovery build source unavailable: ${audience}`,
            }),
        ),
      );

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
