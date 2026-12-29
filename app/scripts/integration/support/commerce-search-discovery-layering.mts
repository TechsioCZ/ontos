import { isDeepStrictEqual } from 'node:util';

import { Effect, Ref, Schema } from 'effect';
import type { HttpClient } from 'effect/http';

import {
  discoveryFullSearch,
  discoveryIds,
  discoveryListing,
  discoverySuggestedProducts,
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
 * #1701 H: a Product both storefronts list is withdrawn (Assortment DENY) while A's staged rebuild waits and after B's
 * activation. The DENY moves Assortment's policy past every seal of the Tenant, so until a reseal each page is decided
 * live: the hits drop the Product, while the total, counts and continuation are withheld (`filterReleasedPage`). Every
 * A and B answer, Czech and English, listings, Full Search and suggestions, leaves it out: while A's successor waits;
 * when A's switch fails and rolls back, so that A's previous generation, staged before the withdrawal, serves on; when
 * the worker's retry puts A's rebuild live; after a reseal of all four lanes, where every listing states its exact
 * total again without it; and after B's rollback.
 */
const czech = 'cs-CZ';
const listing = { limit: 24, locale: czech, query: discoveryLimitCorpus.query } as const;
const synonym = { limit: 24, locale: czech, query: 'TV držák' } as const;
const secondEnglish = { limit: 24, locale: discoveryEnglish.languageTag, query: 'Stoneware' } as const;
const products = 'product-searches';
type Questions = readonly (readonly [DiscoveryRoute, DiscoveryQuestion])[];
// The withdrawn Product's own title: its suggestions name it among at most a few Products in either language.
const suggested: Questions = [
  ['search-suggestions', { locale: czech, query: discoveryLimitCorpus.products[5] }],
  ['search-suggestions', { locale: discoveryEnglish.languageTag, query: discoveryEnglish.products[5] }],
];
const firstQuestions: Questions = [
  [products, listing],
  [products, synonym],
  ['searches', listing],
  [products, { limit: 24, locale: discoveryEnglish.languageTag, query: 'golden' }],
  [products, { limit: 24, locale: discoveryEnglish.languageTag, query: 'yellow' }],
  [products, secondEnglish],
  ['searches', secondEnglish],
  ...suggested,
];
const secondQuestions: Questions = [
  [products, listing],
  [products, synonym],
  ['searches', listing],
  [products, secondEnglish],
  ['searches', secondEnglish],
  ...suggested,
];
const failure = (reason: string) => new Error(`D26 configuration layering: ${reason}`);
const collator = new Intl.Collator(czech);
const englishCollator = new Intl.Collator(discoveryEnglish.languageTag);

interface Input {
  readonly first: DiscoveryGuest;
  readonly probe: string;
  readonly second: DiscoveryGuest;
  /** The Product A's Czech synonym finds and B may list. */
  readonly synonymProductId: string;
  readonly withdraw: Effect.Effect<void, Error>;
}
interface Controls<SecondError, TenantError, PrepareError, RebuildError, ResealError, RollbackError, R> {
  readonly activateSecond: Effect.Effect<DiscoveryActivation, SecondError, HttpClient.HttpClient>;
  readonly activateTenant: Effect.Effect<DiscoveryActivation, TenantError, HttpClient.HttpClient>;
  /** A historical storefront activation of B, validated again when B rolls back to it after the race. */
  readonly prepareSecond: Effect.Effect<DiscoveryActivation, PrepareError, HttpClient.HttpClient>;
  /**
   * Rebuild A's Czech lane and run `during` while the staged replacement waits, before it is activated. Then fail that
   * switch so that it rolls back and run `rolledBack` while A's previous generation serves on, before the retry goes live.
   */
  readonly rebuildFirst: (
    during: Effect.Effect<void, Error, HttpClient.HttpClient>,
    rolledBack: Effect.Effect<void, Error, HttpClient.HttpClient>,
  ) => Effect.Effect<string, RebuildError, R>;
  /** Reseal A's and B's Czech and English lanes at the current Assortment policy. */
  readonly reseal: Effect.Effect<unknown, ResealError, R>;
  readonly rollbackSecond: (
    source: DiscoveryActivation,
  ) => Effect.Effect<DiscoveryActivation, RollbackError, HttpClient.HttpClient>;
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
const verifyLayering = Effect.fnUntraced(function* verifyLayering<
  SecondError,
  TenantError,
  PrepareError,
  RebuildError,
  ResealError,
  RollbackError,
  R,
>(
  input: Input,
  controls: Controls<SecondError, TenantError, PrepareError, RebuildError, ResealError, RollbackError, R>,
) {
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
  return { firstBefore, secondAfter, secondBefore };
});

// observeDiscovery already masks opaque cursor values. Ignore only answer-level revision metadata;
// nested identities (including content revisions), counts, cursor presence and ordered hits must all match.
const decodeAnswer = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.JsonObject));
const relevanceAnswers = (answers: readonly string[]) =>
  Effect.all(
    answers.map((text) =>
      decodeAnswer(text).pipe(
        Effect.map(
          ({
            configurationRevision: _configuration,
            projectionRevision: _projection,
            revisionId: _revision,
            ...answer
          }) => answer,
        ),
        Effect.mapError(() => failure('invalid relevance answer')),
      ),
    ),
  );

const productsOf = (answer: string) =>
  discoveryListing(answer)?.items ??
  discoveryFullSearch(answer)?.products.items ??
  discoverySuggestedProducts(answer) ??
  undefined;
const names = (probe: string) => (answer: string | undefined) =>
  discoveryIds(productsOf(answer ?? '') ?? []).includes(probe);
/** A listing's total: exact when sealed, else withheld or exact. Full Search states none here. */
const statesTotal = (answer: string, count: number, sealed: boolean) => {
  const page = discoveryListing(answer);
  if (page === null) {
    return true;
  }
  return sealed ? page.total === count : page.total === undefined || page.total === count;
};
/**
 * The Products of `next` are those of `before` without the probe, in the same order. Suggestions show only their first
 * few Products, so one that the probe crowded out may follow them.
 */
const keptOrder = (before: readonly string[], next: string, probe: string) => {
  const items = productsOf(next);
  if (items === undefined) {
    return false;
  }
  const kept = before.filter((id) => id !== probe);
  const actual = discoveryIds(items);
  return discoverySuggestedProducts(next) === null
    ? isDeepStrictEqual(actual, kept)
    : isDeepStrictEqual(actual.slice(0, kept.length), kept);
};
/**
 * Each answer is its counterpart in `before` without the probe: the same Products in the same order and sort, the probe
 * named nowhere. A `sealed` answer states its listing total exactly and is otherwise unchanged; a live decided one may
 * withhold the total, counts and continuation, but a stated total is exact.
 */
const withoutProbe = (before: readonly string[], after: readonly string[], probe: string, sealed: boolean) =>
  before.length === after.length &&
  before.every((answer, index) => {
    const next = after[index] ?? '';
    if (sealed && !answer.includes(probe)) {
      return answer === next;
    }
    const oldItems = productsOf(answer);
    if (oldItems === undefined || next.includes(probe)) {
      return false;
    }
    return (
      discoveryListing(answer)?.sort === discoveryListing(next)?.sort &&
      keptOrder(discoveryIds(oldItems), next, probe) &&
      statesTotal(next, discoveryIds(productsOf(next) ?? []).length, sealed)
    );
  });

export const runDiscoveryLayering = Effect.fnUntraced(function* runDiscoveryLayering<
  SecondError,
  TenantError,
  PrepareError,
  RebuildError,
  ResealError,
  RollbackError,
  R,
>(
  input: Input,
  controls: Controls<SecondError, TenantError, PrepareError, RebuildError, ResealError, RollbackError, R>,
) {
  const { firstBefore: original, secondAfter: secondOld, secondBefore } = yield* verifyLayering(input, controls);
  // A historical storefront activation of B gives the later rollback a validated source of the same target.
  const prepared = yield* controls.prepareSecond;
  if (!isDeepStrictEqual(yield* observeDiscovery(input.second, secondQuestions), secondOld)) {
    return yield* Effect.fail(failure("B's prepared storefront order changed its answers"));
  }
  yield* Effect.logInfo('D26 scenario G5: activation during a rebuild');
  // G5: B's activation races A's rebuild. A never changes; B is always one whole configuration.
  let firstWithdrawn: readonly string[] = [];
  let secondNew: readonly string[] = [];
  let secondWithdrawn: readonly string[] = [];
  const secondActivation = yield* Ref.make<DiscoveryActivation | null>(null);
  const during = Effect.gen(function* during() {
    if (!isDeepStrictEqual(yield* observeDiscovery(input.first, firstQuestions), original)) {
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
      isDeepStrictEqual(secondNew, secondOld) ||
      !isDeepStrictEqual(yield* relevanceAnswers(secondNew), yield* relevanceAnswers(secondBefore))
    ) {
      return yield* Effect.fail(failure("B's own relevance order is not served after its activation"));
    }
    const firstCurrent = yield* observeDiscovery(input.first, firstQuestions);
    if (!isDeepStrictEqual(firstCurrent, original)) {
      return yield* Effect.fail(failure("B's activation changed an A answer before withdrawal"));
    }
    // Positive control: A's and B's Czech and English listings, Full Search and suggestions name the probe before it is withdrawn.
    if (
      ![firstCurrent[0], firstCurrent[2], ...firstCurrent.slice(5), secondNew[0], ...secondNew.slice(2)].every(
        names(input.probe),
      )
    ) {
      return yield* Effect.fail(failure('probe missing before withdrawal'));
    }
    yield* input.withdraw;
    firstWithdrawn = yield* observeDiscovery(input.first, firstQuestions);
    secondWithdrawn = yield* observeDiscovery(input.second, secondQuestions);
    if (
      !withoutProbe(original, firstWithdrawn, input.probe, false) ||
      !withoutProbe(secondNew, secondWithdrawn, input.probe, false)
    ) {
      return yield* Effect.fail(failure('the withdrawal during the rebuild leaked or changed surviving results'));
    }
    // Nothing reseals while A's successor waits: every later answer is the same live decided one.
    for (let sample = 0; sample < 3; sample += 1) {
      if (!isDeepStrictEqual(yield* observeDiscovery(input.second, secondQuestions), secondWithdrawn)) {
        return yield* Effect.fail(failure('a B answer mixes the old and the new configuration'));
      }
      if (!isDeepStrictEqual(yield* observeDiscovery(input.first, firstQuestions), firstWithdrawn)) {
        return yield* Effect.fail(failure("B's activation changed an A answer during A's rebuild"));
      }
    }
    return yield* Effect.void;
  });
  // A's switch fails once and rolls back: A's previous generation, staged before the withdrawal as its successor was,
  // serves on. It must answer exactly as during the hold, without the withdrawn Product, and leave B untouched.
  const firstRolledBack = Effect.gen(function* firstRolledBack() {
    if (!isDeepStrictEqual(yield* observeDiscovery(input.first, firstQuestions), firstWithdrawn)) {
      return yield* Effect.fail(
        failure("A's rolled back rebuild revived the withdrawn Product or changed an A answer"),
      );
    }
    if (!isDeepStrictEqual(yield* observeDiscovery(input.second, secondQuestions), secondWithdrawn)) {
      return yield* Effect.fail(failure("A's rolled back rebuild changed a B answer"));
    }
    return yield* Effect.void;
  });
  yield* controls.rebuildFirst(Effect.asVoid(during), firstRolledBack);
  if ((yield* Ref.get(secondActivation)) === null) {
    return yield* Effect.fail(failure("B's activation did not complete during A's rebuild"));
  }
  // The rebuild staged before the withdrawal went live: the newer withdrawal must survive the switch.
  if (!withoutProbe(original, yield* observeDiscovery(input.first, firstQuestions), input.probe, false)) {
    return yield* Effect.fail(failure("A's rebuild went live with the withdrawn Product or changed A's answers"));
  }
  if (!withoutProbe(secondNew, yield* observeDiscovery(input.second, secondQuestions), input.probe, false)) {
    return yield* Effect.fail(failure("A's rebuild changed B's answers or revived the withdrawn Product"));
  }
  // Sealed again at the current policy, the indexes themselves no longer hold the Product: totals are exact without it.
  yield* controls.reseal;
  const firstSealed = yield* observeDiscovery(input.first, firstQuestions);
  if (!withoutProbe(original, firstSealed, input.probe, true)) {
    return yield* Effect.fail(failure("A's resealed answers hold the withdrawn Product or differ beyond it"));
  }
  if (!withoutProbe(secondNew, yield* observeDiscovery(input.second, secondQuestions), input.probe, true)) {
    return yield* Effect.fail(failure("B's resealed answers hold the withdrawn Product or differ beyond it"));
  }
  const rolledBack = yield* controls.rollbackSecond(prepared);
  if (rolledBack.revisionId !== prepared.revisionId) {
    return yield* Effect.fail(failure("B's rollback did not activate its historical revision"));
  }
  if (!withoutProbe(secondOld, yield* observeDiscovery(input.second, secondQuestions), input.probe, true)) {
    return yield* Effect.fail(
      failure("B's rollback did not restore its previous answers without the withdrawn Product"),
    );
  }
  if (!isDeepStrictEqual(yield* observeDiscovery(input.first, firstQuestions), firstSealed)) {
    return yield* Effect.fail(failure("B's rollback changed an A answer"));
  }
  return yield* Effect.void;
});
