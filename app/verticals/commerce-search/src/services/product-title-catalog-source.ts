import { ProductDetailApi } from '@app/catalog/api/product-detail';
import type { ProductDetailRequest, ProductDetailResponse } from '@app/catalog/api/product-detail';
import type {
  CatalogProductInventoryRequest,
  CatalogProductInventoryResponse,
} from '@app/catalog-selection-contracts/catalog-product-inventory';
import { executeCatalogProductInventoryWithAuthorization } from '@app/catalog-selection-contracts/catalog-product-inventory/client';
import { CoreSearchProjectionUnavailable } from '@app/core-runtime';
import type { OutboxWorkerHandlerContext } from '@app/core-runtime';
import type { CallOutcome } from '@app/core-runtime/sdk';
import { makeGovernedEffectBffClient } from '@app/shared-contracts/client-runtime';
import { acquireDelegatedGatewayContext } from '@app/shared-contracts/gateway-context-server';
import { Effect, Redacted } from 'effect';
import { SecureRandom } from 'effect/crypto';

export const productTitleCatalogInventoryDeclaration = 'commerce.catalog.catalog-product-inventory.read';
export const productTitleCatalogDetailDeclaration = 'commerce.catalog.product-detail.read';

export interface ProductTitleCatalogSource {
  readonly inventory: (
    request: CatalogProductInventoryRequest,
  ) => Effect.Effect<CallOutcome<CatalogProductInventoryResponse>>;
  readonly product: (request: ProductDetailRequest) => Effect.Effect<CallOutcome<ProductDetailResponse>>;
}

export const productTitleProjectionUnavailable = (reason: string) =>
  new CoreSearchProjectionUnavailable({ code: 'core_search_projection_unavailable', reason });

const crypto = SecureRandom.make((size) => globalThis.crypto.getRandomValues(new Uint8Array(size)));

const catalogAuthority = (context: OutboxWorkerHandlerContext, declarationKey: string) =>
  acquireDelegatedGatewayContext(
    {
      audience: 'catalog',
      legalEntityScope: 'tenant',
      requestCorrelation: context.correlationId ?? context.messageId,
      subject: { _tag: 'RegisteredWorkload', context, declarationKey },
    },
    crypto,
  );

const catalogOutcome = <Value, Failure>(operation: Effect.Effect<Value, Failure>): Effect.Effect<CallOutcome<Value>> =>
  Effect.match(operation, {
    onFailure: (cause) => ({
      _tag: 'Unavailable',
      cause,
      reason: 'Governed Catalog source unavailable',
      retryable: true,
    }),
    onSuccess: (value) => ({ _tag: 'Ok', value }),
  });

/** A new assertion per operation: the gateway binds it to the actual running worker delivery. */
export const productTitleCatalogSourceForWorker = (context: OutboxWorkerHandlerContext): ProductTitleCatalogSource => {
  const requestCorrelation = context.correlationId ?? context.messageId;
  return {
    inventory: (request) =>
      catalogOutcome(
        Effect.gen(function* readInventory() {
          const authority = yield* catalogAuthority(context, productTitleCatalogInventoryDeclaration);
          return yield* executeCatalogProductInventoryWithAuthorization(
            request,
            authority.authorization,
            requestCorrelation,
            {
              baseUrl: authority.apiBaseUrl,
              compositionRevision: authority.compositionRevision,
            },
          );
        }),
      ),
    product: (payload) =>
      catalogOutcome(
        Effect.gen(function* readProduct() {
          const authority = yield* catalogAuthority(context, productTitleCatalogDetailDeclaration);
          const client = yield* makeGovernedEffectBffClient(
            {
              api: ProductDetailApi,
              credential: Redacted.make(authority.authorization),
              defaultApiPrefix: '/catalog-api',
              requestCorrelation,
            },
            { baseUrl: authority.apiBaseUrl, compositionRevision: authority.compositionRevision },
          );
          return yield* client.productDetail.execute({ payload });
        }),
      ),
  };
};
