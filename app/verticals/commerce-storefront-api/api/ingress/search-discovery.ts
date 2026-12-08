/**
 * The three Guest discovery reads of Commerce Search behind the edge (`search.list`, `search.full`,
 * `search.suggestions`). The boundary has already checked the body size, verified the storefront token and asked
 * Storefront Registry for the Current application before the body was decoded; each read is then one call of Commerce
 * Search through its published client, under a fresh single-use credential of the storefront workload. The question
 * travels only as the JSON body of that call: never in a URL, a header, the correlation id, a span or a log.
 */
import type {
  StorefrontFullSearchRequest,
  StorefrontListingRequest,
  StorefrontSuggestionsRequest,
} from '@app/commerce-search-contracts/domain/storefront-search';
import { executeStorefrontProductSearchWithAuthorization } from '@app/commerce-search-contracts/storefront-product-search/client';
import { executeStorefrontSearchSuggestionsWithAuthorization } from '@app/commerce-search-contracts/storefront-search-suggestions/client';
import { executeStorefrontSearchWithAuthorization } from '@app/commerce-search-contracts/storefront-search/client';
import type { StorefrontChannelRequestContext } from '@app/commerce-storefront-api-contracts/channel-request';
import { Effect } from 'effect';

import { callStorefrontOwner } from './channel-gateway.ts';
import { mapSearchReadFailure } from './owner-outcome-mapping.ts';
import { ownerCall } from './visible-product.ts';

/** Commerce Search decides for the storefront and selling company of the token. */
const searchCredential = (channel: StorefrontChannelRequestContext) => channel.delegate('commerce-search');

/** The Product listing: a query, a browse of filters, or both, with sort, facets and a page. */
export const answerSearchList = Effect.fn('StorefrontSearch.list')(function* answerSearchList(
  { payload }: { readonly payload: StorefrontListingRequest },
  channel: StorefrontChannelRequestContext,
) {
  const [credential, options] = ownerCall(yield* searchCredential(channel));
  return yield* callStorefrontOwner(
    channel,
    executeStorefrontProductSearchWithAuthorization(payload, credential, channel.correlationId, options),
    mapSearchReadFailure,
  );
});

/** Full Search: Products, Categories and Content for one query. */
export const answerSearchFull = Effect.fn('StorefrontSearch.full')(function* answerSearchFull(
  { payload }: { readonly payload: StorefrontFullSearchRequest },
  channel: StorefrontChannelRequestContext,
) {
  const [credential, options] = ownerCall(yield* searchCredential(channel));
  return yield* callStorefrontOwner(
    channel,
    executeStorefrontSearchWithAuthorization(payload, credential, channel.correlationId, options),
    mapSearchReadFailure,
  );
});

/** Suggestions for the text typed so far. */
export const answerSearchSuggestions = Effect.fn('StorefrontSearch.suggestions')(function* answerSearchSuggestions(
  { payload }: { readonly payload: StorefrontSuggestionsRequest },
  channel: StorefrontChannelRequestContext,
) {
  const [credential, options] = ownerCall(yield* searchCredential(channel));
  return yield* callStorefrontOwner(
    channel,
    executeStorefrontSearchSuggestionsWithAuthorization(payload, credential, channel.correlationId, options),
    mapSearchReadFailure,
  );
});
