import { Effect, Option } from 'effect';
import type { Duration } from 'effect';

import { httpStatusField } from './http.mts';
import type { GuestRead, GuestRoute } from './outcomes.mts';
import { GUEST_ROUTES } from './outcomes.mts';
import { hasCurrentCode, pollPage, questionFor, textMechanisms } from './product-hits.mts';
import type { Judgement, ProductPage } from './product-hits.mts';
import { check, record } from './report.mts';

/*
 * Default relevance on the DEV storefront (#1640): one question that is both the exact public title of one run Product
 * and the current SKU of another. Without an explicit sort the code-matched Product leads and the exact-title Product
 * follows it, on the listing, the full search and the suggestions alike, each with the reason Search discloses for it;
 * the same listing asked again answers the same order.
 */

const PHASE = 'storefront';

export interface OrderPair {
  /** The Product whose Variant carries the question as its current SKU. */
  readonly codeProductId: string;
  /** The question: the SKU of one Product and the whole title of the other. */
  readonly query: string;
  /** The Product titled exactly the question. */
  readonly titleProductId: string;
}

const rankOf = (page: ProductPage, productId: string) => {
  const index = page.hits.findIndex((hit) => hit.productId === productId);
  return index === -1 ? null : index + 1;
};

/** Both Products are hits, the code-matched one first, each with its own disclosed reason. */
export const judgeOrder =
  (pair: OrderPair) =>
  (page: ProductPage): Judgement => {
    const codeRank = rankOf(page, pair.codeProductId);
    const titleRank = rankOf(page, pair.titleProductId);
    const codeHit = page.hits.find(({ productId }) => productId === pair.codeProductId);
    const titleHit = page.hits.find(({ productId }) => productId === pair.titleProductId);
    const codeMatched = codeHit !== undefined && hasCurrentCode(codeHit, 'SKU');
    const exactTitle = titleHit !== undefined && textMechanisms(titleHit).includes('EXACT_TITLE');
    return {
      fields: { codeMatched, codeRank, exactTitle, hits: page.hits.length, titleRank },
      passes: codeRank !== null && titleRank !== null && codeRank < titleRank && codeMatched && exactTitle,
    };
  };

/** The order of every hit of the page, as one comparable text. */
export const hitOrder = (page: ProductPage) => page.hits.map(({ productId }) => productId).join(',');

export interface OrderInput {
  readonly pair: OrderPair;
  readonly read: GuestRead;
  readonly timeout: Duration.Duration;
}

const ROUTE_STEP = {
  full: 'full search',
  listing: 'listing',
  suggestions: 'suggestions',
} as const satisfies Record<GuestRoute, string>;

/**
 * The listing is asked until it answers the pair (the lane may still be catching up), the full search and the
 * suggestions once after it; then the listing once more, which must answer exactly the same order.
 */
export const runOrderChecks = (input: OrderInput) =>
  Effect.gen(function* order() {
    const expected = `${input.pair.codeProductId} (current SKU) before ${input.pair.titleProductId} (exact title)`;
    let first = Option.none<ProductPage>();
    for (const route of GUEST_ROUTES) {
      const outcome = yield* pollPage(
        input.read,
        route,
        questionFor(route, input.pair.query),
        judgeOrder(input.pair),
        route === 'listing' ? input.timeout : 'once',
      );
      if (route === 'listing' && outcome.passes) {
        first = outcome.page;
      }
      yield* record(
        check(
          PHASE,
          `${ROUTE_STEP[route]}: an exact current SKU leads an exact title`,
          outcome.passes ? 'PASS' : 'FAIL',
          {
            expected,
            fields: { ...outcome.fields, query: input.pair.query },
            ...httpStatusField(outcome.status),
          },
        ),
      );
    }
    const step = 'listing: the same question asked again answers the same order';
    if (Option.isNone(first)) {
      yield* record(check(PHASE, step, 'BLOCKED', { expected: 'a first listing that answered the pair' }));
      return;
    }
    const firstOrder = hitOrder(first.value);
    const again = yield* pollPage(
      input.read,
      'listing',
      questionFor('listing', input.pair.query),
      (page) => ({ fields: { sameOrder: hitOrder(page) === firstOrder }, passes: hitOrder(page) === firstOrder }),
      'once',
    );
    yield* record(
      check(PHASE, step, again.passes ? 'PASS' : 'FAIL', {
        expected: 'every hit in the order of the first answer',
        fields: { ...again.fields, hits: first.value.hits.length },
        ...httpStatusField(again.status),
      }),
    );
  });
