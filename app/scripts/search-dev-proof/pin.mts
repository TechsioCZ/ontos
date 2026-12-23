import { Clock, Schema, Duration, Effect, Option } from 'effect';

import {
  StorefrontSearchFacetsSchema,
  StorefrontProductSearchResultsSchema,
  StorefrontSearchSuggestionsSchema,
} from '../../packages/commerce-storefront-api-contracts/src/search.ts';
import type { StorefrontProductSearchResults } from '../../packages/commerce-storefront-api-contracts/src/search.ts';
import { hasCurrentCode, pollPage, questionFor } from './product-hits.mts';
import { STOREFRONT_LOCALE } from './seed.mts';
import { askListing, note, readSettingsBaseline, runSettingsChange, saveLayer, saveRules } from './settings.mts';
import type { TenantSortOwner, Expected, MerchandisingCandidate, SettingsChange, SettingsInput } from './settings.mts';

/*
 * A Pin on DEV (#1770 I7): for one exact question of the Demo storefront, a Pin puts the last Product of the relevance
 * listing first; a Guest sees it first while the other Products keep their places in the same order, and the rollback
 * brings back the original order exactly. The Pin carries the question as its condition, so no other question of the
 * storefront moves meanwhile, and it adds no Product: it only names one the answer already has. The question is the
 * first `--existing-query` whose relevance listing has at least two Products; without one the check is BLOCKED.
 */

const LABEL = 'pin';
const RULE_ID = 'search-dev-proof-pin';
const PROBE_TIMEOUT = Duration.seconds(5);

const relevanceBody = (query: string) => ({ limit: 24, locale: STOREFRONT_LOCALE, query, sort: 'RELEVANCE' });

/** The Product IDs of the live relevance listing of this question, in order; none without strict results. */
const relevanceOrder = (input: SettingsInput, query: string, timeout: Duration.Duration) =>
  askListing(input.read, relevanceBody(query), timeout).pipe(
    Effect.map(Option.map(({ items }) => items.map(({ productId }) => productId))),
  );

/** The first question whose relevance listing has at least two Products, with that order. */
const findPinQuestion = (input: SettingsInput) =>
  Effect.gen(function* probe() {
    for (const query of input.queries) {
      const order = yield* relevanceOrder(input, query, PROBE_TIMEOUT);
      if (Option.isSome(order) && order.value.length >= 2) {
        return Option.some({ order: order.value, query });
      }
    }
    return Option.none<{ readonly order: readonly string[]; readonly query: string }>();
  });

/** One Pin of this Product at the first position, for exactly this question in this language. */
const pinRule = (
  tenantId: string,
  productId: string,
  query: string,
  languageTag: string,
): Extract<MerchandisingCandidate['rules'][number], { kind: 'PIN' }> => ({
  condition: { languageTag, manuallyAuthoredText: query },
  id: RULE_ID,
  kind: 'PIN',
  position: 1,
  priority: 1,
  revision: '1',
  selector: {
    kind: 'PRODUCT',
    ref: { moduleId: 'commerce.catalog', resourceId: productId, resourceType: 'commerce.catalog.product', tenantId },
  },
});

/** The pinned Product first, then every other Product of the original order in that order. */
export const pinnedOrder = (original: readonly string[], pinned: string) => [
  pinned,
  ...original.filter((id) => id !== pinned),
];

const sameOrder = (left: readonly string[], right: readonly string[]) =>
  left.length === right.length && left.every((id, index) => id === right[index]);

/** How the live relevance listing of the question compares with the order it must have. */
const judgeOrder = (seen: Option.Option<readonly string[]>, wanted: readonly string[], pinned: string) => {
  const ids = Option.getOrElse(seen, (): readonly string[] => []);
  return {
    fields: { items: Option.isSome(seen) ? String(ids.length) : 'unanswered', pinnedPosition: ids.indexOf(pinned) + 1 },
    matches: Option.isSome(seen) && sameOrder(ids, wanted),
  };
};

const lastOf = ({ order }: { readonly order: readonly string[] }) => Option.fromNullishOr(order.at(-1));

/** A Pin made on the Demo storefront, observed live, rolled back and verified. */
export const runPinCheck = (input: SettingsInput) =>
  Effect.gen(function* pin() {
    const baseline = yield* readSettingsBaseline(input, LABEL);
    if (Option.isNone(baseline)) {
      return;
    }
    const question = yield* findPinQuestion(input);
    const pinned = question.pipe(Option.flatMap(lastOf));
    if (Option.isNone(question) || Option.isNone(pinned)) {
      yield* note(
        `${LABEL}: pin a Product first`,
        'BLOCKED',
        'an --existing-query whose storefront relevance listing has at least two Products',
        { queries: input.queries.length },
      );
      return;
    }
    const { order, query } = question.value;
    const wanted = { changed: pinnedOrder(order, pinned.value), original: order };
    const observe = (expected: Expected) =>
      Effect.map(relevanceOrder(input, query, input.timeout), (seen) =>
        judgeOrder(seen, wanted[expected], pinned.value),
      );
    const { scope } = baseline.value.view;
    const change: SettingsChange = {
      apply: saveRules(input, [pinRule(scope.tenantId, pinned.value, query, scope.languageTag)]),
      describe: `pins Product ${String(order.length)} of ${String(order.length)} first for one question`,
      observe,
      revert: saveRules(input, []),
    };
    yield* runSettingsChange(input, LABEL, baseline.value, change);
  });

const sameFacets = Schema.toEquivalence(StorefrontSearchFacetsSchema);
const titleSort = 'TITLE_ASC';
const idsOf = (page: StorefrontProductSearchResults) => page.items.map((item) => item.productId);
const rankingListing = (input: SettingsInput, query: string, sort = 'RELEVANCE') =>
  askListing(input.read, { ...relevanceBody(query), facets: true, sort }, input.timeout);

export const judgeRanking = (
  before: StorefrontProductSearchResults,
  seen: StorefrontProductSearchResults,
  wanted: readonly string[],
) => {
  const order = sameOrder(idsOf(seen), wanted);
  const total = seen.total === before.total && seen.nextCursor === undefined;
  const facets =
    before.facets?.state !== 'ready' || (seen.facets !== undefined && sameFacets(before.facets, seen.facets));
  return { fields: { facets, order, total }, matches: order && total && facets && seen.sort === before.sort };
};

const probeRanking = (input: SettingsInput, sku: boolean) =>
  Effect.gen(function* probe() {
    for (const query of input.queries) {
      const before = Option.getOrUndefined(yield* rankingListing(input, query));
      if (!before || before.total !== before.items.length || before.nextCursor !== undefined) {
        continue;
      }
      const [first, ...rest] = before.items;
      const last = rest.at(-1);
      if (
        first &&
        last &&
        hasCurrentCode(first, 'SKU') === sku &&
        !hasCurrentCode(first, 'GTIN') &&
        !rest.some((hit) => hasCurrentCode(hit, 'SKU') || hasCurrentCode(hit, 'GTIN'))
      ) {
        return { before, first: first.productId, last: last.productId, query };
      }
    }
    return null;
  });
type Probe = NonNullable<Effect.Success<ReturnType<typeof probeRanking>>>;
/** A Product a Guest finds for another `--existing-query` that the complete ranking listing does not hold. */
const findOutsider = (input: SettingsInput, probe: Probe) =>
  Effect.gen(function* outsider() {
    const known = new Set(idsOf(probe.before));
    for (const query of input.queries) {
      const page = query === probe.query ? undefined : Option.getOrUndefined(yield* rankingListing(input, query));
      const found = page?.items.find(({ productId }) => !known.has(productId));
      if (found) {
        return found.productId;
      }
    }
    return null;
  });
const rankModes = ['boost', 'bury', 'expiry', 'unmatched', 'sku'] as const;
type RankMode = (typeof rankModes)[number];
const planRanking = (input: SettingsInput, probe: Probe, mode: RankMode, endsAt: number, outsider: string) => {
  const { before, first, last, query } = probe;
  const ids = idsOf(before);
  const pin = pinRule(input.tenantId, mode === 'bury' ? first : last, query, STOREFRONT_LOCALE);
  // The matched Pin shows the rule set is in force; the unmatched one must add nothing, at no position.
  const unmatched = {
    ...pinRule(input.tenantId, outsider, query, STOREFRONT_LOCALE),
    id: `${RULE_ID}-unmatched`,
    position: 2,
  };
  const score = {
    amount: 1_000_000,
    condition: { languageTag: STOREFRONT_LOCALE, manuallyAuthoredText: query },
    id: `${RULE_ID}-${mode}`,
    priority: 1,
    revision: '1',
    selector: pin.selector,
  };
  return {
    boost: { rules: [{ ...score, kind: 'BOOST' as const }], wanted: pinnedOrder(ids, last) },
    bury: { rules: [{ ...score, kind: 'BURY' as const }], wanted: [...ids.slice(1), first] },
    expiry: { rules: [{ ...pin, endsAt }], wanted: pinnedOrder(ids, last) },
    sku: { rules: [pin], wanted: [first, ...pinnedOrder(ids.slice(1), last)] },
    unmatched: { rules: [pin, unmatched], wanted: pinnedOrder(ids, last) },
  }[mode];
};
const verdict = (passes: boolean) => (passes ? ('PASS' as const) : ('FAIL' as const));
const checkPrefix = (input: SettingsInput, query: string, wanted: readonly string[], limit: number) =>
  Effect.gen(function* prefix() {
    const step = 'expiry: suggestions follow the pinned listing';
    if (limit === 0) {
      yield* note(step, 'BLOCKED', 'Product autocomplete enabled with a positive limit');
      return;
    }
    const result = yield* pollPage(
      input.read,
      'suggestions',
      questionFor('suggestions', query),
      ({ hits }) => ({
        fields: { items: hits.length },
        passes: sameOrder(
          hits.map((hit) => hit.productId),
          wanted.slice(0, limit),
        ),
      }),
      'once',
    );
    yield* note(
      step,
      verdict(result.status === 200 && result.passes),
      'HTTP 200 Product suggestions equal the changed prefix',
      result.fields,
    );
  });
const checkExpiry = (
  input: SettingsInput,
  probe: Probe,
  title: StorefrontProductSearchResults | undefined,
  wanted: readonly string[],
  endsAt: number,
  limit: number,
) =>
  Effect.gen(function* expiry() {
    const { before, query } = probe;
    const titleStep = 'expiry: explicit title sort ignores Pin';
    if (
      !title ||
      title.sort !== titleSort ||
      title.total !== before.total ||
      title.items.length !== before.total ||
      title.items[0]?.productId === probe.last
    ) {
      yield* note(titleStep, 'BLOCKED', 'complete TITLE_ASC with the pinned Product not first');
    } else {
      const seen = Option.getOrUndefined(yield* rankingListing(input, query, titleSort));
      yield* note(
        titleStep,
        verdict(seen !== undefined && judgeRanking(title, seen, idsOf(title)).matches),
        'unchanged TITLE_ASC listing',
      );
    }
    yield* checkPrefix(input, query, wanted, limit);
    yield* Effect.sleep(Duration.millis(Math.max(0, endsAt - (yield* Clock.currentTimeMillis))));
    // Search judges expiry on its own clock: asked until the freshness bound, never before endsAt on this one.
    const started = yield* Clock.currentTimeMillis;
    let expired = false;
    for (;;) {
      const seen = Option.getOrUndefined(yield* rankingListing(input, query));
      expired = seen !== undefined && judgeRanking(before, seen, idsOf(before)).matches;
      const elapsedMs = (yield* Clock.currentTimeMillis) - started;
      if (expired || elapsedMs + 1000 >= Duration.toMillis(input.timeout)) {
        break;
      }
      yield* Effect.sleep(Duration.seconds(1));
    }
    yield* note(
      'expiry: Pin expires before rollback',
      verdict(expired),
      'original relevance order, total and facets after endsAt, within the freshness bound',
    );
  });
const runRanking = (input: SettingsInput, probe: Probe, mode: RankMode, outsider: string) =>
  Effect.gen(function* ranking() {
    const baseline = yield* readSettingsBaseline(input, mode);
    if (Option.isNone(baseline)) {
      return;
    }
    const { options } = baseline.value.view;
    const { before, query } = probe;
    const title = mode === 'expiry' ? Option.getOrUndefined(yield* rankingListing(input, query, titleSort)) : undefined;
    const endsAt = (yield* Clock.currentTimeMillis) + 60_000;
    const { rules, wanted } = planRanking(input, probe, mode, endsAt, outsider);
    const observe = (expected: Expected) =>
      Effect.gen(function* observeRank() {
        const seen = Option.getOrUndefined(yield* rankingListing(input, query));
        if (!seen) {
          return { fields: { answered: false }, matches: false };
        }
        const result = judgeRanking(before, seen, expected === 'original' ? idsOf(before) : wanted);
        if (expected === 'changed' && result.matches && mode === 'expiry') {
          yield* checkExpiry(
            input,
            probe,
            title,
            wanted,
            endsAt,
            options.autocompleteEnabled ? options.autocompleteLimits.products : 0,
          );
        }
        return result;
      });
    yield* runSettingsChange(input, mode, baseline.value, {
      apply: saveRules(input, rules),
      describe: `checks ${mode} on the complete relevance order`,
      observe,
      revert: saveRules(input, []),
    });
  });
const defaultListing = (input: SettingsInput, query: string) =>
  askListing(input.read, { facets: true, limit: 24, locale: STOREFRONT_LOCALE, query }, input.timeout).pipe(
    Effect.map(Option.getOrUndefined),
  );
const exerciseDefault = (
  input: SettingsInput,
  probe: Probe,
  title: StorefrontProductSearchResults,
  rollbackSource: string,
) =>
  Effect.gen(function* merchandising() {
    for (const mode of ['boost', 'bury', 'expiry'] as const) {
      const label = `default title ignores ${mode === 'expiry' ? 'Pin' : mode}`;
      const active = yield* readSettingsBaseline(input, label, true);
      if (Option.isNone(active)) {
        break;
      }
      const plan = planRanking(input, probe, mode, 0, '');
      const rules =
        mode === 'expiry' ? [pinRule(input.tenantId, probe.last, probe.query, STOREFRONT_LOCALE)] : plan.rules;
      yield* runSettingsChange(input, label, active.value, {
        apply: saveRules(input, rules),
        describe: 'preserves implicit title order but moves explicit relevance',
        observe: (state) =>
          Effect.gen(function* orders() {
            const implicit = yield* defaultListing(input, probe.query);
            const explicit = Option.getOrUndefined(yield* rankingListing(input, probe.query));
            const unchanged = !!implicit && judgeRanking(title, implicit, idsOf(title)).matches;
            const relevance =
              !!explicit &&
              judgeRanking(probe.before, explicit, state === 'changed' ? plan.wanted : idsOf(probe.before)).matches;
            return { fields: { relevance, unchanged }, matches: unchanged && relevance };
          }),
        revert: saveRules(input, []),
        rollbackSource,
      });
    }
  });
const defaultLabel = 'ranking: configured title default';
const checkDefault = (input: SettingsInput, probe: Probe | null, tenant: TenantSortOwner) =>
  Effect.gen(function* configured() {
    const baseline = yield* readSettingsBaseline(input, defaultLabel);
    if (Option.isNone(baseline)) {
      return;
    }
    const { layer, view } = baseline.value;
    const title =
      probe && view.options.allowedSorts.includes(titleSort)
        ? Option.getOrUndefined(yield* rankingListing(input, probe.query, titleSort))
        : undefined;
    if (
      !probe ||
      !title ||
      title.sort !== titleSort ||
      title.nextCursor !== undefined ||
      title.total !== probe.before.total ||
      title.items.length !== title.total ||
      title.items[0]?.productId === probe.last ||
      title.items.at(-1)?.productId === probe.first ||
      layer.defaultSort !== undefined ||
      view.options.defaultSort !== 'RELEVANCE'
    ) {
      yield* note(
        defaultLabel,
        'BLOCKED',
        'inherited relevance default and complete TITLE_ASC with relevance last not first and relevance first not last',
      );
      return;
    }
    yield* runSettingsChange(input, defaultLabel, baseline.value, {
      afterChange: exerciseDefault(input, probe, title, baseline.value.view.activationId),
      apply: (expectedDraftVersion, step) =>
        tenant.saveOptions(
          {
            expectedDraftVersion,
            options: [{ kind: 'TENANT', options: { defaultSort: titleSort } }],
            target: { kind: 'TENANT' },
          },
          step,
        ),
      describe: 'uses title when sort is omitted',
      observe: (expected) =>
        Effect.gen(function* checkSort() {
          const base = expected === 'original' ? probe.before : title;
          const page = yield* defaultListing(input, probe.query);
          if (!page) {
            return { fields: { answered: false }, matches: false };
          }
          return judgeRanking(base, page, idsOf(base));
        }),
      revert: saveLayer(input, layer),
      tenant,
    });
  });
const missingFor = (mode: RankMode, probed: boolean) => {
  if (mode === 'sku') {
    return '--existing-query matching a current SKU first and a non-code competitor on one complete page';
  }
  return probed
    ? 'another --existing-query finding a Product outside the ranking question'
    : '--existing-query with 2–24 non-code Products, explicit total and no cursor';
};
export const runRankingChecks = (input: SettingsInput, tenant: TenantSortOwner) =>
  Effect.gen(function* rankings() {
    const ordinary = yield* probeRanking(input, false);
    const sku = yield* probeRanking(input, true);
    if (
      !ordinary?.before.facets ||
      ordinary.before.facets.state !== 'ready' ||
      ordinary.before.facets.items.length === 0
    ) {
      yield* note('ranking: facet counts', 'BLOCKED', 'a complete relevance listing with counted facets');
    }
    const outsider = ordinary ? yield* findOutsider(input, ordinary) : null;
    for (const mode of rankModes) {
      const probe = mode === 'sku' ? sku : ordinary;
      yield* probe && (mode !== 'unmatched' || outsider !== null)
        ? runRanking(input, probe, mode, outsider ?? '')
        : note(mode, 'BLOCKED', missingFor(mode, probe !== null));
    }
    yield* checkDefault(input, ordinary, tenant);
  });

const hiddenLabel = 'Guest ignores denied Product Pin';
export const missingHiddenPin = note(
  hiddenLabel,
  'BLOCKED',
  'three matching run Products, one served then hidden by Assortment DENY, two visible with counted facets and Product suggestions',
);
const sameListing = Schema.toEquivalence(StorefrontProductSearchResultsSchema);
const sameSuggestions = Schema.toEquivalence(StorefrontSearchSuggestionsSchema);
const decodeSuggestions = Schema.decodeUnknownOption(Schema.fromJsonString(StorefrontSearchSuggestionsSchema), {
  onExcessProperty: 'error',
});
const hiddenAnswers = (input: SettingsInput, query: string) =>
  Effect.gen(function* guest() {
    const page = Option.getOrUndefined(yield* rankingListing(input, query));
    const answer = yield* input.read('suggestions', questionFor('suggestions', query));
    const suggestions = answer.status === 200 ? Option.getOrUndefined(decodeSuggestions(answer.body)) : undefined;
    return { page, suggestions };
  });
export const runHiddenPin = (input: SettingsInput, query: string, hidden: string, visible: readonly [string, string]) =>
  Effect.gen(function* deniedPin() {
    const { page, suggestions } = yield* hiddenAnswers(input, query);
    const allowed = new Set(visible);
    const listed = new Set(page ? idsOf(page) : []);
    const products = suggestions?.groups.find((group) => group.group === 'PRODUCTS')?.items;
    if (
      !page ||
      page.total !== 2 ||
      page.nextCursor !== undefined ||
      page.items.length !== 2 ||
      !visible.every((id) => listed.has(id)) ||
      visible.includes(hidden) ||
      page.facets?.state !== 'ready' ||
      !page.facets.items.length ||
      !suggestions ||
      !products ||
      products.length === 0 ||
      products.some((item) => !allowed.has(item.productId))
    ) {
      yield* missingHiddenPin;
      return;
    }
    const baseline = yield* readSettingsBaseline(input, hiddenLabel);
    if (Option.isNone(baseline)) {
      return;
    }
    const compare = Effect.gen(function* compare() {
      const seen = yield* hiddenAnswers(input, query);
      const listing = !!seen.page && sameListing(page, seen.page);
      const suggested = !!seen.suggestions && sameSuggestions(suggestions, seen.suggestions);
      return { fields: { listing, suggested }, matches: listing && suggested };
    });
    // Unchanged passes at once, also before Search serves the Pin: so the activated Pin must leave every answer
    // unchanged for the whole freshness bound, and one changed answer fails the check for good.
    let leaked = false;
    const hold = Effect.gen(function* hold() {
      const started = yield* Clock.currentTimeMillis;
      let samples = 0;
      for (;;) {
        samples += 1;
        const seen = yield* compare;
        leaked ||= !seen.matches;
        const elapsedMs = (yield* Clock.currentTimeMillis) - started;
        if (leaked || elapsedMs + 1000 >= Duration.toMillis(input.timeout)) {
          return { fields: { ...seen.fields, samples }, matches: !leaked };
        }
        yield* Effect.sleep(Duration.seconds(1));
      }
    });
    yield* runSettingsChange(input, hiddenLabel, baseline.value, {
      apply: saveRules(input, [pinRule(input.tenantId, hidden, query, STOREFRONT_LOCALE)]),
      describe: 'leaves Guest hits, order, totals, facets and suggestions unchanged',
      observe: (expected) => (expected === 'changed' ? hold : compare),
      revert: saveRules(input, []),
    });
  });
