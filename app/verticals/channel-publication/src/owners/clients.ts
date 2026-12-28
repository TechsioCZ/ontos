import { executeStorefrontAddressesWithAuthorization } from '@app/storefront-url-contracts/storefront-addresses/client';
import type { StorefrontAddressesRequest } from '@app/storefront-url-contracts/storefront-addresses';
import {
  StorefrontAddressesAuthenticationProblemSchema,
  StorefrontAddressesForbiddenProblemSchema,
} from '@app/storefront-url-contracts/storefront-addresses';
import {
  PublicationDisclosureAuthenticationProblemSchema,
  PublicationDisclosureForbiddenProblemSchema,
} from '@app/assortment-contracts/publication-disclosure';
import type { PublicationDisclosureRequest } from '@app/assortment-contracts/publication-disclosure';
import { executePublicationDisclosureWithAuthorization } from '@app/assortment-contracts/publication-disclosure/client';
import {
  PublicationAvailabilityAuthenticationProblemSchema,
  PublicationAvailabilityForbiddenProblemSchema,
} from '@app/availability-contracts/publication-availability';
import type { PublicationAvailabilityRequest } from '@app/availability-contracts/publication-availability';
import { executePublicationAvailabilityWithAuthorization } from '@app/availability-contracts/publication-availability/client';
import {
  CatalogPublicationSourceAuthenticationProblemSchema,
  CatalogPublicationSourceForbiddenProblemSchema,
} from '@app/catalog-selection-contracts/catalog-publication-source';
import type { CatalogPublicationSourceRequest } from '@app/catalog-selection-contracts/catalog-publication-source';
import { executeCatalogPublicationSourceWithAuthorization } from '@app/catalog-selection-contracts/catalog-publication-source/client';
import {
  CatalogTaxCategoryAuthenticationProblemSchema,
  CatalogTaxCategoryForbiddenProblemSchema,
} from '@app/catalog-selection-contracts/catalog-tax-category';
import type { CatalogTaxCategoryRequest } from '@app/catalog-selection-contracts/catalog-tax-category';
import { executeCatalogTaxCategoryWithAuthorization } from '@app/catalog-selection-contracts/catalog-tax-category/client';
import { executeResolveCommerceMarketWithAuthorization } from '@app/commerce-market-catalog-contracts/resolve-commerce-market/client';
import {
  ResolveCommerceMarketAuthenticationProblemSchema,
  ResolveCommerceMarketForbiddenProblemSchema,
} from '@app/commerce-market-catalog-contracts/resolve-commerce-market';
import type { ResolveCommerceMarketRequest } from '@app/commerce-market-catalog-contracts/resolve-commerce-market';
import {
  PublicMinimumQuantityAuthenticationProblemSchema,
  PublicMinimumQuantityForbiddenProblemSchema,
} from '@app/commerce-customer-context-contracts/public-minimum-quantity';
import type { PublicMinimumQuantityRequest } from '@app/commerce-customer-context-contracts/public-minimum-quantity';
import { executePublicMinimumQuantityWithAuthorization } from '@app/commerce-customer-context-contracts/public-minimum-quantity/client';
import {
  ContentChangesAuthenticationProblemSchema,
  ContentChangesForbiddenProblemSchema,
} from '@app/content-contracts/content-changes';
import type { ContentChangesRequest } from '@app/content-contracts/content-changes';
import { executeContentChangesWithAuthorization } from '@app/content-contracts/content-changes/client';
import {
  PublishedContentAuthenticationProblemSchema,
  PublishedContentForbiddenProblemSchema,
} from '@app/content-contracts/published-content';
import type { PublishedContentRequest } from '@app/content-contracts/published-content';
import {
  PublishedContentSetAuthenticationProblemSchema,
  PublishedContentSetForbiddenProblemSchema,
} from '@app/content-contracts/published-content-set';
import type { PublishedContentSetRequest } from '@app/content-contracts/published-content-set';
import { executePublishedContentSetWithAuthorization } from '@app/content-contracts/published-content-set/client';
import { executePublishedContentWithAuthorization } from '@app/content-contracts/published-content/client';
import {
  PublicOfferPriceAuthenticationProblemSchema,
  PublicOfferPriceForbiddenProblemSchema,
} from '@app/pricing-contracts/public-offer-price';
import type { PublicOfferPriceRequest } from '@app/pricing-contracts/public-offer-price';
import { executePublicOfferPriceWithAuthorization } from '@app/pricing-contracts/public-offer-price/client';
import {
  RetentionClassificationAuthenticationProblemSchema,
  RetentionClassificationForbiddenProblemSchema,
} from '@app/privacy-contracts/retention-classification';
import type { RetentionClassificationRequest } from '@app/privacy-contracts/retention-classification';
import { executeRetentionClassificationWithAuthorization } from '@app/privacy-contracts/retention-classification/client';
import { GatewayAuthenticationRequiredProblemSchema, GatewayForbiddenProblemSchema } from '@app/shared-contracts';
import {
  acquireDelegatedGatewayContext,
  GatewayDelegationSourceError,
} from '@app/shared-contracts/gateway-context-server';
import {
  CurrentStorefrontApplicationAuthenticationProblemSchema,
  CurrentStorefrontApplicationForbiddenProblemSchema,
} from '@app/storefront-registry-contracts/current-storefront-application';
import type { CurrentStorefrontApplicationRequest } from '@app/storefront-registry-contracts/current-storefront-application';
import { executeCurrentStorefrontApplicationWithAuthorization } from '@app/storefront-registry-contracts/current-storefront-application/client';
import {
  StorefrontDispatchTimeAuthenticationProblemSchema,
  StorefrontDispatchTimeForbiddenProblemSchema,
} from '@app/storefront-registry-contracts/storefront-dispatch-time';
import type { StorefrontDispatchTimeRequest } from '@app/storefront-registry-contracts/storefront-dispatch-time';
import { executeStorefrontDispatchTimeWithAuthorization } from '@app/storefront-registry-contracts/storefront-dispatch-time/client';
import {
  PublicGrossPriceAuthenticationProblemSchema,
  PublicGrossPriceForbiddenProblemSchema,
} from '@app/tax-contracts/public-gross-price';
import type { PublicGrossPriceRequest } from '@app/tax-contracts/public-gross-price';
import { executePublicGrossPriceWithAuthorization } from '@app/tax-contracts/public-gross-price/client';
import { Duration, Effect, Match, Option, Predicate, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { OwnerReadAuthority, isDelivery } from './authority.ts';
import type { OwnerReadCaller } from './authority.ts';
import { CatalogTenantMismatch } from './catalog/source.ts';
import type { CatalogSourceAsk } from './catalog/source.ts';
import type { ContentReadsAsk } from './content/ports.ts';
import { ownerReadDestinations } from './requirements.ts';
import type { OwnerReadDestination } from './requirements.ts';
/*
 * The governed calls to the Storefront Registry, the Commerce Market Catalog, the Catalog, Content, Assortment and
 * Customer Context (#1722). Each call exchanges its caller for a new assertion at the Shell: the delivery being built,
 * or the person running an operator Action. A feed's Market and minimum quantity are asked in the selling legal entity of
 * the context; the application, the Catalog, Content, Assortment and the discovery of a Storefront's Markets belong to
 * the Tenant. Content answers a publication build only, so nobody else asks it.
 */

const OWNER_CALL_TIMEOUT = Duration.seconds(10);
/** The Shell or the owner said no; anything else is an owner that could not be asked. */
const isRefusal = Schema.is(
  Schema.Union([
    CatalogPublicationSourceAuthenticationProblemSchema,
    CatalogPublicationSourceForbiddenProblemSchema,
    CatalogTaxCategoryAuthenticationProblemSchema,
    CatalogTaxCategoryForbiddenProblemSchema,
    ContentChangesAuthenticationProblemSchema,
    ContentChangesForbiddenProblemSchema,
    CurrentStorefrontApplicationAuthenticationProblemSchema,
    CurrentStorefrontApplicationForbiddenProblemSchema,
    GatewayAuthenticationRequiredProblemSchema,
    GatewayDelegationSourceError,
    GatewayForbiddenProblemSchema,
    PublicGrossPriceAuthenticationProblemSchema,
    PublicGrossPriceForbiddenProblemSchema,
    PublicOfferPriceAuthenticationProblemSchema,
    PublicOfferPriceForbiddenProblemSchema,
    PublicationAvailabilityAuthenticationProblemSchema,
    PublicationAvailabilityForbiddenProblemSchema,
    PublishedContentAuthenticationProblemSchema,
    PublishedContentForbiddenProblemSchema,
    PublishedContentSetAuthenticationProblemSchema,
    PublishedContentSetForbiddenProblemSchema,
    PublicationDisclosureAuthenticationProblemSchema,
    PublicationDisclosureForbiddenProblemSchema,
    PublicMinimumQuantityAuthenticationProblemSchema,
    PublicMinimumQuantityForbiddenProblemSchema,
    ResolveCommerceMarketAuthenticationProblemSchema,
    ResolveCommerceMarketForbiddenProblemSchema,
    RetentionClassificationAuthenticationProblemSchema,
    RetentionClassificationForbiddenProblemSchema,
    StorefrontAddressesAuthenticationProblemSchema,
    StorefrontAddressesForbiddenProblemSchema,
    StorefrontDispatchTimeAuthenticationProblemSchema,
    StorefrontDispatchTimeForbiddenProblemSchema,
  ]),
);

const crypto = SecureRandom.make((size) => globalThis.crypto.getRandomValues(new Uint8Array(size)));

export class OwnerCallFailed extends Schema.TaggedError<OwnerCallFailed>()('OwnerCallFailed', {
  /** The failure's own tag, never its message or values. */
  failure: Schema.String,
  reason: Schema.Literals(['NOT_ADMITTED', 'OWNER_UNAVAILABLE']),
  /** The status the owner itself answered; absent when the Shell delegated nothing or the owner did not answer. */
  status: Schema.optionalKey(Schema.Finite),
}) {}

const fieldsOf = (failure: { readonly _tag: string }) => ({
  failure: failure._tag,
  reason: isRefusal(failure) ? ('NOT_ADMITTED' as const) : ('OWNER_UNAVAILABLE' as const),
});

const failed = (failure: { readonly _tag: string }) => new OwnerCallFailed(fieldsOf(failure));

/** A failure of the owner's own Read, with the status of its problem where it answered one. */
const answered = (failure: { readonly _tag: string }) =>
  Predicate.hasProperty(failure, 'status') && Predicate.isNumber(failure.status)
    ? new OwnerCallFailed({ ...fieldsOf(failure), status: failure.status })
    : failed(failure);

export type OwnerCallAcquirer = typeof acquireDelegatedGatewayContext;

type Authorization = Effect.Success<ReturnType<OwnerCallAcquirer>>;

export const tenantOf = (caller: OwnerReadCaller): string =>
  Match.value(caller).pipe(
    Match.tagsExhaustive({
      Delivery: ({ context }) => context.tenantId,
      Requester: ({ scope }) => scope.tenantId,
    }),
  );

/** The delegation request of one call; `seller` is stated only where the owner answers within one company. */
const delegationOf = (caller: OwnerReadCaller, destination: OwnerReadDestination, seller: string | undefined) => {
  const { audience, declarationKey, operationRequirementKey } = destination;
  return Match.value(caller).pipe(
    Match.tagsExhaustive({
      Delivery: ({ context }) => {
        const subject = { _tag: 'RegisteredWorkload' as const, context, declarationKey, operationRequirementKey };
        return {
          audience,
          legalEntityScope: seller === undefined ? ('tenant' as const) : ('subject' as const),
          requestCorrelation: context.correlationId ?? context.messageId,
          subject: seller === undefined ? subject : { ...subject, legalEntityId: seller },
        };
      },
      Requester: ({ scope }) => ({
        audience,
        legalEntityScope:
          seller !== undefined && scope.legalEntityId === seller ? ('subject' as const) : ('tenant' as const),
        requestCorrelation: scope.correlationId,
        subject: { _tag: 'Assertion' as const, scope },
      }),
    }),
  );
};

export const ownerCallsFor = (caller: OwnerReadCaller, acquire: OwnerCallAcquirer = acquireDelegatedGatewayContext) => {
  const call = <Response, Failure extends { readonly _tag: string }>(
    destination: OwnerReadDestination,
    seller: string | undefined,
    execute: (
      credential: Authorization['authorization'],
      requestCorrelation: string,
      options: { readonly baseUrl: string; readonly compositionRevision: string },
    ) => Effect.Effect<Response, Failure>,
  ): Effect.Effect<Response, OwnerCallFailed> =>
    Effect.suspend(() => {
      const request = delegationOf(caller, destination, seller);
      return acquire({ ...request, callingAppId: 'channel-publication' }, crypto).pipe(
        Effect.mapError(failed),
        Effect.flatMap(({ apiBaseUrl, authorization, compositionRevision }) =>
          execute(authorization, request.requestCorrelation, { baseUrl: apiBaseUrl, compositionRevision }).pipe(
            Effect.mapError(answered),
          ),
        ),
      );
    }).pipe(
      Effect.timeout(OWNER_CALL_TIMEOUT),
      Effect.catchTag('TimeoutError', (failure) => failure.pipe(failed, Effect.fail)),
    );

  return {
    addresses: (request: StorefrontAddressesRequest) =>
      call(ownerReadDestinations.addresses, undefined, (...authorized) =>
        executeStorefrontAddressesWithAuthorization(request, ...authorized),
      ),
    application: (request: CurrentStorefrontApplicationRequest) =>
      call(ownerReadDestinations.application, undefined, (...authorized) =>
        executeCurrentStorefrontApplicationWithAuthorization(request, ...authorized),
      ),
    assortment: (request: PublicationDisclosureRequest) =>
      call(ownerReadDestinations.assortment, undefined, (...authorized) =>
        executePublicationDisclosureWithAuthorization(request, ...authorized),
      ),
    catalog: (request: CatalogPublicationSourceRequest) =>
      call(ownerReadDestinations.catalog, undefined, (...authorized) =>
        executeCatalogPublicationSourceWithAuthorization(request, ...authorized),
      ),
    catalogTaxCategory: (request: CatalogTaxCategoryRequest) =>
      call(ownerReadDestinations.taxCategory, undefined, (...authorized) =>
        executeCatalogTaxCategoryWithAuthorization(request, ...authorized),
      ),
    contentChanges: (request: ContentChangesRequest) =>
      call(ownerReadDestinations.contentChanges, undefined, (...authorized) =>
        executeContentChangesWithAuthorization(request, ...authorized),
      ),
    contentPublished: (request: PublishedContentRequest) =>
      call(ownerReadDestinations.contentPublished, undefined, (...authorized) =>
        executePublishedContentWithAuthorization(request, ...authorized),
      ),
    contentSet: (request: PublishedContentSetRequest) =>
      call(ownerReadDestinations.contentSet, undefined, (...authorized) =>
        executePublishedContentSetWithAuthorization(request, ...authorized),
      ),
    dispatchTime: (request: StorefrontDispatchTimeRequest) =>
      call(ownerReadDestinations.dispatchTime, undefined, (...authorized) =>
        executeStorefrontDispatchTimeWithAuthorization(request, ...authorized),
      ),
    market: (request: ResolveCommerceMarketRequest, sellingLegalEntityId: string) =>
      call(ownerReadDestinations.market, sellingLegalEntityId, (...authorized) =>
        executeResolveCommerceMarketWithAuthorization(request, ...authorized),
      ),
    marketDiscovery: (request: ResolveCommerceMarketRequest) =>
      call(ownerReadDestinations.marketDiscovery, undefined, (...authorized) =>
        executeResolveCommerceMarketWithAuthorization(request, ...authorized),
      ),
    publicationAvailability: (request: PublicationAvailabilityRequest, sellingLegalEntityId: string) =>
      call(ownerReadDestinations.availability, sellingLegalEntityId, (...authorized) =>
        executePublicationAvailabilityWithAuthorization(request, ...authorized),
      ),
    publicGrossPrice: (request: PublicGrossPriceRequest, sellingLegalEntityId: string) =>
      call(ownerReadDestinations.grossPrice, sellingLegalEntityId, (...authorized) =>
        executePublicGrossPriceWithAuthorization(request, ...authorized),
      ),
    publicMinimumQuantity: (request: PublicMinimumQuantityRequest, sellingLegalEntityId: string) =>
      call(ownerReadDestinations.minimumQuantity, sellingLegalEntityId, (...authorized) =>
        executePublicMinimumQuantityWithAuthorization(request, ...authorized),
      ),
    publicOfferPrice: (request: PublicOfferPriceRequest, sellingLegalEntityId: string) =>
      call(ownerReadDestinations.offerPrice, sellingLegalEntityId, (...authorized) =>
        executePublicOfferPriceWithAuthorization(request, ...authorized),
      ),
    retentionRules: (request: RetentionClassificationRequest, controllerLegalEntityId: string) =>
      call(ownerReadDestinations.retentionRules, controllerLegalEntityId, (...authorized) =>
        executeRetentionClassificationWithAuthorization(request, ...authorized),
      ),
  };
};

/** What one Read of the Market Catalog and of the Registry answers, as the builders keep it for one build (#2244). */
export type MarketDiscoveryAnswer = Effect.Success<ReturnType<ReturnType<typeof ownerCallsFor>['marketDiscovery']>>;
export type RegistryApplicationAnswer = Effect.Success<ReturnType<ReturnType<typeof ownerCallsFor>['application']>>;

/** Check the basis before any Catalog answer can be projected, retried or kept by a build. */
export const catalogAskWith = (acquire?: OwnerCallAcquirer): CatalogSourceAsk =>
  Effect.fn('OwnerCalls.catalog')(function* askCatalog(request: CatalogPublicationSourceRequest) {
    const caller = yield* OwnerReadAuthority;
    if (Option.isNone(caller)) {
      return yield* new OwnerCallFailed({ failure: 'NoOwnerReadCaller', reason: 'NOT_ADMITTED' });
    }
    const answer = yield* ownerCallsFor(caller.value, acquire).catalog(request);
    if (answer.basis.tenantId !== tenantOf(caller.value)) {
      return yield* new CatalogTenantMismatch();
    }
    return answer;
  });

/** Content admits the builder of a publication only (#2230), so it is asked inside a claimed delivery and nowhere else. */
export const contentAskWith = (acquire?: OwnerCallAcquirer): ContentReadsAsk => {
  const delivered = Effect.gen(function* deliveredContentCalls() {
    const authority = yield* OwnerReadAuthority;
    const caller = authority.pipe(Option.filter(isDelivery));
    if (Option.isNone(caller)) {
      return yield* new OwnerCallFailed({ failure: 'NoBuildDelivery', reason: 'NOT_ADMITTED' });
    }
    return ownerCallsFor(caller.value, acquire);
  });
  return {
    changes: (request) => delivered.pipe(Effect.flatMap((calls) => calls.contentChanges(request))),
    published: (request) => delivered.pipe(Effect.flatMap((calls) => calls.contentPublished(request))),
    set: (request) => delivered.pipe(Effect.flatMap((calls) => calls.contentSet(request))),
  };
};
