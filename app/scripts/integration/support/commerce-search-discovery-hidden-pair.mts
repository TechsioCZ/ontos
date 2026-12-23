import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { Effect, Option, Redacted, Schema } from 'effect';
import { HttpBody, HttpClient } from 'effect/http';
import { storefrontProblemCatalogue } from '../../../packages/commerce-storefront-api-contracts/src/error-catalogue.ts';
import {
  StorefrontProductSearchResultsSchema,
  StorefrontSearchResultsSchema,
  StorefrontSearchSuggestionsSchema,
} from '../../../packages/commerce-storefront-api-contracts/src/search.ts';
import { allAxisGroups, matchesAxisListing, validAxisIds } from './commerce-search-discovery-axis.mts';
import {
  discoveryDefaultGroupOrder,
  discoveryExpectedFacts,
  discoveryLimitCorpus,
  discoveryOfferedSorts,
  discoveryUnavailableLink,
} from './commerce-search-discovery-expected.mts';
import type { DiscoveryAxis } from './commerce-search-discovery-expected.mts';
import type { runDiscoveryGroups } from './commerce-search-discovery-groups.mts';

type Input = Parameters<typeof runDiscoveryGroups>[0] & {
  readonly axis: DiscoveryAxis;
  readonly mutateHidden: Effect.Effect<{ productId: string; title: string; variantId: string }, Error>;
};
const failure = () => new Error('D24 hidden pair: invalid exchange');
const { 1: facts } = discoveryExpectedFacts['guest-czech-mug'];
const locale = facts.intent.languageTag;
const strict = { onExcessProperty: 'error' } as const;
const decode = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.JsonObject));
const listing = Schema.decodeUnknownOption(StorefrontProductSearchResultsSchema, strict);
const full = Schema.decodeUnknownOption(StorefrontSearchResultsSchema, strict);
const suggest = Schema.decodeUnknownOption(StorefrontSearchSuggestionsSchema, strict);
const validId = Schema.is(Schema.String.check(Schema.isUUID(4)));
const matches = [{ field: 'PRODUCT_TITLE', kind: 'text', mechanism: 'DIRECT' }];
const ordered = {
  facets: true,
  limit: 2,
  locale,
  query: discoveryLimitCorpus.query,
  sort: 'TITLE_ASC',
};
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
const opaque = /^v1\.[a-z0-9-]{1,64}\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]+$/u;

const observe = Effect.fnUntraced(function* observe(input: Input) {
  const { axis, catalog, content, limitProductIds } = input;
  if (
    !validAxisIds(axis, limitProductIds) ||
    catalog.hidden === catalog.permitted ||
    content.article.contentId === content.page.contentId ||
    input.hiddenCategory === input.permittedCategory
  ) {
    yield* Effect.fail(failure());
  }
  const correlations = new Set<string>();
  const responseHeaders = new Map<string, readonly (string | undefined)[]>();
  const pageFacets = new Map<number, unknown>();
  const forbidden = new Set([
    Redacted.value(input.bearer),
    catalog.hidden,
    catalog.hiddenVariant,
    input.hiddenCategory,
    content.hidden.contentId,
    content.draftRevisionId,
    input.projectionRevision,
    facts.intent.hiddenTitle,
  ]);
  const ask = Effect.fnUntraced(function* ask(
    route: string,
    request: Schema.JsonObject & { readonly query: string },
    refusal: boolean,
  ) {
    const correlation = randomUUID();
    correlations.add(correlation);
    forbidden.add(correlation);
    const body = yield* HttpBody.json(request);
    const response = yield* HttpClient.post(`${input.d24BaseUrl}/storefront/v1/${route}`, {
      body,
      headers: {
        authorization: `Bearer ${Redacted.value(input.bearer)}`,
        'ontos-channel': 'B2C',
        'x-correlation-id': correlation,
      },
    });
    const raw = yield* response.text;
    const answer = Option.getOrUndefined(decode(raw));
    const { headers, status } = response;
    const received = headers['x-correlation-id'];
    if (
      answer === undefined ||
      status !== (refusal ? 409 : 200) ||
      headers['content-type']?.split(';')[0] !== (refusal ? 'application/problem+json' : 'application/json') ||
      headers['cache-control'] !== 'no-store' ||
      Object.keys(headers).some((key) => !allowed.has(key)) ||
      !validId(received) ||
      correlations.has(received)
    ) {
      return yield* Effect.fail(failure());
    }
    correlations.add(received);
    // Transport timing, compression size and correlation are per-response, not business output.
    const kind = `${route}:${status}:${request.query}`;
    const stable = [headers['cache-control'], headers['content-type'], headers['vary']];
    if (responseHeaders.has(kind) && !isDeepStrictEqual(stable, responseHeaders.get(kind))) {
      return yield* Effect.fail(failure());
    }
    responseHeaders.set(kind, stable);
    const normalized = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.JsonObject))(answer);
    const fields = [raw, normalized, ...Object.keys(headers), ...Object.values(headers)];
    const { cursor } = request;
    if (Schema.is(Schema.String)(cursor) && fields.some((field) => field.includes(cursor))) {
      return yield* Effect.fail(failure());
    }
    const folded = fields.map((field) => field.toLowerCase());
    if ([...forbidden].some((value) => folded.some((field) => field.includes(value.toLowerCase())))) {
      return yield* Effect.fail(failure());
    }
    const next = answer['nextCursor'];
    if (Schema.is(Schema.String)(next) && Object.values(headers).some((value) => value.includes(next))) {
      return yield* Effect.fail(failure());
    }
    if (refusal) {
      const entry = storefrontProblemCatalogue.SEARCH_RESTART_REQUIRED;
      if (
        !isDeepStrictEqual(answer, {
          _tag: 'StorefrontConflictProblem',
          code: 'SEARCH_RESTART_REQUIRED',
          correlationId: received,
          detail: entry.csCZ,
          messageKey: entry.messageKey,
          severity: 'error',
          status,
          title: 'search restart required',
          type: 'https://ontos.dev/problems/commerce-storefront/search-restart-required',
        })
      ) {
        return yield* Effect.fail(failure());
      }
    }
    return answer;
  });
  const product = (index: number) => ({
    link: discoveryUnavailableLink,
    matches,
    name: discoveryLimitCorpus.products[index],
    productId: limitProductIds[index],
  });
  const hits = [0, 2, 5, 1, 3, 4].map(product);
  const ranked = [0, 1, 3, 2, 5, 4].map(product);
  const categoryHits = discoveryLimitCorpus.categories.map((name, index) => ({
    categoryId: input.limitCategoryIds[index],
    link: discoveryUnavailableLink,
    name,
  }));
  const contentHits = discoveryLimitCorpus.content.map(({ title: name, useKey }, index) => ({
    contentId: content.limits[index]?.contentId,
    language: locale,
    link: discoveryUnavailableLink,
    name,
    useKey,
  }));
  const page = Effect.fnUntraced(function* page(offset: number, cursor?: string) {
    const answer = yield* ask('product-searches', cursor === undefined ? ordered : { ...ordered, cursor }, false);
    const result = Option.getOrUndefined(listing(answer));
    const next = result?.nextCursor;
    const expected = {
      facets: { items: allAxisGroups(axis), state: 'ready' },
      items: hits.slice(offset, offset + 2),
      sort: ordered.sort,
      sorts: discoveryOfferedSorts,
      state: 'results',
      total: hits.length,
    };
    if (
      result === undefined ||
      !matchesAxisListing(answer, offset === 4 ? expected : { ...expected, nextCursor: next }) ||
      (offset !== 4 && (next === undefined || !opaque.test(next)))
    ) {
      return yield* Effect.fail(failure());
    }
    if (pageFacets.has(offset) && !isDeepStrictEqual(result.facets, pageFacets.get(offset))) {
      return yield* Effect.fail(failure());
    }
    pageFacets.set(offset, result.facets);
    return next;
  });
  const publications = [
    {
      contentId: content.article.contentId,
      language: locale,
      link: discoveryUnavailableLink,
      name: 'Horní hrnek novinky',
      useKey: content.article.useKey,
    },
    {
      contentId: content.page.contentId,
      language: locale,
      link: discoveryUnavailableLink,
      name: 'Horní hrnek průvodce',
      useKey: content.page.useKey,
    },
  ];
  const sample = Effect.fnUntraced(function* sample(previous?: { readonly first: string; readonly second: string }) {
    const first = yield* page(0);
    if (first === undefined || previous?.first === first) {
      return yield* Effect.fail(failure());
    }
    const answers = [];
    for (const { categories, products, query, valid } of [
      {
        categories: [],
        products: [
          { link: discoveryUnavailableLink, matches, name: facts.intent.permittedTitle, productId: catalog.permitted },
        ],
        query: facts.title.query,
        valid: [publications],
      },
      {
        categories: [
          { categoryId: input.permittedCategory, link: discoveryUnavailableLink, name: 'Porcelánové hrnky' },
        ],
        products: [],
        query: 'Porcelánové',
        valid: [[]],
      },
      {
        categories: categoryHits,
        products: ranked,
        query: discoveryLimitCorpus.query,
        valid: [contentHits],
      },
    ]) {
      const search = Option.getOrUndefined(full(yield* ask('searches', { locale, query }, false)));
      const suggestions = Option.getOrUndefined(suggest(yield* ask('search-suggestions', { locale, query }, false)));
      if (search === undefined || suggestions === undefined) {
        return yield* Effect.fail(failure());
      }

      if (
        !valid.some((items: readonly unknown[]) =>
          isDeepStrictEqual(search, {
            categories: { items: categories, state: 'ready' },
            content: { items, state: 'ready' },
            groupOrder: discoveryDefaultGroupOrder,
            products: { items: products, total: products.length },
            state: 'results',
          }),
        ) ||
        !valid.some((items: readonly unknown[]) =>
          isDeepStrictEqual(suggestions, {
            groups: [
              { group: 'PRODUCTS', items: products.slice(0, 5) },
              { group: 'CATEGORIES', items: categories.slice(0, 2) },
              { group: 'CONTENT', items: items.slice(0, 2) },
            ],
            state: 'suggestions',
          }),
        )
      ) {
        return yield* Effect.fail(failure());
      }
      answers.push(search, suggestions);
    }

    yield* ask('product-searches', { ...ordered, cursor: first, query: facts.title.query }, true);
    if (previous !== undefined) {
      const resumed = yield* page(2, previous.first);
      if (resumed === undefined) {
        return yield* Effect.fail(failure());
      }
      yield* page(4, resumed);
    }
    const second = yield* page(2, first);
    if (second === undefined || second === previous?.second) {
      return yield* Effect.fail(failure());
    }
    yield* page(4, second);
    if (previous !== undefined) {
      yield* page(4, previous.second);
    }
    return { answers, first, second };
  });
  const before = yield* sample();
  const hidden = yield* input.mutateHidden;
  forbidden.add(hidden.productId);
  forbidden.add(hidden.variantId);
  forbidden.add(hidden.title);
  const after = yield* sample(before);
  if (!isDeepStrictEqual(before.answers, after.answers)) {
    yield* Effect.fail(failure());
  }
});

// Only the wire observations are established here; owner and lag evidence are independent.
export const verifyDiscoveryHiddenPair = (input: Input) =>
  observe(input).pipe(
    Effect.withTracerEnabled(false),
    Effect.catchCause(() => Effect.fail(failure())),
  );
