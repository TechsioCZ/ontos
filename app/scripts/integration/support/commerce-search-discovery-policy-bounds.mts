import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import { Effect, Option, Redacted, Schema } from 'effect';
import { HttpBody, HttpClient } from 'effect/http';

import {
  discoveryEnglish,
  discoveryExpectedFacts,
  discoveryLimitCorpus,
  discoveryPrivateFacts,
} from './commerce-search-discovery-expected.mts';
import type { runDiscoveryGroups } from './commerce-search-discovery-groups.mts';
import { servingRevision } from './commerce-search-discovery-host-assertions.mts';

type Input = Pick<
  Parameters<typeof runDiscoveryGroups>[0],
  'bearer' | 'catalog' | 'content' | 'd24BaseUrl' | 'limitCategoryIds' | 'limitProductIds' | 'projectionRevision'
>;
const ModeSchema = Schema.Literals(['default', 'maximum']);
type Mode = typeof ModeSchema.Type;
const distinct = (ids: readonly string[], size: number) =>
  ids.length === size && new Set(ids).size === size && ids.every((id) => id.length > 0);
const {
  1: { intent },
} = discoveryExpectedFacts['guest-czech-mug'];
const { categories, content, products, query } = discoveryLimitCorpus;
const locale = intent.languageTag;
const questions = (input: Input, mode: Mode) => {
  const product = (index: 0 | 1 | 2 | 3 | 4 | 5) => ({
    matches: [{ field: 'PRODUCT_TITLE', kind: 'text', mechanism: 'DIRECT' }],
    name: products[index],
    productId: input.limitProductIds[index],
  });
  // Explicit name order folds accents; tied direct relevance scores use the original title in C order.
  const ascending = [product(0), product(2), product(5), product(1), product(3), product(4)];
  const items = [product(0), product(1), product(3), product(2), product(5), product(4)];
  const categoryHits = categories.map((name, index) => ({ categoryId: input.limitCategoryIds[index], name }));
  const contentHits = content.map(({ title: name, useKey }, index) => ({
    contentId: input.content.limits[index]?.contentId,
    language: locale,
    name,
    useKey,
  }));
  const body = { locale, query };
  const total = products.length;
  const listing = (sort: 'TITLE_ASC' | 'TITLE_DESC') => ({
    answer: { items: sort === 'TITLE_ASC' ? ascending : ascending.toReversed(), sort, state: 'results', total },
    body: { ...body, sort },
    route: 'product-searches',
  });
  return [
    listing('TITLE_ASC'),
    listing('TITLE_DESC'),
    {
      answer: {
        categories: { items: categoryHits, state: 'ready' },
        content: { items: contentHits, state: 'ready' },
        products: { items, total },
        state: 'results',
      },
      body,
      route: 'searches',
    },
    {
      answer: {
        groups: [
          { group: 'PRODUCTS', items: items.slice(0, mode === 'default' ? 5 : 24) },
          { group: 'CATEGORIES', items: categoryHits.slice(0, 2) },
          { group: 'CONTENT', items: contentHits.slice(0, 2) },
        ],
        state: 'suggestions',
      },
      body,
      route: 'search-suggestions',
    },
  ];
};
const decode = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.JsonObject));
const isCorrelation = Schema.is(Schema.String.check(Schema.isUUID(4)));
const normalize = (value: string) => value.normalize('NFC').toLowerCase();
const allowed = new Set([
  'cache-control',
  'content-type',
  'content-length',
  'content-encoding',
  'connection',
  'date',
  'keep-alive',
  'transfer-encoding',
  'vary',
  'x-correlation-id',
]);
export const observeDiscoveryPolicyBounds = Effect.fn('Discovery.observePolicyBounds')(function* observePolicyBounds(
  input: Input,
  mode: Mode,
) {
  const { catalog, d24BaseUrl, limitCategoryIds, limitProductIds, projectionRevision } = input;
  const lane = projectionRevision.split(':')[0] ?? projectionRevision;
  const publications = input.content.limits;
  if (
    !Schema.is(ModeSchema)(mode) ||
    !servingRevision(projectionRevision) ||
    !distinct(limitProductIds, products.length) ||
    !distinct(limitCategoryIds, categories.length) ||
    !distinct(
      publications.map(({ contentId }) => contentId),
      content.length,
    ) ||
    publications.some(({ useKey }, index) => useKey !== content[index]?.useKey)
  ) {
    return yield* Effect.fail(new Error('D24 policy bounds: invalid publication or corpus'));
  }
  const bearer = Redacted.value(input.bearer);
  const secrets = [
    bearer,
    catalog.hidden,
    catalog.hiddenVariant,
    catalog.permitted,
    catalog.permittedVariant,
    lane,
    intent.hiddenTitle,
    discoveryEnglish.hiddenTitle,
    ...Object.values(discoveryPrivateFacts),
    input.content.draftRevisionId,
    input.content.hidden.contentId,
    'Horní hrnek tajný',
    'Porcelánové šálky',
  ].map(normalize);
  const headerSecrets = [
    ...secrets,
    ...limitProductIds,
    ...limitCategoryIds,
    ...products,
    ...categories,
    ...content.flatMap(({ title, useKey }) => [title, useKey]),
    ...publications.map(({ contentId }) => contentId),
  ].map(normalize);
  const correlations = new Set<string>();
  for (const [index, { answer, body: request, route }] of questions(input, mode).entries()) {
    const sent = randomUUID();
    correlations.add(sent);
    const failure = (reason: string) => new Error(`D24 policy bounds ${mode} ${index} ${route}: ${reason}`);
    const response = yield* HttpBody.json(request).pipe(
      Effect.flatMap((body) =>
        HttpClient.post(`${d24BaseUrl}/storefront/v1/${route}`, {
          body,
          headers: { authorization: `Bearer ${bearer}`, 'ontos-channel': 'B2C', 'x-correlation-id': sent },
        }),
      ),
      Effect.withTracerEnabled(false),
      Effect.mapError(() => failure('transport failure')),
    );
    const { headers, status } = response;
    const received = headers['x-correlation-id'];
    const fields = Object.values(headers).map(normalize);
    if (
      status !== 200 ||
      headers['cache-control'] !== 'no-store' ||
      headers['content-type']?.split(';')[0] !== 'application/json' ||
      Object.keys(headers).some((key) => !allowed.has(key)) ||
      !isCorrelation(received) ||
      correlations.has(received.toLowerCase()) ||
      headerSecrets.some((secret) => fields.some((field) => field.includes(secret)))
    ) {
      return yield* Effect.fail(failure('invalid headers or status'));
    }
    correlations.add(received.toLowerCase());
    const text = yield* response.text.pipe(
      Effect.withTracerEnabled(false),
      Effect.mapError(() => failure('unreadable answer')),
    );
    const normalized = normalize(text);
    if (
      secrets.some((secret) => normalized.includes(secret)) ||
      !isDeepStrictEqual(Option.getOrUndefined(decode(text)), answer)
    ) {
      return yield* Effect.fail(failure('unexpected public answer'));
    }
  }
  return yield* Effect.void;
});
