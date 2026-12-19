import { isDeepStrictEqual } from 'node:util';

import { Effect, Ref } from 'effect';
import type { HttpClient } from 'effect/http';

import {
  discoveryFullSearch,
  discoveryIds,
  discoveryListing,
  observeDiscovery,
} from './commerce-search-discovery-answers.mts';
import type { DiscoveryGuest, DiscoveryQuestion, DiscoveryRoute } from './commerce-search-discovery-answers.mts';
import { discoveryEnglish, discoveryLimitCorpus } from './commerce-search-discovery-expected.mts';
import type { DiscoveryActivation } from './commerce-search-discovery-governance.mts';

/**
 * Two storefronts of one seller: A (Czech and English lanes, its own storefront configuration with products only,
 * relevance order and a Czech lexicon) and B (Czech and English lanes, no storefront configuration of its own).
 *
 * I1 #1764 / I8 #1771: a Tenant activation of title order reaches B, which inherits it, while A's own relevance
 * override survives and every A answer stays identical. None of A's configuration (its lexicon, its products-only
 * groups) shows in B's answers.
 * G5 #1701: while A's Czech lane is being rebuilt (staged, not yet activated), B activates its own relevance order.
 * Every A answer, Czech and English, is unchanged during and after the rebuild; every B answer, Czech and English, is
 * entirely the old or entirely the new configuration, and the new one once the activation returned. Rolling B back to
 * its validated historical activation restores its old answers without touching A.
 */
const czech = 'cs-CZ';
const listing = { limit: 24, locale: czech, query: discoveryLimitCorpus.query } as const;
const synonym = { limit: 24, locale: czech, query: 'TV držák' } as const;
const secondEnglish = { limit: 24, locale: discoveryEnglish.languageTag, query: 'Stoneware' } as const;
const products = 'product-searches';
type Questions = readonly (readonly [DiscoveryRoute, DiscoveryQuestion])[];
const firstQuestions: Questions = [
  [products, listing],
  [products, synonym],
  ['searches', listing],
  [products, { limit: 24, locale: discoveryEnglish.languageTag, query: 'golden' }],
  [products, { limit: 24, locale: discoveryEnglish.languageTag, query: 'yellow' }],
];
const secondQuestions: Questions = [
  [products, listing],
  [products, synonym],
  ['searches', listing],
  [products, secondEnglish],
];
const failure = (reason: string) => new Error(`D26 configuration layering: ${reason}`);
const collator = new Intl.Collator(czech);
const englishCollator = new Intl.Collator(discoveryEnglish.languageTag);

interface Input {
  readonly first: DiscoveryGuest;
  readonly second: DiscoveryGuest;
  /** The Product A's Czech synonym finds and B may list. */
  readonly synonymProductId: string;
}
interface Controls<R> {
  readonly activateSecond: Effect.Effect<DiscoveryActivation, unknown, HttpClient.HttpClient>;
  readonly activateTenant: Effect.Effect<DiscoveryActivation, unknown, HttpClient.HttpClient>;
  /** A historical storefront activation of B, validated again when B rolls back to it after the race. */
  readonly prepareSecond: Effect.Effect<DiscoveryActivation, unknown, HttpClient.HttpClient>;
  /** Rebuild A's Czech lane and run `during` while the staged replacement waits, before it is activated. */
  readonly rebuildFirst: (
    during: Effect.Effect<void, Error, HttpClient.HttpClient>,
  ) => Effect.Effect<string, unknown, R>;
  readonly rollbackSecond: (
    source: DiscoveryActivation,
  ) => Effect.Effect<DiscoveryActivation, unknown, HttpClient.HttpClient>;
}

const sortOf = (answers: readonly string[], index = 0) => discoveryListing(answers[index] ?? '')?.sort;
const listingItems = (answer: string | undefined) => discoveryListing(answer ?? '')?.items ?? [];
const itemIds = (answer: string | undefined) =>
  discoveryIds(listingItems(answer)).toSorted((left, right) => left.localeCompare(right));
const titleOrdered = (answers: readonly string[], index = 0, order = collator) => {
  const names = listingItems(answers[index]).map(({ name }) => name);
  return (
    names.length >= 2 &&
    names.every((name, position) => position === 0 || order.compare(names[position - 1] ?? '', name) <= 0)
  );
};

/** Both start in relevance order. A's synonym and products-only groups are A's alone. */
const separated = (input: Input, first: readonly string[], second: readonly string[]) => {
  const firstFull = discoveryFullSearch(first[2] ?? '');
  const secondFull = discoveryFullSearch(second[2] ?? '');
  const bySynonym = listingItems(first[1]).some(
    ({ matches, productId }) =>
      productId === input.synonymProductId && matches.some(({ mechanism }) => mechanism === 'SYNONYM'),
  );
  return (
    sortOf(first) === 'RELEVANCE' &&
    sortOf(second) === 'RELEVANCE' &&
    sortOf(second, 3) === 'RELEVANCE' &&
    isDeepStrictEqual(itemIds(second[0]), itemIds(second[3])) &&
    bySynonym &&
    listingItems(second[1]).length === 0 &&
    firstFull?.content.state === 'disabled' &&
    secondFull?.categories.state === 'ready' &&
    secondFull.content.state === 'ready'
  );
};

/** I1: B inherits the Tenant change, A keeps its override, and A's own configuration stays out of B. */
const verifyLayering = Effect.fnUntraced(function* verifyLayering<R>(input: Input, controls: Controls<R>) {
  yield* Effect.logInfo('D26 scenario I1/I8: Tenant layering');
  const firstBefore = yield* observeDiscovery(input.first, firstQuestions);
  const secondBefore = yield* observeDiscovery(input.second, secondQuestions);
  if (!separated(input, firstBefore, secondBefore)) {
    return yield* Effect.fail(failure("A's lexicon or groups reach B, or the starting order is not relevance"));
  }
  yield* controls.activateTenant;
  const secondAfter = yield* observeDiscovery(input.second, secondQuestions);
  if (
    sortOf(secondAfter) !== 'TITLE_ASC' ||
    !titleOrdered(secondAfter) ||
    sortOf(secondAfter, 3) !== 'TITLE_ASC' ||
    !titleOrdered(secondAfter, 3, englishCollator)
  ) {
    return yield* Effect.fail(failure('the Tenant title order did not reach the storefront without an override'));
  }
  if (!isDeepStrictEqual(yield* observeDiscovery(input.first, firstQuestions), firstBefore)) {
    return yield* Effect.fail(failure('the Tenant activation changed the storefront that overrides it'));
  }
  if (
    !isDeepStrictEqual(itemIds(secondAfter[0]), itemIds(secondBefore[0])) ||
    !isDeepStrictEqual(itemIds(secondAfter[3]), itemIds(secondBefore[3]))
  ) {
    return yield* Effect.fail(failure('the Tenant order changed which Products B lists'));
  }
  return { firstBefore, secondAfter };
});

export const runDiscoveryLayering = Effect.fnUntraced(function* runDiscoveryLayering<R>(
  input: Input,
  controls: Controls<R>,
) {
  const { firstBefore, secondAfter: secondOld } = yield* verifyLayering(input, controls);
  // A historical storefront activation of B gives the later rollback a validated source of the same target.
  const prepared = yield* controls.prepareSecond;
  if (!isDeepStrictEqual(yield* observeDiscovery(input.second, secondQuestions), secondOld)) {
    return yield* Effect.fail(failure("B's prepared storefront order changed its answers"));
  }
  yield* Effect.logInfo('D26 scenario G5: activation during a rebuild');
  // G5: B's activation races A's rebuild. A never changes; B is always one whole configuration.
  let secondNew: readonly string[] = [];
  const secondActivation = yield* Ref.make<DiscoveryActivation | null>(null);
  const during = Effect.gen(function* during() {
    if (!isDeepStrictEqual(yield* observeDiscovery(input.first, firstQuestions), firstBefore)) {
      return yield* Effect.fail(failure("A's rebuild changed an A answer before activation"));
    }
    // B's activation must not wait for A's lane: a blocked activation is a finding, not a slow test.
    const activation = yield* controls.activateSecond.pipe(
      Effect.mapError(() => failure("B's activation failed during A's rebuild")),
      Effect.timeoutOrElse({
        duration: '60 seconds',
        orElse: () => Effect.fail(failure("B's activation waited on A's rebuild")),
      }),
    );
    yield* Ref.set(secondActivation, activation);
    secondNew = yield* observeDiscovery(input.second, secondQuestions);
    if (
      sortOf(secondNew) !== 'RELEVANCE' ||
      sortOf(secondNew, 3) !== 'RELEVANCE' ||
      !isDeepStrictEqual(itemIds(secondNew[0]), itemIds(secondNew[3])) ||
      isDeepStrictEqual(secondNew, secondOld)
    ) {
      return yield* Effect.fail(failure("B's own relevance order is not served after its activation"));
    }
    for (let sample = 0; sample < 3; sample += 1) {
      if (!isDeepStrictEqual(yield* observeDiscovery(input.second, secondQuestions), secondNew)) {
        return yield* Effect.fail(failure('a B answer mixes the old and the new configuration'));
      }
      if (!isDeepStrictEqual(yield* observeDiscovery(input.first, firstQuestions), firstBefore)) {
        return yield* Effect.fail(failure("B's activation changed an A answer during A's rebuild"));
      }
    }
    return yield* Effect.void;
  });
  yield* controls.rebuildFirst(Effect.asVoid(during));
  if ((yield* Ref.get(secondActivation)) === null) {
    return yield* Effect.fail(failure("B's activation did not complete during A's rebuild"));
  }
  if (!isDeepStrictEqual(yield* observeDiscovery(input.first, firstQuestions), firstBefore)) {
    return yield* Effect.fail(failure("A's answers changed after its rebuild"));
  }
  if (!isDeepStrictEqual(yield* observeDiscovery(input.second, secondQuestions), secondNew)) {
    return yield* Effect.fail(failure("A's rebuild changed B's answers"));
  }
  const rolledBack = yield* controls.rollbackSecond(prepared);
  if (rolledBack.revisionId !== prepared.revisionId) {
    return yield* Effect.fail(failure("B's rollback did not activate its historical revision"));
  }
  if (!isDeepStrictEqual(yield* observeDiscovery(input.second, secondQuestions), secondOld)) {
    return yield* Effect.fail(failure("B's rollback did not restore its previous answers"));
  }
  if (!isDeepStrictEqual(yield* observeDiscovery(input.first, firstQuestions), firstBefore)) {
    return yield* Effect.fail(failure("B's rollback changed an A answer"));
  }
  return yield* Effect.void;
});
