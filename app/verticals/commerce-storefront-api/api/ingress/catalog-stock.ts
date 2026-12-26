import { StorefrontProductListingRequestSchema } from '@app/assortment-storefront-contracts/storefront-product-listing';
import { executeStorefrontProductListingWithAuthorization } from '@app/assortment-storefront-contracts/storefront-product-listing/client';
import type { StorefrontChannelRequestContext } from '@app/commerce-storefront-api-contracts/channel-request';
import type {
  StorefrontCatalogStock,
  StorefrontCatalogStockQuestion,
} from '@app/commerce-storefront-api-contracts/storefront-catalog-reads';
import { Effect, Option } from 'effect';

import { callStorefrontOwner } from './channel-gateway.ts';
import { readListingStock } from './listing-stock.ts';
import { mapAssortmentReadFailure, productVisibilityRefusals } from './owner-outcome-mapping.ts';
import { askStorefrontPurchasingContext } from './purchasing-context.ts';
import { assortmentCredential, finishByOf, ownerCall, ownerRequest } from './visible-product.ts';

const route = 'storefront-catalog-reads.stock';
const catalogRef = <Kind extends string>(tenantId: string, resourceType: Kind, resourceId: string) =>
  ({
    moduleId: 'commerce.catalog',
    resourceId,
    resourceType,
    tenantId,
  }) as const;

/** Only disclosable Products reach Availability, which verifies exact Variant membership and Unit with Catalog. */
export const readCatalogStock = Effect.fn('StorefrontCatalog.stock')(function* readStock(
  { payload: { items, marketId } }: { readonly payload: StorefrontCatalogStockQuestion },
  channel: StorefrontChannelRequestContext,
) {
  const productIds = new Set(items.map((item) => item.productId));
  const question = yield* ownerRequest(channel, StorefrontProductListingRequestSchema, {
    marketId,
    productIds: [...productIds],
  });
  const [credential, options] = ownerCall(yield* assortmentCredential(channel));
  const visibility = yield* callStorefrontOwner(
    channel,
    executeStorefrontProductListingWithAuthorization(question, credential, channel.correlationId, options),
    mapAssortmentReadFailure,
  );
  if (visibility.outcome !== 'EVALUATED') {
    return yield* channel.refuse(productVisibilityRefusals[visibility.outcome]);
  }
  const visible = new Set<string>(visibility.disclosableProductIds);
  if (
    visibility.channel !== channel.channel ||
    visibility.marketId !== marketId ||
    visible.size !== visibility.disclosableProductIds.length ||
    visibility.disclosableProductIds.some((id) => !productIds.has(id))
  ) {
    return yield* channel.refuse({ code: 'ASSORTMENT_VERIFICATION_UNAVAILABLE' });
  }
  const { tenantId } = channel;
  const selected = items.filter(({ productId }) => visible.has(productId));
  const finishBy = yield* finishByOf(route, channel.startedAtMillis).pipe(
    Effect.catchTag('ConfigError', () => channel.refuse({ code: 'PRODUCT_DATA_UNAVAILABLE' })),
  );
  const answered = yield* readListingStock(
    channel,
    marketId,
    selected.map(({ productId, unitId, variantId }) => ({
      productRef: catalogRef(tenantId, 'commerce.catalog.product', productId),
      variants: [
        {
          unitRef: catalogRef(tenantId, 'commerce.catalog.product-unit', unitId),
          variantRef: catalogRef(tenantId, 'commerce.catalog.variant', variantId),
        },
      ],
    })),
    askStorefrontPurchasingContext(channel, marketId),
    finishBy,
  );
  // The listing read verifies the exact questions, context and deadline before releasing any amount.
  const byVariant = new Map(
    Option.getOrElse(answered, () => []).map((item) => [item.selection.variantRef.resourceId, item]),
  );
  return {
    items: items.map((item): StorefrontCatalogStock['items'][number] => {
      const answer = byVariant.get(item.variantId);
      return answer?.available === undefined || answer.state === 'UNKNOWN'
        ? { ...item, state: 'UNKNOWN' }
        : { ...item, amount: answer.available.amount, state: answer.state };
    }),
    marketId,
  };
});
