import { isTargetOf } from '@app/storefront-url-contracts';
import type { StorefrontApplicationIdentity, StorefrontRouteTarget } from '@app/storefront-url-contracts';
import { Effect, Match } from 'effect';

import type { CategoryFacts } from '../resolution/category-facts.ts';
import type { ContentFacts } from '../resolution/content-facts.ts';
import type { DisclosureGate } from '../resolution/disclosure-gate.ts';
import type { OwnerReadRequest } from '../resolution/owner-read-request.ts';
import type { ProductFacts } from '../resolution/product-facts.ts';
import { masked } from './owner-outcomes.ts';
import { resolveCategory } from './resolve-category.ts';
import { resolveContent } from './resolve-content.ts';
import { resolveProduct } from './resolve-product.ts';
import { canonicalRouteTarget } from './target-key.ts';
import type { RouteTargetRequest, TargetResolution } from './target-resolution.ts';

type Owners = CategoryFacts | ContentFacts | DisclosureGate | ProductFacts;

/**
 * Whether every reference of a target is the application's own Tenant's. A Content scope is not one: it is answered after
 * the gate, so a route bound to another channel or Storefront gives nothing away before it.
 */
const ownsReferences = (application: StorefrontApplicationIdentity, target: StorefrontRouteTarget): boolean =>
  isTargetOf(application, target.kind === 'CONTENT' ? { ...target, scope: { kind: 'TENANT' } } : target);

/** A visitor with no session is never told to sign in: the public mapping has no anonymous FORBIDDEN, so it is masked. */
const withoutAnonymousForbidden = (
  resolution: TargetResolution,
  { customerSession }: RouteTargetRequest,
): TargetResolution =>
  resolution.outcome === 'FORBIDDEN' && customerSession === undefined
    ? { diagnostic: resolution.diagnostic, outcome: 'MASKED' }
    : resolution;

/** What every owner is asked for: the context of the request and the session it has, never one it has not. */
const ownerRequest = ({ context, customerSession }: RouteTargetRequest): OwnerReadRequest =>
  customerSession === undefined ? { context } : { context, customerSession };

/**
 * What the target of an address is for one request: a page that is safe to serve, or the one reason it is not.
 *
 * A target that is not the application's own Tenant's is masked without any owner being asked. For the rest, the
 * disclosure gate answers before anything typed is read or said - another Storefront's or Channel's Content scope is
 * masked only after it - and the facts it releases are the ones this evaluation read. It is total: every failure of an owner is a resolution.
 */
export const resolveRouteTarget = (request: RouteTargetRequest): Effect.Effect<TargetResolution, never, Owners> => {
  const { context } = request;
  const target = canonicalRouteTarget(request.target);
  if (!ownsReferences(context.application, target)) {
    return Effect.succeed(masked);
  }
  const owner = ownerRequest(request);
  const resolved: Effect.Effect<TargetResolution, TargetResolution, Owners> = Match.value(target).pipe(
    Match.discriminatorsExhaustive('kind')({
      CONTENT: (content) => resolveContent(owner, content),
      HOMEPAGE: (homepage) => Effect.succeed({ family: 'HOMEPAGE', outcome: 'SAFE', target: homepage } as const),
      PRODUCT: (product) => resolveProduct(owner, product, request.navigation),
      PRODUCT_CATEGORY: (category) => resolveCategory(owner, category),
    }),
  );
  return resolved.pipe(
    Effect.match({
      onFailure: (error) => withoutAnonymousForbidden(error, request),
      onSuccess: (resolution) => resolution,
    }),
  );
};
