import { Array as Arr, Equivalence, Option, Schema } from 'effect';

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

const products = (route: StorefrontRoute, body: string): readonly StorefrontSearchProduct[] | undefined => {
  if (route === 'listing') {
    const page = Option.getOrUndefined(listing(body));
    return page?.state === 'results' ? page.items : undefined;
  }
  if (route === 'full') {
    const page = Option.getOrUndefined(full(body));
    return page?.state === 'results' ? page.products.items : undefined;
  }
  const page = Option.getOrUndefined(suggestions(body));
  return page?.state === 'suggestions' ? page.groups.find((entry) => entry.group === 'PRODUCTS')?.items : undefined;
};

const byProduct = Equivalence.mapInput(Equivalence.String, (item: StorefrontSearchProduct) => item.productId);

export const matchesExactCode = (
  route: StorefrontRoute,
  answer: Exchange,
  product: { readonly productId: string; readonly variantId: string },
  kind: 'SKU' | 'GTIN',
): boolean => {
  const items = answer.status === 200 ? products(route, answer.body) : undefined;
  if (items === undefined || Arr.dedupeWith(items, byProduct).length !== items.length) {
    return false;
  }
  const [first] = items;
  const current = first?.matches.filter((match) => match.kind === 'code' && !match.historical);
  return (
    first?.productId === product.productId &&
    first.exactTarget?.kind === 'variant' &&
    first.exactTarget.variantId === product.variantId &&
    current?.length === 1 &&
    current[0]?.kind === 'code' &&
    current[0].code === kind
  );
};
