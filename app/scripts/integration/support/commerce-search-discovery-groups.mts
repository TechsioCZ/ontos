import { randomUUID } from 'node:crypto';

import { Effect, Option, Redacted, Schema } from 'effect';
import { HttpBody, HttpClient } from 'effect/http';

import {
  StorefrontSearchResultsSchema,
  StorefrontSearchSuggestionsSchema,
} from '../../../packages/commerce-storefront-api-contracts/src/search.ts';

import type { seedDiscoveryContent } from './commerce-search-discovery-content.mts';
import { discoveryExpectedFacts } from './commerce-search-discovery-expected.mts';
import type { verifyDiscoveryListing } from './commerce-search-discovery-host-assertions.mts';

const { 1: facts } = discoveryExpectedFacts['guest-czech-mug'];
const categoryQuery = 'Porcelánové';
const locale = facts.intent.languageTag;
interface GroupsInput {
  readonly bearer: Redacted.Redacted;
  readonly catalog: Parameters<typeof verifyDiscoveryListing>[0];
  readonly content: Effect.Success<ReturnType<typeof seedDiscoveryContent>>;
  readonly d24BaseUrl: string;
  readonly hiddenCategory: string;
  readonly permittedCategory: string;
}

const strict = { onExcessProperty: 'error' } as const;
const full = Schema.decodeUnknownOption(Schema.fromJsonString(StorefrontSearchResultsSchema), strict);
const suggestions = Schema.decodeUnknownOption(Schema.fromJsonString(StorefrontSearchSuggestionsSchema), strict);
const isCorrelation = Schema.is(Schema.String.check(Schema.isUUID(4)));
const transportFailure = () => new Error('D24 groups: transport failure');

type GroupAnswer = typeof StorefrontSearchResultsSchema.Type | typeof StorefrontSearchSuggestionsSchema.Type;

const readyGroups = (answer: GroupAnswer) => {
  if (answer.state === 'results') {
    const { categories, content, products } = answer;
    if (
      categories.state !== 'ready' ||
      content.state !== 'ready' ||
      products.nextCursor !== undefined ||
      (products.total !== undefined && products.total !== products.items.length)
    ) {
      return null;
    }
    return { categories: categories.items, content: content.items, products: products.items };
  }
  const [products, categories, content, extra] = answer.groups;
  if (
    products?.group !== 'PRODUCTS' ||
    categories?.group !== 'CATEGORIES' ||
    content?.group !== 'CONTENT' ||
    extra !== undefined
  ) {
    return null;
  }
  return { categories: categories.items, content: content.items, products: products.items };
};

const expectedGroups = (input: GroupsInput, query: string, answer: GroupAnswer) => {
  const groups = readyGroups(answer);
  if (groups === null) {
    return false;
  }
  const { categories, content, products } = groups;
  if (query === categoryQuery) {
    const [category] = categories;
    return (
      products.length === 0 &&
      content.length === 0 &&
      categories.length === 1 &&
      category?.categoryId === input.permittedCategory &&
      category.name === 'Porcelánové hrnky'
    );
  }
  const [product] = products;
  const publications = [
    [input.content.page, 'Horní hrnek průvodce'],
    [input.content.article, 'Horní hrnek novinky'],
  ] as const;
  return (
    products.length === 1 &&
    product?.productId === input.catalog.permitted &&
    product.name === facts.intent.permittedTitle &&
    product.exactTarget === undefined &&
    product.matches.some((match) => match.kind === 'text' && match.field === 'PRODUCT_TITLE') &&
    categories.length === 0 &&
    content.length === publications.length &&
    publications.every(([unit, title]) =>
      content.some(
        (hit) =>
          hit.contentId === unit.contentId &&
          hit.useKey === unit.useKey &&
          hit.name === title &&
          hit.language === locale,
      ),
    )
  );
};

const ask = Effect.fnUntraced(function* ask(
  input: GroupsInput,
  query: string,
  route: 'searches' | 'search-suggestions',
) {
  const correlation = randomUUID();
  const bearer = Redacted.value(input.bearer);
  const response = yield* HttpBody.json({ locale, query }).pipe(
    Effect.flatMap((body) =>
      HttpClient.post(`${input.d24BaseUrl}/storefront/v1/${route}`, {
        body,
        headers: { authorization: `Bearer ${bearer}`, 'ontos-channel': 'B2C', 'x-correlation-id': correlation },
      }),
    ),
    Effect.withTracerEnabled(false),
    Effect.mapError(transportFailure),
  );
  const body = yield* response.text.pipe(Effect.mapError(transportFailure));
  const { headers, status } = response;
  const received = headers['x-correlation-id'];
  if (
    status !== 200 ||
    headers['content-type']?.split(';')[0] !== 'application/json' ||
    headers['cache-control'] !== 'no-store' ||
    headers['set-cookie'] !== undefined ||
    !isCorrelation(received) ||
    received === correlation
  ) {
    return yield* Effect.fail(new Error(`D24 ${route}: invalid group response`));
  }
  const answer = route === 'searches' ? Option.getOrUndefined(full(body)) : Option.getOrUndefined(suggestions(body));
  if (answer === undefined) {
    return yield* Effect.fail(new Error(`D24 ${route}: invalid group contract`));
  }
  const normalized = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.JsonObject))(answer).pipe(
    Effect.mapError(() => new Error('D24 groups: invalid answer')),
  );
  const fields = [body, normalized, ...Object.values(headers)];
  if (
    [
      bearer,
      input.hiddenCategory,
      'Porcelánové šálky',
      input.catalog.hidden,
      input.catalog.hiddenVariant,
      facts.intent.hiddenTitle,
      input.content.hidden.contentId,
      'Horní hrnek tajný',
    ].some((value) => fields.some((field) => field.includes(value)))
  ) {
    return yield* Effect.fail(new Error(`D24 ${route}: private data in public response`));
  }
  if (!expectedGroups(input, query, answer)) {
    return yield* Effect.fail(new Error(`D24 ${route}: unexpected discovery groups`));
  }
  return yield* Effect.void;
});

/** A published page without a Current selection and a labelled Category without display grants stay hidden. */
export const runDiscoveryGroups = Effect.fn('Discovery.runGroups')(function* runGroups(input: GroupsInput) {
  for (const query of [categoryQuery, facts.title.query]) {
    yield* ask(input, query, 'searches');
    yield* ask(input, query, 'search-suggestions');
  }
});
