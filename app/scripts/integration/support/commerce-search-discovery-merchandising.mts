import { isDeepStrictEqual } from 'node:util';

import { Effect } from 'effect';

import type { MerchandisingRulesSchema } from '../../../verticals/commerce-search/shared/configuration/merchandising.ts';
import {
  askDiscovery,
  discoveryFullSearch,
  discoveryIds,
  discoveryListing,
} from './commerce-search-discovery-answers.mts';
import type { DiscoveryGuest } from './commerce-search-discovery-answers.mts';
import { discoveryRetiredSynonym } from './commerce-search-discovery-configuration.mts';
import { discoveryAxisSku, discoveryLimitCorpus, discoveryVariantGtin } from './commerce-search-discovery-expected.mts';
import type { DiscoveryActivation } from './commerce-search-discovery-governance.mts';

/**
 * I7 #1770 and I8 #1771 on the first storefront, in Czech, through D24.
 *
 * I7: one Pin, one Boost and one Bury become active together. The relevance listing then starts with the pinned
 * Product, the boosted one follows, the buried one is last; an explicit title sort ignores them; and for an exact
 * SKU and an exact GTIN the exact code match stays first although the Pin names the Product below it.
 * I8: rolling back to the previous activation is a new, validated activation of that historical revision. The
 * previous answers come back exactly, the retired Czech synonym stays retired across both the activation and the
 * rollback, and the history lists both the merchandising activation and the rollback.
 */
const locale = 'cs-CZ';
const listing = { limit: 24, locale, query: discoveryLimitCorpus.query } as const;
const byTitle = { ...listing, sort: 'TITLE_ASC' } as const;
const codes = [discoveryAxisSku, discoveryVariantGtin].map((query) => ({ limit: 24, locale, query }));
const retiredSynonym = { limit: 24, locale, query: discoveryRetiredSynonym.alias } as const;
const failure = (reason: string) => new Error(`D26 merchandising: ${reason}`);

interface Input extends DiscoveryGuest {
  /** A Product every code question finds below its exact code match, and the listing finds too. */
  readonly pinnedProductId: string;
  readonly tenantId: string;
}
interface ActivationHistory {
  readonly activationId: string;
  readonly operation: string;
  readonly previousActivationId?: string;
  readonly revisionId: string;
  readonly sourceActivationId?: string;
}
interface Controls<ActivationError, DiscardError, HistoryError, RollbackError, R> {
  readonly activate: (
    rules: typeof MerchandisingRulesSchema.Encoded,
  ) => Effect.Effect<DiscoveryActivation, ActivationError, R>;
  /**
   * A rollback activates history but leaves the Tenant's one draft as it was. Every later validation requires the
   * draft to equal the active configuration outside its own target, so the draft returns to the rolled-back
   * synonym-add revision, merchandising and lexicon both, leaving later Tenant drafts with no pending storefront
   * change.
   */
  readonly discardDraft: Effect.Effect<unknown, DiscardError, R>;
  readonly history: Effect.Effect<readonly ActivationHistory[], HistoryError, R>;
  /** The storefront's activation before merchandising: the rollback returns to it. */
  readonly previous: DiscoveryActivation;
  readonly rollback: (source: DiscoveryActivation) => Effect.Effect<DiscoveryActivation, RollbackError, R>;
}

const products = 'product-searches';
const observe = Effect.fnUntraced(function* observe(guest: DiscoveryGuest) {
  const relevance = yield* askDiscovery(guest, products, listing);
  const full = yield* askDiscovery(guest, 'searches', listing);
  const title = yield* askDiscovery(guest, products, byTitle);
  const retired = yield* askDiscovery(guest, products, retiredSynonym);
  const retiredListing = discoveryListing(retired);
  if (retiredListing === null || retiredListing.items.length !== 0) {
    return yield* Effect.fail(failure('the retired synonym still matches Products'));
  }
  const exact: string[] = [];
  for (const question of codes) {
    exact.push(yield* askDiscovery(guest, products, question));
  }
  return { exact, full, relevance, retired, title };
});
type Answers = Effect.Success<ReturnType<typeof observe>>;

const ruleFields = (id: string, priority: number) => ({ id, priority, revision: '1' });
const productSelector = (tenantId: string, resourceId: string) =>
  ({
    kind: 'PRODUCT',
    ref: { moduleId: 'commerce.catalog', resourceId, resourceType: 'commerce.catalog.product', tenantId },
  }) as const;

/** The pinned Product sits below an exact code match in each code answer, so the Pin would have to move it. */
const checkBaseline = (input: Input, before: Answers) => {
  const ids = discoveryIds(discoveryListing(before.relevance)?.items ?? []);
  const others = ids.filter((id) => id !== input.pinnedProductId);
  const exactFirst = before.exact.every((answer) => {
    const [code, second] = discoveryListing(answer)?.items ?? [];
    return code?.exactTarget !== undefined && second?.productId === input.pinnedProductId;
  });
  return ids.includes(input.pinnedProductId) && others.length >= 2 && exactFirst ? others : null;
};

const merchandisingProblem = (before: Answers, during: Answers, expected: readonly string[]) => {
  if (!isDeepStrictEqual(discoveryIds(discoveryListing(during.relevance)?.items ?? []), expected)) {
    return 'Pin, Boost and Bury did not order the relevance listing';
  }
  if (!isDeepStrictEqual(discoveryIds(discoveryFullSearch(during.full)?.products.items ?? []), expected)) {
    return 'Full Search does not apply the same merchandising';
  }
  if (during.title !== before.title) {
    return 'merchandising changed an explicit title sort';
  }
  if (during.retired !== before.retired) {
    return 'merchandising changed the answer of a retired synonym';
  }
  return isDeepStrictEqual(during.exact, before.exact) ? null : 'the Pin moved a Product above an exact code match';
};

export const runDiscoveryMerchandising = Effect.fnUntraced(function* runDiscoveryMerchandising<
  ActivationError,
  DiscardError,
  HistoryError,
  RollbackError,
  R,
>(input: Input, controls: Controls<ActivationError, DiscardError, HistoryError, RollbackError, R>) {
  const before = yield* observe(input);
  const others = checkBaseline(input, before);
  const [buried] = others ?? [];
  const boosted = others?.at(-1);
  if (others === null || buried === undefined || boosted === undefined) {
    return yield* Effect.fail(failure('the listing needs the pinned Product and two others; codes an exact first hit'));
  }
  const merchandising = yield* controls.activate([
    {
      ...ruleFields('discovery-pin', 30),
      kind: 'PIN',
      position: 1,
      selector: productSelector(input.tenantId, input.pinnedProductId),
    },
    {
      ...ruleFields('discovery-boost', 20),
      amount: 1_000_000,
      kind: 'BOOST',
      selector: productSelector(input.tenantId, boosted),
    },
    {
      ...ruleFields('discovery-bury', 10),
      amount: 1_000_000,
      kind: 'BURY',
      selector: productSelector(input.tenantId, buried),
    },
  ]);
  const expected = [input.pinnedProductId, boosted, ...others.filter((id) => id !== boosted && id !== buried), buried];
  const problem = merchandisingProblem(before, yield* observe(input), expected);
  if (problem !== null) {
    return yield* Effect.fail(failure(problem));
  }
  const rolledBack = yield* controls.rollback(controls.previous);
  yield* controls.discardDraft;
  if (!isDeepStrictEqual(yield* observe(input), before)) {
    return yield* Effect.fail(failure('the rollback did not restore the previous answers'));
  }
  const history = yield* controls.history;
  const recorded = history.some(
    ({ activationId, operation, revisionId }) =>
      activationId === merchandising.activationId &&
      operation === 'ACTIVATE' &&
      revisionId === merchandising.revisionId,
  );
  const rollback = history.find(({ activationId }) => activationId === rolledBack.activationId);
  if (
    !recorded ||
    rollback?.operation !== 'ROLLBACK' ||
    rollback.sourceActivationId !== controls.previous.activationId ||
    rollback.revisionId !== controls.previous.revisionId ||
    (rollback.previousActivationId !== undefined && rollback.previousActivationId !== merchandising.activationId)
  ) {
    return yield* Effect.fail(failure('the history does not show the activation and its rollback'));
  }
  return { merchandising, rolledBack };
});
