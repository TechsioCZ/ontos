import { randomUUID } from 'node:crypto';

import { CatalogSearchProductIdSchema } from '@app/catalog-selection-contracts/catalog-search-basis';
import { Effect, Option, Redacted, Schema } from 'effect';
import { HttpBody, HttpClient } from 'effect/http';

/** One Guest of one storefront, asking D24 directly. */
export interface DiscoveryGuest {
  readonly bearer: Redacted.Redacted;
  readonly d24BaseUrl: string;
}
export const DiscoveryRouteSchema = Schema.Literals(['product-searches', 'searches', 'search-suggestions']);
export type DiscoveryRoute = typeof DiscoveryRouteSchema.Type;
export interface DiscoveryQuestion {
  readonly limit?: number;
  readonly locale: string;
  readonly query: string;
  readonly sort?: string;
}

const Match = Schema.Struct({ mechanism: Schema.optionalKey(Schema.String) });
const Item = Schema.Struct({
  exactTarget: Schema.optionalKey(Schema.Unknown),
  matches: Schema.Array(Match),
  name: Schema.String,
  productId: CatalogSearchProductIdSchema,
});
export type DiscoveryItem = typeof Item.Type;
const decodeListing = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      items: Schema.Array(Item),
      sort: Schema.optionalKey(Schema.String),
      total: Schema.optionalKey(Schema.Number),
    }),
  ),
);
const decodeFull = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      categories: Schema.Struct({ state: Schema.String }),
      content: Schema.Struct({ state: Schema.String }),
      products: Schema.Struct({ items: Schema.Array(Item) }),
    }),
  ),
);
const isJsonObject = Schema.is(Schema.JsonObject);
// A continuation token is opaque and may differ between equal answers. Only its presence must not.
const opaqueCursors = (text: string) => text.replaceAll(/"nextCursor":"[^"]*"/gu, '"nextCursor":"continues"');

/** The answer text with opaque cursors, after checking it is a private, uncached JSON success. */
export const askDiscovery = Effect.fnUntraced(function* askDiscovery(
  guest: DiscoveryGuest,
  route: DiscoveryRoute,
  question: DiscoveryQuestion,
) {
  const failure = (reason: string) => new Error(`D24 ${route} "${question.query}": ${reason}`);
  const response = yield* HttpBody.json(question).pipe(
    Effect.flatMap((body) =>
      HttpClient.post(`${guest.d24BaseUrl}/storefront/v1/${route}`, {
        body,
        headers: {
          authorization: `Bearer ${Redacted.value(guest.bearer)}`,
          'ontos-channel': 'B2C',
          'x-correlation-id': randomUUID(),
        },
      }),
    ),
    Effect.withTracerEnabled(false),
    Effect.mapError(() => failure('transport failure')),
  );
  const text = yield* response.text.pipe(Effect.mapError(() => failure('unreadable')));
  const body = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Json))(text).pipe(
    Effect.mapError(() => failure('invalid body')),
  );
  if (
    response.status !== 200 ||
    response.headers['cache-control'] !== 'no-store' ||
    response.headers['content-type']?.split(';')[0] !== 'application/json' ||
    !isJsonObject(body)
  ) {
    return yield* Effect.fail(failure(`HTTP ${response.status}`));
  }
  return opaqueCursors(text);
});

export const discoveryListing = (text: string) => Option.getOrNull(decodeListing(text));
export const discoveryFullSearch = (text: string) => Option.getOrNull(decodeFull(text));
export const discoveryIds = (items: readonly DiscoveryItem[]) => items.map(({ productId }): string => productId);

/** Ask every question on every route, in a fixed order, and keep the exact answers. */
export const observeDiscovery = Effect.fnUntraced(function* observeDiscovery(
  guest: DiscoveryGuest,
  questions: readonly (readonly [DiscoveryRoute, DiscoveryQuestion])[],
) {
  const answers: string[] = [];
  for (const [route, question] of questions) {
    answers.push(yield* askDiscovery(guest, route, question));
  }
  return answers;
});
