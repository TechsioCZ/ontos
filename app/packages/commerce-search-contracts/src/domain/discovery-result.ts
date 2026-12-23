import { representationResourceKey } from '@app/core-runtime/search/representations/contracts';
import { Match, Schema } from 'effect';

import { CommerceSearchProductIdentitySchema } from './identity.ts';
import { StorefrontSearchLinkSchema } from './storefront-link.ts';
import type { CommerceSearchResultIdentity } from './identity.ts';
import {
  MatchReasonsSchema,
  currentCodeTargets,
  hasUndisclosedMatchWitness,
  historicalCodeTargets,
  memberMatchVariantRefs,
} from './match-reasons.ts';
import type { MatchReason } from './match-reasons.ts';
import {
  ExactTargetSchema,
  canonicalCatalogRefCheck,
  commerceSearchCatalogTargetKey,
  commerceSearchCatalogTargetTenantIds,
  unambiguousExactTarget,
} from './target-hint.ts';
import type { ExactTarget } from './target-hint.ts';

/** Stable equality of a result is its owner identity, never a title, a code, a slug or a rank. */
export const commerceSearchIdentityKey = (identity: CommerceSearchResultIdentity): string =>
  Match.value(identity).pipe(
    Match.discriminatorsExhaustive('kind')({
      category: ({ categoryRef, kind }) => `${kind}:${representationResourceKey(categoryRef)}`,
      content: ({ contentRef, kind, representationId }) =>
        `${kind}:${representationResourceKey(contentRef)}:${representationId}`,
      product: ({ kind, productRef }) => `${kind}:${representationResourceKey(productRef)}`,
    }),
  );

/** The only choice these reasons can justify. Undisclosed evidence can still prevent its release. */
export const discoveryExactTarget = (matchReasons: readonly MatchReason[]): ExactTarget | undefined =>
  hasUndisclosedMatchWitness(matchReasons)
    ? undefined
    : unambiguousExactTarget({
        currentTargets: currentCodeTargets(matchReasons),
        historicalTargets: historicalCodeTargets(matchReasons),
        memberVariantRefs: memberMatchVariantRefs(matchReasons),
      });

/**
 * Absence requests the Product alone. When present, the route owner must preserve the exact
 * choice or decline navigation, not substitute a Product or apply a best-effort hint. This
 * identifies a target, not a URL, a Catalog Selection or permission to purchase.
 */
export const DiscoveryProductHitSchema = Schema.Struct({
  exactTarget: Schema.optionalKey(ExactTargetSchema),
  identity: CommerceSearchProductIdentitySchema.mapFields((fields) => ({
    ...fields,
    productRef: fields.productRef.check(canonicalCatalogRefCheck),
  })),
  link: Schema.optionalKey(StorefrontSearchLinkSchema),
  matchReasons: MatchReasonsSchema,
  title: Schema.String.check(Schema.isMinLength(1), Schema.isTrimmed()),
}).check(
  Schema.makeFilter(
    ({ identity, matchReasons }) =>
      [
        ...[...currentCodeTargets(matchReasons), ...historicalCodeTargets(matchReasons)].flatMap(
          commerceSearchCatalogTargetTenantIds,
        ),
        ...memberMatchVariantRefs(matchReasons).map(({ tenantId }) => tenantId),
      ].every((tenantId) => tenantId === identity.productRef.tenantId) ||
      'Every matched Catalog target must belong to the Tenant of the Product',
  ),
  Schema.makeFilter(({ exactTarget, matchReasons }) => {
    if (exactTarget === undefined) {
      return true;
    }
    const justified = discoveryExactTarget(matchReasons);
    return (
      (justified !== undefined &&
        commerceSearchCatalogTargetKey(justified) === commerceSearchCatalogTargetKey(exactTarget)) ||
      'An exact target must be the one selectable Current code match with no competing Variant'
    );
  }),
);
export type DiscoveryProductHit = typeof DiscoveryProductHitSchema.Type;

/** One Product appears once, however many of its Variants, packages or fields matched. */
export const DiscoveryProductHitsSchema = Schema.Array(DiscoveryProductHitSchema).check(
  Schema.makeFilter(
    (hits) =>
      new Set(hits.map(({ identity }) => identity.productRef.tenantId)).size <= 1 ||
      'Every Product hit must belong to one Tenant',
  ),
  Schema.makeFilter((hits) => {
    const keys = hits.map(({ identity }) => commerceSearchIdentityKey(identity));
    return new Set(keys).size === keys.length || 'A Product may appear only once';
  }),
);
export type DiscoveryProductHits = typeof DiscoveryProductHitsSchema.Type;
