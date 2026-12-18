import type { StorefrontRequestContext, StorefrontRouteTarget } from '@app/storefront-url-contracts';
import { Match } from 'effect';
import type { Redacted } from 'effect';

import type { RouteTargetRequest } from '../routing/target-resolution.ts';

export interface RouteRequestBase {
  readonly context: StorefrontRequestContext;
  readonly customerSession?: Redacted.Redacted | undefined;
}

/**
 * The request to resolve a target of any family. Only a Product has navigation, and a request is typed by its family, so
 * the family is told here once and every caller builds its request from it.
 */
export const routeRequestOf = (
  { context, customerSession }: RouteRequestBase,
  target: StorefrontRouteTarget,
): RouteTargetRequest => {
  const base = customerSession === undefined ? { context } : { context, customerSession };
  return Match.value(target).pipe(
    Match.discriminatorsExhaustive('kind')({
      CONTENT: (content) => ({ ...base, target: content }),
      HOMEPAGE: (homepage) => ({ ...base, target: homepage }),
      PRODUCT: (product) => ({ ...base, target: product }),
      PRODUCT_CATEGORY: (category) => ({ ...base, target: category }),
    }),
  );
};
