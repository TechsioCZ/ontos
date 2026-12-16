/**
 * What a link to a Product may carry, so a consumer asks for no more. An exact Variant link and a Variant hint are the
 * only supported selectors; a Package Option, a quantity or an offer needs an owner contract and application support
 * that nobody has proven, so no link promises one.
 */
export const STOREFRONT_SUPPORTED_NAVIGATION = {
  exactDeepLinks: ['VARIANT'],
  navigationHints: ['VARIANT'],
  unsupported: ['PACKAGE_OPTION', 'QUANTITY', 'OFFER'],
} as const;
