import { Schema } from 'effect';

import type { StorefrontDeploymentProfile } from './profile.ts';

/**
 * The address of the B2B product page of the reference application: `/b2b/product/<Product UUID>`. It is a visit-by-id
 * page, not an address the address authority (#2244) decided: `products.b2b-detail` takes the Product's identifier and a
 * locale and states no host, path, routing or homepage fact, so no public product path exists to resolve on a B2B Channel.
 */
export const B2B_PRODUCT_PREFIX = '/b2b/product';

const isProductId = Schema.is(Schema.String.check(Schema.isUUID(), Schema.isLowercased()));

/**
 * What a path is to the B2B product page. `NONE`: not below the prefix, left to the rest of the application.
 * `NOT_SERVED`: below the prefix but no page of this deployment (a Channel that is not B2B, or no exact Product UUID).
 * `SERVED`: the page of this Product.
 */
export type B2bProductRoute =
  | { readonly kind: 'NONE' }
  | { readonly kind: 'NOT_SERVED' }
  | { readonly kind: 'SERVED'; readonly productId: string };

export const b2bProductRouteOf = (
  profile: { readonly d24: Pick<StorefrontDeploymentProfile['d24'], 'channel'> },
  pathname: string,
): B2bProductRoute => {
  if (pathname !== B2B_PRODUCT_PREFIX && !pathname.startsWith(`${B2B_PRODUCT_PREFIX}/`)) {
    return { kind: 'NONE' };
  }
  if (profile.d24.channel !== 'B2B') {
    return { kind: 'NOT_SERVED' };
  }
  const [productId, ...rest] = pathname.slice(B2B_PRODUCT_PREFIX.length + 1).split('/');
  const closed = rest.length === 0 || (rest.length === 1 && rest[0] === '');
  return closed && productId !== undefined && isProductId(productId)
    ? { kind: 'SERVED', productId }
    : { kind: 'NOT_SERVED' };
};
