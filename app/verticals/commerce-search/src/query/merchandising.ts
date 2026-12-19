import { CoreSearchRankAdjustmentSchema } from '@app/core-runtime/search/structured/contracts';
import type { CoreSearchRankAdjustment } from '@app/core-runtime/search/structured/contracts';
import { DateTime, Effect, Schema } from 'effect';

import {
  MAX_MERCHANDISING_ADJUSTMENTS,
  MAX_MERCHANDISING_PINS,
  MerchandisingRejected,
  applicableMerchandisingRules,
} from '../configuration/merchandising/rules.ts';
import type {
  MerchandisingRule,
  MerchandisingTermSelector,
  ValidatedMerchandisingRuleSet,
} from '../configuration/merchandising/rules.ts';
import type { SearchSort } from '../configuration/policy/schema.ts';

type CoreTermSelector = Extract<
  Extract<CoreSearchRankAdjustment, { readonly kind: 'boost' | 'bury' }>['selector'],
  { readonly kind: 'term' }
>;

/** Projection-owned encoding shared with the document builder, never supplied by a storefront request. */
export interface MerchandisingSelectorTerms {
  readonly brandFacet: string;
  readonly categoryFacet: string;
  readonly referenceValue: (ref: MerchandisingTermSelector['ref']) => string;
}
const termSelector = (selector: MerchandisingTermSelector, terms: MerchandisingSelectorTerms): CoreTermSelector => ({
  facet: selector.kind === 'BRAND' ? terms.brandFacet : terms.categoryFacet,
  kind: 'term',
  value: terms.referenceValue(selector.ref),
});
const AdjustmentListSchema = Schema.Array(CoreSearchRankAdjustmentSchema).check(
  Schema.isMaxLength(MAX_MERCHANDISING_ADJUSTMENTS),
);
const adjustmentOf = (
  rule: Exclude<MerchandisingRule, { readonly kind: 'PIN' }>,
  selectorTerms: MerchandisingSelectorTerms,
): typeof CoreSearchRankAdjustmentSchema.Encoded => ({
  amount: rule.amount,
  kind: rule.kind === 'BOOST' ? 'boost' : 'bury',
  selector:
    rule.selector.kind === 'PRODUCT'
      ? { kind: 'resources', resourceIds: [rule.selector.ref.resourceId] }
      : termSelector(rule.selector, selectorTerms),
});

/**
 * Compiles only ranking data: Core applies it to its eligible relation below protected Current
 * codes, before paging. No hit list, membership, count or owner authorization is computed here.
 * Non-relevance sorts bypass all rules, including a tenant's configured non-relevance default.
 * Core fingerprints the actual adjustments, so starts/ends change continuation compatibility.
 * `ruleIds[i]` is the rule `adjustments[i]` was compiled from.
 */
export const rankAdjustments = Effect.fn('CommerceSearch.rankAdjustments')(function* rankAdjustments({
  languageTag,
  now,
  query,
  rules,
  selectorTerms,
  sort,
  tenantId,
}: {
  readonly languageTag: string;
  readonly now: DateTime.Utc;
  readonly query?: string;
  readonly rules: ValidatedMerchandisingRuleSet;
  readonly selectorTerms: MerchandisingSelectorTerms;
  readonly sort: SearchSort;
  readonly tenantId: string;
}) {
  if (sort !== 'RELEVANCE') {
    return yield* Effect.void;
  }
  if (rules.tenantId !== tenantId) {
    return yield* new MerchandisingRejected({ reason: 'TENANT_MISMATCH' });
  }
  const applicable = applicableMerchandisingRules({
    instant: DateTime.toEpochMillis(now),
    languageTag,
    query,
    rules: rules.rules,
  });
  // Stable sort keeps the resolved priority order within each requested position.
  const pins = applicable
    .filter((rule) => rule.kind === 'PIN')
    .toSorted((left, right) => left.position - right.position);
  let previousOrder = -1;
  const pinAdjustments = pins.map((pin, index) => {
    // Leave room for later pins, shifting earlier only if the upper bound requires it.
    const order = Math.min(Math.max(pin.position - 1, previousOrder + 1), MAX_MERCHANDISING_PINS - pins.length + index);
    previousOrder = order;
    return { kind: 'pin', order, resourceId: pin.selector.ref.resourceId };
  });
  const scoreRules = applicable.flatMap((rule) => (rule.kind === 'PIN' ? [] : [rule]));
  const adjustments = yield* Schema.decodeUnknownEffect(AdjustmentListSchema, { onExcessProperty: 'error' })([
    ...pinAdjustments,
    ...scoreRules.map((rule) => adjustmentOf(rule, selectorTerms)),
  ]).pipe(Effect.mapError((cause) => new MerchandisingRejected({ cause, reason: 'INVALID_ADJUSTMENT' })));
  return { adjustments, ruleIds: [...pins, ...scoreRules].map(({ id }) => id) };
});
