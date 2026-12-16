import { Effect, Layer } from 'effect';

/**
 * What an operator reads at start: this deployment gives no Search consumer key or no Shell address, so no address lookup
 * is installed and every Product, Category and Content hit of a storefront read answers
 * `link: {state: 'unavailable', reason: 'TEMPORARILY_UNAVAILABLE'}`. It is the safe state, not a working one. It names
 * the variables, never their values.
 */
export const STOREFRONT_LINK_LOOKUP_NOT_CONFIGURED =
  'storefront-link-lookup-not-configured: ONTOS_SEARCH_ADDRESS_CONSUMER_CREDENTIALS and ONTOS_SHELL_GATEWAY_BASE_URL give no usable Search consumer, so every Product, Category and Content hit answers a temporarily unavailable link';

export const StorefrontLinkLookupDiagnosticLive = Layer.effectDiscard(
  Effect.logWarning(STOREFRONT_LINK_LOOKUP_NOT_CONFIGURED),
);
