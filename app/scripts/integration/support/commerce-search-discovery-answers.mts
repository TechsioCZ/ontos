import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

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
const decodeSuggestions = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      groups: Schema.Array(Schema.Struct({ group: Schema.String, items: Schema.Array(Schema.Unknown) })),
      state: Schema.Literal('suggestions'),
    }),
  ),
);
const decodeItems = Schema.decodeUnknownOption(Schema.Array(Item));
const isJsonObject = Schema.is(Schema.JsonObject);
// A continuation token is opaque and may differ between equal answers. Only its presence must not.
const opaqueCursors = (text: string) => text.replaceAll(/"nextCursor":"[^"]*"/gu, '"nextCursor":"continues"');

/** The answer text with opaque cursors, after checking it is a private, uncached JSON success. */
export const rawDiscovery = Effect.fnUntraced(function* rawDiscovery(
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
  return text;
});
export const askDiscovery = (guest: DiscoveryGuest, route: DiscoveryRoute, question: DiscoveryQuestion) =>
  rawDiscovery(guest, route, question).pipe(Effect.map(opaqueCursors));

/** A failed whole-answer comparison names at most this many differences, each scalar cut to this length. */
const namedDifferences = 8;
const shownLength = 60;
/** A continuation or credential is opaque: only that it differs is named, never its value. */
const withheldKey = /cursor|token|authorization|cookie|session|bearer/iu;
/** Any decoded or expected answer, compared as JSON. */
type AnswerValue = typeof Schema.Unknown.Type;
type AnswerContainer = Readonly<Record<string, AnswerValue>>;
const isList = Schema.is(Schema.Array(Schema.Unknown));
const isRecord = Schema.is(Schema.Record(Schema.String, Schema.Unknown));
const isText = Schema.is(Schema.String);
const isScalar = Schema.is(Schema.Union([Schema.Number, Schema.Boolean, Schema.Null]));
const normalize = (text: string) => text.normalize('NFC').toLowerCase();
const containerOf = (value: AnswerValue): AnswerContainer | undefined => {
  if (isList(value)) {
    return Object.fromEntries(value.entries());
  }
  return isRecord(value) ? value : undefined;
};
const scalarText = (value: AnswerValue) => {
  if (isText(value)) {
    return `"${value}"`;
  }
  return isScalar(value) ? String(value) : 'a non-JSON value';
};
const shown = (value: AnswerValue, undisclosed: readonly string[]) => {
  if (value === undefined) {
    return 'missing';
  }
  if (isList(value)) {
    return `a list of ${value.length}`;
  }
  if (isRecord(value)) {
    return 'an object';
  }
  const text = scalarText(value);
  if (undisclosed.some((entry) => entry !== '' && normalize(text).includes(normalize(entry)))) {
    return 'a withheld value';
  }
  return text.length > shownLength ? `${text.slice(0, shownLength)}…` : text;
};

/**
 * The paths where a received answer differs from the expected one, for a failure message: scalars by value, lists by
 * length, objects by kind. Bounded, and free of private data: a value containing one of `undisclosed` and every cursor
 * or credential field is named without its value. Headers never pass through here.
 */
export const discoveryAnswerDifference = (
  expected: AnswerValue,
  received: AnswerValue,
  undisclosed: readonly string[],
) => {
  const differences: string[] = [];
  const visit = (path: string, left: AnswerValue, right: AnswerValue): void => {
    if (differences.length > namedDifferences || isDeepStrictEqual(left, right)) {
      return;
    }
    const [leftFields, rightFields] = [containerOf(left), containerOf(right)];
    if (leftFields !== undefined && rightFields !== undefined && isList(left) === isList(right)) {
      for (const key of new Set([...Object.keys(leftFields), ...Object.keys(rightFields)])) {
        visit(`${path}.${key}`, leftFields[key], rightFields[key]);
      }
      return;
    }
    differences.push(
      withheldKey.test(path.slice(path.lastIndexOf('.') + 1))
        ? `${path} differs (withheld)`
        : `${path}: expected ${shown(left, undisclosed)}, received ${shown(right, undisclosed)}`,
    );
  };
  visit('answer', expected, received);
  const named = differences.slice(0, namedDifferences);
  return differences.length > namedDifferences ? [...named, 'more differences'].join('; ') : named.join('; ');
};

export const discoveryListing = (text: string) => Option.getOrNull(decodeListing(text));
export const discoveryFullSearch = (text: string) => Option.getOrNull(decodeFull(text));
/** The Products a suggestions answer names, none when it has no Products group; null for any other answer. */
export const discoverySuggestedProducts = (text: string): readonly DiscoveryItem[] | null => {
  const answer = Option.getOrNull(decodeSuggestions(text));
  if (answer === null) {
    return null;
  }
  const products = answer.groups.find(({ group }) => group === 'PRODUCTS');
  return products === undefined ? [] : Option.getOrNull(decodeItems(products.items));
};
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
