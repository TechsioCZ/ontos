import { Option, Schema } from 'effect';

import {
  StorefrontProductSearchResponseSchema,
  StorefrontSearchResponseSchema,
  StorefrontSearchSuggestionsResponseSchema,
} from '../../packages/commerce-storefront-api-contracts/src/search.ts';
import type { StorefrontSearchProduct } from '../../packages/commerce-storefront-api-contracts/src/search.ts';
import type { Exchange } from './http.mts';
import type { StorefrontRoute } from './storefront.mts';

const strict = { onExcessProperty: 'error' } as const;
const listing = Schema.decodeUnknownOption(Schema.fromJsonString(StorefrontProductSearchResponseSchema), strict);
const full = Schema.decodeUnknownOption(Schema.fromJsonString(StorefrontSearchResponseSchema), strict);
const suggestions = Schema.decodeUnknownOption(
  Schema.fromJsonString(StorefrontSearchSuggestionsResponseSchema),
  strict,
);

const firstProduct = (route: StorefrontRoute, body: string): StorefrontSearchProduct | undefined => {
  if (route === 'listing') {
    const page = Option.getOrUndefined(listing(body));
    return page?.state === 'results' ? page.items[0] : undefined;
  }
  if (route === 'full') {
    const page = Option.getOrUndefined(full(body));
    return page?.state === 'results' ? page.products.items[0] : undefined;
  }
  const page = Option.getOrUndefined(suggestions(body));
  return page?.state === 'suggestions' ? page.groups.find((entry) => entry.group === 'PRODUCTS')?.items[0] : undefined;
};

export const matchesExactCode = (
  route: StorefrontRoute,
  answer: Exchange,
  product: { readonly productId: string; readonly variantId: string },
  kind: 'SKU' | 'GTIN',
): boolean => {
  const first = answer.status === 200 ? firstProduct(route, answer.body) : undefined;
  return (
    first?.productId === product.productId &&
    first.exactTarget?.kind === 'variant' &&
    first.exactTarget.variantId === product.variantId &&
    first.matches.some((match) => match.kind === 'code' && match.code === kind && !match.historical)
  );
};
