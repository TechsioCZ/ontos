import { executeProductDetailWithAuthorization } from '@app/catalog-selection-contracts/product-detail/client';
import type { ProductDetailRequest, ProductDetailResponse } from '@app/catalog-selection-contracts/product-detail';
import type {
  CatalogProductInventoryRequest,
  CatalogProductInventoryResponse,
} from '@app/catalog-selection-contracts/catalog-product-inventory';
import { executeCatalogProductInventoryWithAuthorization } from '@app/catalog-selection-contracts/catalog-product-inventory/client';
import { CoreSearchProjectionUnavailable } from '@app/core-runtime';
import type { OutboxWorkerHandlerContext } from '@app/core-runtime';
import type { CallOutcome } from '@app/core-runtime/sdk';
import { acquireDelegatedGatewayContext } from '@app/shared-contracts/gateway-context-server';
import { Effect } from 'effect';
import { SecureRandom } from 'effect/crypto';

import { atProductTitleRebuildStage } from '../projection/product-title-rebuild-diagnostics.ts';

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
          const authority = yield* catalogAuthority(context, productTitleCatalogInventoryDeclaration).pipe(
            atProductTitleRebuildStage(context, 'inventory-delegation'),
          );
          return yield* executeCatalogProductInventoryWithAuthorization(
            request,
            authority.authorization,
            requestCorrelation,
            {
              baseUrl: authority.apiBaseUrl,
              compositionRevision: authority.compositionRevision,
            },
          ).pipe(atProductTitleRebuildStage(context, 'inventory-response'));
        }),
      ),
    product: (request) =>
      catalogOutcome(
        Effect.gen(function* readProduct() {
          const authority = yield* catalogAuthority(context, productTitleCatalogDetailDeclaration).pipe(
            atProductTitleRebuildStage(context, 'detail-delegation'),
          );
          return yield* executeProductDetailWithAuthorization(request, authority.authorization, requestCorrelation, {
            baseUrl: authority.apiBaseUrl,
            compositionRevision: authority.compositionRevision,
          }).pipe(atProductTitleRebuildStage(context, 'detail-response'));
        }),
      ),
  };
};
