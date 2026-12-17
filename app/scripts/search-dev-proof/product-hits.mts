import { Clock, Duration, Effect, Option, Schema } from 'effect';

import {
  StorefrontProductSearchResultsSchema,
  StorefrontSearchResultsSchema,
  StorefrontSearchSuggestionsSchema,
} from '../../packages/commerce-storefront-api-contracts/src/search.ts';
import type { StorefrontSearchMatch } from '../../packages/commerce-storefront-api-contracts/src/search.ts';
import type { Exchange, JsonBody } from './http.mts';
import type { GuestRead, GuestRoute } from './outcomes.mts';
import type { ProofFields } from './report.mts';
import { STOREFRONT_LOCALE } from './seed.mts';

/*
 * The Products of one Guest answer, in the order the route answered them, with the reasons Search disclosed for each
 * (#1639, #1640, #1766). Only an HTTP 200 answer in the route's strict results or suggestions shape is read; anything
 * else answers none. A poll asks one question every second until its judgement passes or the bound passes.
 */

const POLL_INTERVAL = Duration.seconds(1);

export interface ProductHit {
  readonly matches: readonly StorefrontSearchMatch[];
  readonly name: string;
  readonly productId: string;
}

export interface ProductPage {
  /** Whether the answer holds every hit: no next cursor and an explicit total equal to the items. */
  readonly complete: boolean;
  readonly hits: readonly ProductHit[];
}

const strict = <A, I>(schema: Schema.Codec<A, I>) =>
  Schema.decodeUnknownOption(Schema.fromJsonString(schema), { onExcessProperty: 'error' });
const listingAnswer = strict(StorefrontProductSearchResultsSchema);
const fullAnswer = strict(StorefrontSearchResultsSchema);
const suggestionsAnswer = strict(StorefrontSearchSuggestionsSchema);

const hitOf = ({ matches, name, productId }: ProductHit): ProductHit => ({ matches, name, productId });

/** The Products of an answered question, in answer order; none for any other answer. */
export const productPage = (route: GuestRoute, answer: Exchange): Option.Option<ProductPage> => {
  if (answer.status !== 200) {
    return Option.none();
  }
  if (route === 'listing') {
    return listingAnswer(answer.body).pipe(
      Option.map((page) => ({
        complete: page.nextCursor === undefined && page.total === page.items.length,
        hits: page.items.map(hitOf),
      })),
    );
  }
  if (route === 'full') {
    return fullAnswer(answer.body).pipe(
      Option.map(({ products }) => ({
        complete: products.nextCursor === undefined && products.total === products.items.length,
        hits: products.items.map(hitOf),
      })),
    );
  }
  return suggestionsAnswer(answer.body).pipe(
    Option.map((page) => ({
      complete: false,
      hits: page.groups.flatMap((group) => (group.group === 'PRODUCTS' ? group.items.map(hitOf) : [])),
    })),
  );
};

/** The public question of a route: a page of at most 24 Products, or the suggestions of the text typed so far. */
export const questionFor = (route: GuestRoute, query: string): JsonBody =>
  route === 'suggestions' ? { locale: STOREFRONT_LOCALE, query } : { limit: 24, locale: STOREFRONT_LOCALE, query };

/** The text mechanisms Search disclosed for a hit, e.g. `TYPO`, `MORPHOLOGY` or `SYNONYM`, sorted. */
export const textMechanisms = (hit: ProductHit): readonly string[] =>
  [...new Set(hit.matches.flatMap((match) => (match.kind === 'text' ? [match.mechanism] : [])))].toSorted();

/** Whether Search disclosed a current (not historical) code match of this kind for the hit. */
export const hasCurrentCode = (hit: ProductHit, code: 'GTIN' | 'SKU'): boolean =>
  hit.matches.some((match) => match.kind === 'code' && match.code === code && !match.historical);

export interface Judgement {
  readonly fields: ProofFields;
  readonly passes: boolean;
}

export interface PagePoll {
  readonly attempts: number;
  readonly elapsedMs: number;
  readonly fields: ProofFields;
  /** Attempts that got no HTTP answer at all. */
  readonly lost: number;
  /** Answers other than HTTP 200 meanwhile, e.g. a declared 503 while a lane catches up. */
  readonly non200: number;
  /** The Products of the last answer, when it was an answered question. */
  readonly page: Option.Option<ProductPage>;
  readonly passes: boolean;
  readonly status: number | null;
}

/**
 * Asks one question until the judgement of its Products passes or the bound passes, one second apart. Misses, 5xx
 * and lost answers are asked again; a malformed HTTP 200 answer or a 4xx refusal ends the poll at once. `once` asks
 * exactly one time.
 */
export const pollPage = (
  read: GuestRead,
  route: GuestRoute,
  body: JsonBody,
  judge: (page: ProductPage) => Judgement,
  timeout: Duration.Duration | 'once',
) =>
  Effect.gen(function* poll() {
    const started = yield* Clock.currentTimeMillis;
    let attempts = 0;
    let lost = 0;
    let non200 = 0;
    for (;;) {
      attempts += 1;
      const answer = yield* read(route, body);
      if (answer.status === null) {
        lost += 1;
      } else if (answer.status !== 200) {
        non200 += 1;
      }
      const page = productPage(route, answer);
      const judgement = page.pipe(Option.map(judge));
      const passes = Option.exists(judgement, (reading) => reading.passes);
      const settled = answer.status !== null && answer.status < 500 && Option.isNone(page);
      const elapsedMs = (yield* Clock.currentTimeMillis) - started;
      const bounded = timeout === 'once' || elapsedMs + Duration.toMillis(POLL_INTERVAL) >= Duration.toMillis(timeout);
      if (passes || settled || bounded) {
        const fields = Option.match(judgement, {
          onNone: () => ({ problem: answer.status === 200 ? `invalid ${route} answer` : 'no answer to judge' }),
          onSome: (reading) => reading.fields,
        });
        return {
          attempts,
          elapsedMs,
          fields: { ...fields, attempts, elapsedMs: Math.round(elapsedMs), lost, non200 },
          lost,
          non200,
          page,
          passes,
          status: answer.status,
        } satisfies PagePoll;
      }
      yield* Effect.sleep(POLL_INTERVAL);
    }
  });
