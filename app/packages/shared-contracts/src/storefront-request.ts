/**
 * Names the one storefront request a delegated exchange belongs to: an identifier the storefront edge generated for
 * that request alone, never a value its client supplied. Shell shares a storefront client's binding read only between
 * exchanges naming the same request.
 */
export const STOREFRONT_REQUEST_HEADER = 'x-ontos-storefront-request';
