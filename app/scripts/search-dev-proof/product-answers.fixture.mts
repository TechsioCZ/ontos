import { Effect, Schema } from 'effect';

import {
  StorefrontProductSearchResultsSchema,
  StorefrontSearchResultsSchema,
  StorefrontSearchSuggestionsSchema,
} from '../../packages/commerce-storefront-api-contracts/src/search.ts';
import type { Exchange, JsonValue } from './http.mts';
import type { GuestRoute } from './outcomes.mts';

/*
 * Guest answers for the unit tests of the text, order and Lexicon checks: one Product hit with the reasons Search
 * disclosed for it, and the strict results or suggestions answer of a route that holds exactly the given hits.
 */

const unavailableLink = { reason: 'TEMPORARILY_UNAVAILABLE', state: 'unavailable' } as const;

/** One Product hit; each text mechanism is a match of the Product title. */
export const productHit = (
  productId: string,
  name: string,
  mechanisms: readonly string[],
  codes: readonly JsonValue[] = [],
): JsonValue => ({
  link: unavailableLink,
  matches: [...mechanisms.map((mechanism) => ({ field: 'PRODUCT_TITLE', kind: 'text', mechanism })), ...codes],
  name,
  productId,
});

/** A current SKU match. */
export const currentSku: JsonValue = { code: 'SKU', historical: false, kind: 'code' };

const encodeListing = Schema.encodeUnknownEffect(Schema.fromJsonString(StorefrontProductSearchResultsSchema));
const encodeFull = Schema.encodeUnknownEffect(Schema.fromJsonString(StorefrontSearchResultsSchema));
const encodeSuggestions = Schema.encodeUnknownEffect(Schema.fromJsonString(StorefrontSearchSuggestionsSchema));

/** The body of a route's answer that holds exactly these Products, complete, in this order, as the contract encodes it. */
const bodyOf = (route: GuestRoute, items: readonly JsonValue[]) => {
  if (route === 'listing') {
    return encodeListing({ items, sort: 'RELEVANCE', state: 'results', total: items.length });
  }
  if (route === 'full') {
    const ready = { items: [], state: 'ready' };
    return encodeFull({
      categories: ready,
      content: ready,
      groupOrder: ['PRODUCTS', 'CATEGORIES', 'CONTENT'],
      products: { items, total: items.length },
      state: 'results',
    });
  }
  return encodeSuggestions({ groups: [{ group: 'PRODUCTS', items }], state: 'suggestions' });
};

/** The HTTP 200 answer of a route that holds exactly these Products; a fixture the contract refuses is a defect. */
export const answerOf = (route: GuestRoute, items: readonly JsonValue[]): Effect.Effect<Exchange> =>
  bodyOf(route, items).pipe(
    Effect.orDie,
    Effect.map((body) => ({ body, elapsedMs: 1, status: 200 })),
  );
