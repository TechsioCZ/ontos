import { CART_BFF_PREFIX } from '../cart/cart-bff-paths.ts';

/** Where the application's own backend answers the B2B product page's one read; the page calls this and no other. */
export const B2B_PRODUCT_BFF_PREFIX = `${CART_BFF_PREFIX}/b2b/products`;

export const b2bProductBffPath = (productId: string): string => `${B2B_PRODUCT_BFF_PREFIX}/${productId}`;
