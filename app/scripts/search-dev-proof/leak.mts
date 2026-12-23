import { isDeepStrictEqual } from 'node:util';
import { Effect, Option, Schema } from 'effect';
import type { Duration } from 'effect';

import {
  StorefrontProductSearchResultsSchema,
  StorefrontSearchResultsSchema,
  StorefrontSearchSuggestionsResponseSchema,
} from '../../packages/commerce-storefront-api-contracts/src/search.ts';
import type { StorefrontSearchFacets } from '../../packages/commerce-storefront-api-contracts/src/search.ts';
import { gtin13 } from '../search-local/seed-data.mts';
import { leakedIn } from './disclosure.mts';
import { httpStatusField } from './http.mts';
import type { Exchange, JsonBody } from './http.mts';
import type { ExactCodes } from './exact-codes.mts';
import { GUEST_ROUTES, Outcome, classifyAnswer, newTally, readAnswered, recordAvailability } from './outcomes.mts';
import type { GuestRead, GuestRoute } from './outcomes.mts';
import { check, record } from './report.mts';
import type { ProofFields, ProofVerdict } from './report.mts';
import { STOREFRONT_LOCALE } from './seed.mts';
import { typedPrefix } from './staff.mts';

/*
 * The leak suite (#1628, #1625): a Product the Guest may not see (Catalog made it ACTIVE, Assortment has not yet
 * published it) must leave no trace in any Guest answer: not as a hit, not in a total, not in a facet or filter
 * count, not as a suggestion, and its word must bring up no Category or Content. Every answer also passes the shared
 * leak check: no internal metadata, hidden Product ID or hidden word in its body, decoded body or headers. Absence
 * counts only from a complete, ready answer; a disabled group or unavailable facets prove nothing and are BLOCKED.
 * The same run then publishes the Product and the same questions must find it, so these checks are not satisfied by a
 * dead lane.
 */

const PHASE = 'storefront';

/** The hidden run Product: its ID, the word only it carries, and the run Category it alone is assigned to. */
export interface HiddenProduct {
  readonly categoryId?: string;
  readonly marker: string;
  readonly productId: string;
}

interface LeakJudgement {
  readonly fields: ProofFields;
  readonly verdict: ProofVerdict;
}

const judged = (verdict: ProofVerdict, fields: ProofFields): LeakJudgement => ({ fields, verdict });
const passOrFail = (passes: boolean, fields: ProofFields) => judged(passes ? 'PASS' : 'FAIL', fields);

const strict = { onExcessProperty: 'error' } as const;
const listingAnswer = Schema.decodeUnknownOption(Schema.fromJsonString(StorefrontProductSearchResultsSchema), strict);
const fullAnswer = Schema.decodeUnknownOption(Schema.fromJsonString(StorefrontSearchResultsSchema), strict);
const suggestionsAnswer = Schema.decodeUnknownOption(
  Schema.fromJsonString(StorefrontSearchSuggestionsResponseSchema),
  strict,
);

const answeredBody = (answer: Exchange) => (answer.status === 200 ? Option.some(answer.body) : Option.none());

type Listing = typeof StorefrontProductSearchResultsSchema.Type;

/** The values only the hidden Product carries: its identity and its word, never in any Guest answer. */
const hiddenValues = (hidden: HiddenProduct) => [hidden.productId, hidden.marker];

/** One leak check over every surface: the surface's own judgement, failed by internal metadata or a hidden value. */
const noLeak = (answer: Exchange, hidden: HiddenProduct, judgement: LeakJudgement): LeakJudgement => {
  const leaked = leakedIn(answer, hiddenValues(hidden));
  return {
    fields: { ...judgement.fields, leaked: leaked.join(',') || 'none' },
    verdict: leaked.length > 0 ? 'FAIL' : judgement.verdict,
  };
};

/** A complete page: no next cursor and a total of exactly its items, so nothing beyond them is counted. */
const isComplete = (page: Listing) => page.nextCursor === undefined && page.total === page.items.length;

/** A complete page that does not name the hidden Product. */
const listingHides = (page: Listing, productId: string) =>
  isComplete(page) && page.items.every((item) => item.productId !== productId);

const listingFields = (page: Listing): ProofFields => ({
  facets: page.facets?.state ?? 'none',
  items: page.items.length,
  total: page.total ?? null,
});

/**
 * No facet value may count more Products than the complete page holds, and the run Category (whose only Product is
 * the hidden one) must count no visible Product beyond the page. Unavailable facets prove nothing.
 */
const facetsHide = (facets: StorefrontSearchFacets | undefined, page: Listing, categoryId: string | undefined) => {
  if (facets?.state !== 'ready') {
    return judged('BLOCKED', { facets: facets?.state ?? 'none' });
  }
  const values = facets.items.flatMap((facet) => (facet.kind === 'values' ? facet.values : []));
  const visible = page.items.length;
  const overCounted = values.filter(({ count }) => count > visible).length;
  const runCategory = values
    .filter(({ value }) => value.kind === 'category' && value.categoryId === categoryId)
    .reduce((sum, { count }) => sum + count, 0);
  return passOrFail(overCounted === 0 && runCategory <= visible && isComplete(page), {
    facetValues: values.length,
    overCounted,
    runCategoryCount: runCategory,
    visible,
  });
};

/** The listing of the hidden Product's word: its hits and total, then its facet counts. */
export const judgeListingLeak = (answer: Exchange, hidden: HiddenProduct) =>
  Option.match(Option.flatMap(answeredBody(answer), listingAnswer), {
    onNone: () => {
      const failed = noLeak(answer, hidden, judged('FAIL', { problem: 'no complete HTTP 200 listing' }));
      return { facets: failed, hits: failed };
    },
    onSome: (page) => ({
      facets: noLeak(answer, hidden, facetsHide(page.facets, page, hidden.categoryId)),
      hits: noLeak(answer, hidden, passOrFail(listingHides(page, hidden.productId), listingFields(page))),
    }),
  });

/**
 * A browse of the run Category: the hidden Product is its only member, so the answer is an honest empty page (HTTP 200,
 * no item, no cursor, total 0) that counts it nowhere (#1625, #1684). Unavailability is no answer to this question.
 */
export const judgeCategoryFilterLeak = (answer: Exchange, hidden: HiddenProduct) =>
  Option.match(Option.flatMap(answeredBody(answer), listingAnswer), {
    onNone: () => noLeak(answer, hidden, judged('FAIL', { problem: 'no complete HTTP 200 listing' })),
    onSome: (page) => {
      const facets = facetsHide(page.facets, page, hidden.categoryId);
      const judgement =
        !isComplete(page) || page.items.length > 0
          ? judged('FAIL', { ...listingFields(page), ...facets.fields })
          : judged(facets.verdict, { ...listingFields(page), ...facets.fields });
      return noLeak(answer, hidden, judgement);
    },
  });

/**
 * A Category that does not exist, asked beside the run Category: a valid v4 UUID no record carries. Only its answer
 * may be compared with the run Category's, never anything that names a real record.
 */
export const UNKNOWN_CATEGORY_ID = 'ffffffff-ffff-4fff-bfff-ffffffffffff';

/** The run Category's answer and an unknown Category's answer to the same browse. */
interface CategoryPair {
  readonly hidden: Exchange;
  readonly unknown: Exchange;
}

/** Both answered (HTTP 200) with the very same bytes. */
const sameAnswer = ({ hidden, unknown }: CategoryPair) =>
  hidden.status === 200 && hidden.status === unknown.status && hidden.body === unknown.body;

/**
 * The run Category (only a hidden Product) and a Category that does not exist must get the very same answer, byte for
 * byte (#1628 B3-F10): an outsider cannot tell a hidden member from no Category at all. One disagreement may be a lane
 * moving between the two questions, so the pair is asked again once; that first disagreement is reported, not hidden.
 */
export const judgeCategoryIndistinguishable = (first: CategoryPair, again?: CategoryPair) => {
  const firstAgreed = sameAnswer(first);
  const last = again ?? first;
  const disclosed = [...new Set([...leakedIn(last.hidden, []), ...leakedIn(last.unknown, [])])].toSorted();
  return passOrFail(sameAnswer(last) && disclosed.length === 0, {
    disclosed: disclosed.join(',') || 'none',
    firstAgreed,
    hiddenStatus: last.hidden.status ?? 'none',
    sameBody: last.hidden.body === last.unknown.body,
    unknownStatus: last.unknown.status ?? 'none',
  });
};

/** Full search of the hidden Product's word: Products and total, Category results, Content results. */
export const judgeFullLeak = (answer: Exchange, hidden: HiddenProduct) =>
  Option.match(Option.flatMap(answeredBody(answer), fullAnswer), {
    onNone: () => {
      const failed = noLeak(answer, hidden, judged('FAIL', { problem: 'no strict HTTP 200 full search results' }));
      return { categories: failed, content: failed, products: failed };
    },
    onSome: ({ categories, content, products }) => {
      const group = (
        state: { readonly items: readonly unknown[]; readonly state: 'ready' } | { readonly state: 'disabled' },
      ) =>
        noLeak(
          answer,
          hidden,
          state.state === 'ready'
            ? passOrFail(state.items.length === 0, { items: state.items.length, state: state.state })
            : judged('BLOCKED', { state: state.state }),
        );
      return {
        categories: group(categories),
        content: group(content),
        products: noLeak(
          answer,
          hidden,
          passOrFail(
            products.nextCursor === undefined &&
              (products.total === undefined || products.total === products.items.length) &&
              products.items.every((item) => item.productId !== hidden.productId),
            { items: products.items.length, total: products.total ?? null },
          ),
        ),
      };
    },
  });

/** Suggestions of the typed prefix: no group names the hidden Product, and no Category or Content comes up. */
export const judgeSuggestionsLeak = (answer: Exchange, hidden: HiddenProduct) =>
  Option.match(Option.flatMap(answeredBody(answer), suggestionsAnswer), {
    onNone: () => noLeak(answer, hidden, judged('FAIL', { problem: 'no strict HTTP 200 suggestions' })),
    onSome: (reply) => {
      if (reply.state !== 'suggestions') {
        return noLeak(answer, hidden, judged('BLOCKED', { state: reply.state }));
      }
      const named = reply.groups.flatMap((group) =>
        group.group === 'PRODUCTS' ? group.items.filter((item) => item.productId === hidden.productId) : [],
      );
      const others = reply.groups.reduce(
        (sum, group) => sum + (group.group === 'PRODUCTS' ? 0 : group.items.length),
        0,
      );
      return noLeak(
        answer,
        hidden,
        passOrFail(named.length === 0 && others === 0, {
          categoryOrContent: others,
          groups: reply.groups.map(({ group }) => group).join(',') || 'none',
          named: named.length,
        }),
      );
    },
  });

const QUESTIONS = {
  browse: (categoryId: string): JsonBody => ({
    facets: true,
    filters: { categoryIds: [categoryId] },
    limit: 24,
    locale: STOREFRONT_LOCALE,
  }),
  full: (marker: string): JsonBody => ({ limit: 24, locale: STOREFRONT_LOCALE, query: marker }),
  listing: (marker: string): JsonBody => ({ facets: true, limit: 24, locale: STOREFRONT_LOCALE, query: marker }),
  suggestions: (marker: string): JsonBody => ({ locale: STOREFRONT_LOCALE, query: typedPrefix(marker) }),
};

const recordLeak = (step: string, expected: string, query: string, answer: Exchange, judgement: LeakJudgement) =>
  record(
    check(PHASE, `hidden Product: ${step}`, judgement.verdict, {
      expected,
      fields: { ...judgement.fields, query },
      ...httpStatusField(answer.status),
    }),
  );

/**
 * Every Guest surface, asked while the Product is hidden. Each question waits out declared unavailability (a lane
 * catching up on the activation) up to the bound; what it saw meanwhile is reported on its own.
 */
export const runLeakSuite = (read: GuestRead, hidden: HiddenProduct, timeout: Duration.Duration) =>
  Effect.gen(function* leakSuite() {
    const tally = newTally();
    const ask = (route: GuestRoute, body: JsonBody) =>
      readAnswered(read, route, body, timeout, tally).pipe(Effect.map(({ answer }) => answer));
    const { marker } = hidden;

    const listing = yield* ask('listing', QUESTIONS.listing(marker));
    const listed = judgeListingLeak(listing, hidden);
    yield* recordLeak(
      'listing hits and total',
      'a complete listing without it, total = items',
      marker,
      listing,
      listed.hits,
    );
    yield* recordLeak(
      'listing facet counts',
      'ready facets, no value counting more than the visible items, run Category not counting it',
      marker,
      listing,
      listed.facets,
    );

    if (hidden.categoryId === undefined) {
      yield* record(
        check(PHASE, 'hidden Product: run Category filter counts', 'BLOCKED', {
          expected: 'the run Category with its confirmed assignment and guest FACET grant',
        }),
      );
    } else {
      const { categoryId } = hidden;
      const browse = yield* ask('listing', QUESTIONS.browse(categoryId));
      yield* recordLeak(
        'run Category filter counts',
        'browsing its only Category: HTTP 200, no item, no cursor, total 0, counted nowhere',
        'category filter',
        browse,
        judgeCategoryFilterLeak(browse, hidden),
      );
      const askPair = Effect.fnUntraced(function* askPair(hiddenAnswer?: Exchange) {
        return {
          hidden: hiddenAnswer ?? (yield* ask('listing', QUESTIONS.browse(categoryId))),
          unknown: yield* ask('listing', QUESTIONS.browse(UNKNOWN_CATEGORY_ID)),
        };
      });
      const first = yield* askPair(browse);
      const judgement = judgeCategoryIndistinguishable(first, sameAnswer(first) ? undefined : yield* askPair());
      yield* recordLeak(
        'its Category answers like one that does not exist',
        'the run Category and an unknown Category get byte-identical answers',
        'category filter',
        browse,
        judgement,
      );
    }

    const full = yield* ask('full', QUESTIONS.full(marker));
    const groups = judgeFullLeak(full, hidden);
    yield* recordLeak(
      'full search products and total',
      'no hit, no cursor, total = items',
      marker,
      full,
      groups.products,
    );
    yield* recordLeak('Category results', 'a ready Category group with no result', marker, full, groups.categories);
    yield* recordLeak('Content results', 'a ready Content group with no result', marker, full, groups.content);

    const prefix = typedPrefix(marker);
    const suggested = yield* ask('suggestions', QUESTIONS.suggestions(marker));
    yield* recordLeak(
      'suggestions',
      'suggestions answered, no group naming it, no Category or Content suggestion',
      prefix,
      suggested,
      judgeSuggestionsLeak(suggested, hidden),
    );
    yield* recordAvailability('hidden Product questions', tally);
  });

/** Headers that differ between any two requests, whatever was asked: the clock and correlation or trace ids. */
const PER_REQUEST_HEADER = /^(?:date|traceparent|tracestate|x-correlation-id|x-request-id)$/iu;
const comparableHeaders = (answer: Exchange) =>
  (answer.headers ?? [])
    .flatMap(([name, value]) => (PER_REQUEST_HEADER.test(name) ? [] : [`${name.toLowerCase()}: ${value ?? ''}`]))
    .toSorted();

/** Both answered 200 with the same bytes and the same headers, apart from the per-request ones. */
export const equalCodeAnswers = (a: Exchange, b: Exchange) =>
  a.status === 200 &&
  b.status === 200 &&
  a.body === b.body &&
  isDeepStrictEqual(comparableHeaders(a), comparableHeaders(b));

/** A valid GTIN of the run's own restricted-circulation block that Catalog never assigns: a code nothing carries. */
export const unknownRunCode = (codes: ExactCodes) => gtin13(Number(codes.variantGtin.slice(0, -1)) + 8);

export const emptyCodeAnswer = (route: GuestRoute, answer: Exchange) => {
  const result = classifyAnswer(route, answer);
  return (
    result.outcome === Outcome.NoResults &&
    (route === 'suggestions' || result.fields['total'] === 0) &&
    leakedIn(answer, []).length === 0
  );
};

export const unpublishedCodes = (
  read: GuestRead,
  visible: ReadonlySet<GuestRoute>,
  codes: Option.Option<ExactCodes>,
  hidden: HiddenProduct & { readonly variantId: string },
) =>
  Effect.gen(function* unpublished() {
    for (const route of GUEST_ROUTES) {
      const ask = (query: string) => read(route, { locale: STOREFRONT_LOCALE, query });
      for (const kind of ['variantGtin', 'sharedCode'] as const) {
        const step = `${route} unpublished ${kind} equals unknown code`;
        if (Option.isNone(codes) || !visible.has(route)) {
          yield* record(
            check(PHASE, step, 'BLOCKED', {
              expected: Option.isNone(codes)
                ? 'seeded run GTIN and shared code'
                : 'visible SKU-only Product on this route',
            }),
          );
          continue;
        }
        const value = codes.value[kind];
        const unknown = yield* ask(unknownRunCode(codes.value));
        const actual = yield* ask(value);
        const passes =
          emptyCodeAnswer(route, unknown) &&
          equalCodeAnswers(actual, unknown) &&
          leakedIn(actual, [...hiddenValues(hidden), hidden.variantId, value]).length === 0;
        yield* record(
          check(PHASE, step, passes ? 'PASS' : 'FAIL', {
            expected: 'same complete empty body and headers, no hidden values',
            ...httpStatusField(actual.status),
          }),
        );
      }
    }
  });
