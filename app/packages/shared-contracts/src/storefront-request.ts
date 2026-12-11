/**
 * Names the one storefront request a delegated exchange belongs to: an identifier the storefront edge generated for
 * that request alone, never a value its client supplied. Shell shares a storefront client's binding read only between
 * exchanges naming the same request.
 */
export const STOREFRONT_REQUEST_HEADER = 'x-ontos-storefront-request';

/**
 * Marks a delegated exchange of the storefront edge that serves a read-only storefront search (product searches,
 * searches, search suggestions). Shell lets such exchanges share a storefront client's binding read across requests
 * for five seconds; every other exchange keeps the per-request share.
 */
export const STOREFRONT_SEARCH_READ_HEADER = 'x-ontos-storefront-search-read';
export const STOREFRONT_SEARCH_READ = 'search';
