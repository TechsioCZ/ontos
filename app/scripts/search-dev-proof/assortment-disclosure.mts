import { Effect, Option, Schema } from 'effect';
import type { Duration } from 'effect';

import { StorefrontSearchResultsSchema } from '../../packages/commerce-storefront-api-contracts/src/search.ts';
import { leakedIn } from './disclosure.mts';
import type { Exchange } from './http.mts';
import type { AvailabilityTally, GuestRead } from './outcomes.mts';
import { check, needOnDev, record } from './report.mts';
import { STOREFRONT_LOCALE } from './seed.mts';
import {
  browseQuestion,
  judgeListing,
  judged,
  passOrFail,
  recordSettled,
  sameMembers,
  settle,
  wordQuestion,
} from './settle.mts';
import type { Judgement } from './settle.mts';

/*
 * Safe disclosure under an Assortment rule (#1693): three run Products carry the run word and sit in the run Category.
 * All three are first served (so the lane is alive and counts the third). Then an Assortment DENY rule hides the
 * third, and every Guest answer must count as if it never existed: the run word lists and totals exactly the other
 * two, each Category bucket counts only them, the Category filter lists and counts only them, and Full Search totals
 * only them. The company (B2B) side needs a signed-in company representative the DEV proof does not have: BLOCKED.
 */

const PHASE = 'storefront';
export const COMPANY_SESSION_NEED =
  'A signed-in B2B company representative (Ontos-Customer-Session with a Counterparty and Market) for the DEV proof, ' +
  'so storefront checks can ask as a company as well as a Guest.';

const strict = { onExcessProperty: 'error' } as const;
const fullPage = Schema.decodeUnknownOption(Schema.fromJsonString(StorefrontSearchResultsSchema), strict);

/** Full Search Products: one complete group of exactly the expected Products with an explicit total. */
export const judgeFullProducts = (answer: Exchange, productIds: readonly string[]): Judgement =>
  Option.match(answer.status === 200 ? fullPage(answer.body) : Option.none(), {
    onNone: () => judged('FAIL', { problem: 'no strict HTTP 200 full search results' }),
    onSome: (page) => {
      if (page.state !== 'results') {
        return judged('FAIL', { state: page.state });
      }
      const { products } = page;
      const ids = products.items.map(({ productId }) => productId);
      return passOrFail(
        products.nextCursor === undefined && products.total === ids.length && sameMembers(ids, productIds),
        { items: ids.length, members: sameMembers(ids, productIds), total: products.total ?? null },
      );
    },
  });

export interface DisclosureInput<R = never> {
  /** The run Category all three Products are classified under, and its child holding the first visible one. */
  readonly categoryId: string;
  readonly childCategoryId: string;
  /** The Product the rule hides. */
  readonly hidden: string;
  /** Creates the DENY rule; answers whether Assortment committed it (its own check is already recorded). */
  readonly hide: Effect.Effect<boolean, never, R>;
  readonly query: string;
  readonly read: GuestRead;
  readonly tally: AvailabilityTally;
  readonly timeout: Duration.Duration;
  /** The run Products that stay visible; the first is the one in the child Category. */
  readonly visible: readonly [string, string];
}

/** One shared leak check over every answer: metadata, and the hidden ID once the rule hides it. */
const noLeak = (answer: Exchange, hiddenValues: readonly string[], judgement: Judgement): Judgement => {
  const leaked = leakedIn(answer, hiddenValues);
  return leaked.length === 0
    ? judgement
    : { ...judgement, fields: { ...judgement.fields, leaked: leaked.join(',') }, verdict: 'FAIL' };
};

export const runDisclosureChecks = <R,>(input: DisclosureInput<R>) =>
  Effect.gen(function* disclosure() {
    const { categoryId, childCategoryId, hidden, query, read, tally, timeout, visible } = input;
    const ask = (
      body: ReturnType<typeof wordQuestion>,
      judge: (answer: Exchange) => Judgement,
      hiddenValues: readonly string[] = [],
    ) => settle(read, 'listing', body, (answer) => noLeak(answer, hiddenValues, judge(answer)), timeout, tally);
    const served = yield* ask(wordQuestion(STOREFRONT_LOCALE, query), (answer) =>
      judgeListing(answer, {
        categoryCounts: { [categoryId]: 3, [childCategoryId]: 1 },
        productIds: [...visible, hidden],
      }),
    );
    yield* recordSettled(
      'disclosure: the Product to hide is served and counted first',
      'all three run Products listed, the run Category counting 3',
      served,
    );
    if (served.judgement.verdict !== 'PASS' || !(yield* input.hide)) {
      yield* record(
        check(PHASE, 'disclosure: Guest answers after the rule hides it', 'BLOCKED', {
          expected: 'the Product served first and the DENY rule committed',
        }),
      );
    } else {
      yield* recordSettled(
        'disclosure: the run word lists, totals and counts only what stays visible',
        'exactly the two visible run Products, total 2, run Category 2, child Category 1',
        yield* ask(
          wordQuestion(STOREFRONT_LOCALE, query),
          (answer) =>
            judgeListing(answer, {
              categoryCounts: { [categoryId]: 2, [childCategoryId]: 1 },
              productIds: visible,
            }),
          [hidden],
        ),
      );
      yield* recordSettled(
        'disclosure: the Category filter lists and counts only what stays visible',
        'exactly the two visible run Products, the selected Category counting 2',
        yield* ask(
          browseQuestion(STOREFRONT_LOCALE, [categoryId]),
          (answer) =>
            judgeListing(answer, {
              categoryCounts: { [categoryId]: 2 },
              categoryFiltered: true,
              productIds: visible,
            }),
          [hidden],
        ),
      );
      yield* recordSettled(
        'disclosure: Full Search totals only what stays visible',
        'exactly the two visible run Products with total 2',
        yield* settle(
          read,
          'full',
          { limit: 24, locale: STOREFRONT_LOCALE, query },
          (answer) => noLeak(answer, [hidden], judgeFullProducts(answer, visible)),
          timeout,
          tally,
        ),
      );
    }
    yield* record(
      check(PHASE, 'disclosure: the same answers for a company', 'BLOCKED', {
        expected: 'a signed-in B2B company representative to ask as',
      }),
    );
    yield* needOnDev(COMPANY_SESSION_NEED);
  });
