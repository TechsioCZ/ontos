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
  TargetHintSchema,
  canonicalCatalogRefCheck,
  commerceSearchCatalogTargetKey,
  commerceSearchCatalogTargetTenantIds,
  unambiguousTargetHint,
} from './target-hint.ts';
import type { TargetHint } from './target-hint.ts';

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

/** The only hint the match reasons of one hit can justify. */
export const discoveryTargetHint = (matchReasons: readonly MatchReason[]): TargetHint | undefined =>
  hasUndisclosedMatchWitness(matchReasons)
    ? undefined
    : unambiguousTargetHint({
        currentTargets: currentCodeTargets(matchReasons),
        historicalTargets: historicalCodeTargets(matchReasons),
        memberVariantRefs: memberMatchVariantRefs(matchReasons),
      });

/**
 * One Product, the reasons it matched and at most one hint. The hint is a typed target only: it is
 * not a route, a Selection or a purchase grant, and the route owner checks it again before use.
 */
export const DiscoveryProductHitSchema = Schema.Struct({
  identity: CommerceSearchProductIdentitySchema.mapFields((fields) => ({
    ...fields,
    productRef: fields.productRef.check(canonicalCatalogRefCheck),
  })),
  link: Schema.optionalKey(StorefrontSearchLinkSchema),
  matchReasons: MatchReasonsSchema,
  targetHint: Schema.optionalKey(TargetHintSchema),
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
  Schema.makeFilter(({ matchReasons, targetHint }) => {
    if (targetHint === undefined) {
      return true;
    }
    const justified = discoveryTargetHint(matchReasons);
    return (
      (justified !== undefined &&
        commerceSearchCatalogTargetKey(justified) === commerceSearchCatalogTargetKey(targetHint)) ||
      'A target hint needs one unambiguous Current code target that can be selected and no other matched Variant'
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
