import { Duration, Effect, Option } from 'effect';

import { STOREFRONT_LOCALE } from './seed.mts';
import { askListing, note, readSettingsBaseline, runSettingsChange, saveRules } from './settings.mts';
import type { Expected, MerchandisingCandidate, SettingsChange, SettingsInput } from './settings.mts';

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
): MerchandisingCandidate['rules'][number] => ({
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
