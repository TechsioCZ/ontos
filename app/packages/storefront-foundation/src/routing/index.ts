/** Matches request paths to storefront route families. */
export const STOREFRONT_ROUTING_ENTRY = '@app/storefront-foundation/routing' as const;

export { ClaimConflictKindSchema, claimConflict, findClaimConflicts } from './claims.ts';
export type { AddressClaim, ClaimConflict, ClaimConflictKind, ClaimConflictOptions } from './claims.ts';
export { internalLinkTarget } from './internal-link.ts';
export type { InternalLink, InternalLinkOptions, InternalLinkTarget } from './internal-link.ts';
export { resolveRouteTarget } from './resolve-route-target.ts';
export { STOREFRONT_SUPPORTED_CONTENT_SUBJECTS } from './supported-content-subjects.ts';
export { STOREFRONT_SUPPORTED_NAVIGATION } from './supported-navigation.ts';
export {
  canonicalRouteTarget,
  identityKey,
  qualifiedRouteTargetKey,
  routeTargetFamily,
  routeTargetKey,
} from './target-key.ts';
export type {
  CategoryTarget,
  ContentTarget,
  HomepageTarget,
  ProductNavigation,
  ProductTarget,
  RefusedTargetResolution,
  RouteTargetRequest,
  SafeProduct,
  SafeTargetResolution,
  TargetResolution,
  TruthfulProduct,
} from './target-resolution.ts';
