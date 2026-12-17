import type { StorefrontPageResponse } from '@app/commerce-storefront-api-contracts/host-bindings';
import {
  LocalizedProductResponseSchema,
  LocalizedArticleResponseSchema,
  HomepageResponseSchema,
} from '@app/commerce-storefront-api-contracts/host-bindings';
import { Match, Option, Predicate, Schema } from 'effect';
import type { RelayedCall } from '../owner-relay.ts';

const product = Schema.decodeUnknownOption(Schema.fromJsonString(LocalizedProductResponseSchema));
const article = Schema.decodeUnknownOption(Schema.fromJsonString(LocalizedArticleResponseSchema));
const homepage = Schema.decodeUnknownOption(Schema.fromJsonString(HomepageResponseSchema));

/** Validate against the requested resource contract, including absence of unrelated fields. */
export const resourceAnswer = (endpoint: string, body: string): StorefrontPageResponse | null => {
  const strict = { onExcessProperty: 'error' } as const;
  return Match.value(endpoint).pipe(
    Match.when('product-details', () => Option.getOrNull(product(body, strict))),
    Match.when('articles', () => Option.getOrNull(article(body, strict))),
    Match.when('homepage', () => Option.getOrNull(homepage(body, strict))),
    Match.orElse(() => null),
  );
};

export const pageAnswer = (call: RelayedCall | undefined) => {
  if (call?.request.method !== 'GET' || call.response.status !== 200) {
    return null;
  }
  const url = new URL(call.request.path, 'https://edge.invalid');
  const [, endpoint = ''] = url.pathname.split('/storefront/v1/');
  const page = resourceAnswer(endpoint, call.response.body)?.page;
  return Predicate.isTagged(page, 'FOUND') ? { page, query: url.searchParams } : null;
};

/** One authenticated detail request must supply both facts for the same selected unit. */
export const selectedPurchase = (calls: readonly RelayedCall[], productId: string, variantId: string) => {
  const answer = pageAnswer(calls[0]);
  if (
    calls.length !== 1 ||
    answer?.query.get('variantId') !== variantId ||
    answer.query.get('quantity') !== '1' ||
    answer.page.variantId !== variantId ||
    answer.page.product?.productId !== productId
  ) {
    return null;
  }
  const unitId = answer.page.product.variants.find((variant) => variant.variantId === variantId)?.unitId;
  const { purchase } = answer.page;
  if (purchase?.price.productId !== productId || purchase.availability.productId !== productId) {
    return null;
  }
  const facts = [purchase.price.price, purchase.availability.availability];
  return facts.every((fact) => fact.variantId === variantId && fact.quantity === '1' && fact.unitId === unitId)
    ? purchase
    : null;
};
