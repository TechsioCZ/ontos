import type {
  NormalizedHost,
  NormalizedPath,
  StorefrontApplicationIdentity,
  StorefrontRouteTarget,
} from '@app/storefront-url-contracts';
import { Schema } from 'effect';

import {
  applicationKey,
  identityKey,
  qualifiedRouteTargetKey,
  routeTargetFamily,
  routeTargetKey,
} from './target-key.ts';

/** One target's claim on one address of one application, in one language. */
export interface AddressClaim {
  readonly application: StorefrontApplicationIdentity;
  readonly host: NormalizedHost;
  readonly language: string;
  readonly path: NormalizedPath;
  readonly target: StorefrontRouteTarget;
}

/**
 * Why two claims cannot both stand: another family of target (a Product against a Content page), another target of the
 * same family, or the same target in another language. A reserved path is taken by every target.
 */
export const ClaimConflictKindSchema = Schema.Literals(['CROSS_FAMILY', 'LANGUAGE', 'RESERVED_PATH', 'SAME_FAMILY']);
export type ClaimConflictKind = typeof ClaimConflictKindSchema.Type;
type ClaimsConflictKind = Exclude<ClaimConflictKind, 'RESERVED_PATH'>;

/**
 * Every claim that meets on one address. It names no winner: the claims are in a fixed order that says nothing of which
 * came first, and a conflict is a configuration problem for a person to settle, never a choice made here.
 */
export interface ClaimConflict {
  readonly application: StorefrontApplicationIdentity;
  readonly claims: readonly AddressClaim[];
  readonly host: NormalizedHost;
  readonly kind: ClaimConflictKind;
  readonly path: NormalizedPath;
}

export interface ClaimConflictOptions {
  /** Whether the path belongs to the presentation layer (#1570 owns the namespaces). */
  readonly isReserved?: (path: NormalizedPath) => boolean;
}

const locationKey = ({ application, host, path }: AddressClaim) =>
  identityKey([applicationKey(application), host, path]);
const subjectKey = ({ application, language, target }: AddressClaim) =>
  qualifiedRouteTargetKey(application, language, target);

const order = (left: string, right: string): number => {
  if (left < right) {
    return -1;
  }
  return left > right ? 1 : 0;
};

const kindOf = (claims: readonly AddressClaim[]): ClaimsConflictKind => {
  if (new Set(claims.map(({ target }) => routeTargetFamily(target))).size > 1) {
    return 'CROSS_FAMILY';
  }
  return new Set(claims.map(({ target }) => routeTargetKey(target))).size > 1 ? 'SAME_FAMILY' : 'LANGUAGE';
};

/**
 * Whether two claims on the address of one application cannot both stand. The same target in the same language is
 * the one address kept twice, which is no conflict; another application's address space is never in question.
 */
export const claimConflict = (left: AddressClaim, right: AddressClaim): ClaimsConflictKind | undefined =>
  locationKey(left) === locationKey(right) && subjectKey(left) !== subjectKey(right)
    ? kindOf([left, right])
    : undefined;

interface Ordered {
  readonly conflict: ClaimConflict;
  readonly position: string;
}

/** The conflicts among claims, whatever their order. Equal claims are one claim. */
export const findClaimConflicts = (
  claims: readonly AddressClaim[],
  { isReserved }: ClaimConflictOptions = {},
): readonly ClaimConflict[] => {
  const byLocation = new Map<string, Map<string, AddressClaim>>();
  for (const claim of claims) {
    const location = byLocation.get(locationKey(claim)) ?? new Map<string, AddressClaim>();
    location.set(subjectKey(claim), claim);
    byLocation.set(locationKey(claim), location);
  }
  const conflicts: Ordered[] = [];
  for (const [location, claimsHere] of byLocation) {
    const ordered = [...claimsHere.entries()]
      .toSorted(([left], [right]) => order(left, right))
      .map(([, claim]) => claim);
    const [first] = ordered;
    if (first === undefined) {
      continue;
    }
    const where = { application: first.application, claims: ordered, host: first.host, path: first.path };
    if (isReserved?.(first.path) === true) {
      conflicts.push({ conflict: { ...where, kind: 'RESERVED_PATH' }, position: `${location}\u0000a` });
    }
    if (ordered.length > 1) {
      conflicts.push({ conflict: { ...where, kind: kindOf(ordered) }, position: `${location}\u0000b` });
    }
  }
  return conflicts.toSorted((left, right) => order(left.position, right.position)).map(({ conflict }) => conflict);
};
