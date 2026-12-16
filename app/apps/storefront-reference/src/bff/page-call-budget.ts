import { STOREFRONT_API_RATE } from '@app/storefront-foundation/d24';
import type { StorefrontDeploymentProfile } from '@app/storefront-foundation/host';
import { homepageAlternateLimit, MAXIMUM_CHECKED_LINKS } from '@app/storefront-foundation/render';

/**
 * The most calls of the Storefront API one page may spend, retries included, whatever a deployment states: a sixth of
 * the API's own window for the whole storefront (300 calls in 5 seconds, shared by every visitor). Startup checks the cost
 * of local Content uses. Live Registry alternates are charged to the individual request.
 */
export const PAGE_CALL_HARD_LIMIT = Math.floor(STOREFRONT_API_RATE.requests / 6);

/**
 * Attempts a page may spend beyond the reads it needs: the reader repeats a read the API itself called worth repeating
 * (at most twice) and renews a revoked token once, so a slow owner costs a page a few calls and not the page itself.
 */
export const RETRY_HEADROOM = 4;

/**
 * The entrypoint reads host bindings on its own budget. Inside the page the visitor can cost two
 * Market reads (choices and selection). A Registry address read already verifies disclosure for
 * an internal link. Rendering a target also needs its disclosure gate and its complete owner facts.
 */
const MARKET_CALLS = 2;
const TARGET_CALLS = 2;
const TEXT_CALLS = 1 + MAXIMUM_CHECKED_LINKS;

/**
 * Both articles and deep-linked products resolve the path, prove its revision and look up a home
 * breadcrumb. The breadcrumb verifies each mandatory homepage use. The revision proof includes all verified alternates. The current target is checked at resolution and at rendering.
 */
const targetPageCalls = (profile: StorefrontDeploymentProfile) =>
  MARKET_CALLS + 3 + profile.contentUses.homepage.length + 2 * TARGET_CALLS;

/** Exact Variant pages add price and availability to the configured Content reads. */
export const fullProductPageCalls = (profile: StorefrontDeploymentProfile): number =>
  targetPageCalls(profile) + 2 + profile.contentUses.product.length * TEXT_CALLS;

/** Path and revision each verify mandatory homepage texts. Each assigned alternate also needs those texts. */
export const fullHomepageCalls = (profile: StorefrontDeploymentProfile): number => {
  const uses = profile.contentUses.homepage.length;
  const alternates = Math.min(Math.max(0, profile.languages.length - 1), homepageAlternateLimit(uses));
  return MARKET_CALLS + 2 + (2 + alternates) * uses + uses * TEXT_CALLS;
};

/** The article itself is included in the target reads. */
export const fullContentPageCalls = (profile: StorefrontDeploymentProfile): number =>
  targetPageCalls(profile) + MAXIMUM_CHECKED_LINKS;

/** The most calls any page of the deployment needs when every read is answered the first time. */
export const fullPageCalls = (profile: StorefrontDeploymentProfile): number =>
  Math.max(fullProductPageCalls(profile), fullHomepageCalls(profile), fullContentPageCalls(profile));

/**
 * Allow retries up to the hard limit. When live alternates make the worst case more expensive,
 * only a request that actually exhausts its budget fails, without serving partial output.
 */
export const pageCallBudget = (profile: StorefrontDeploymentProfile): number =>
  Math.min(PAGE_CALL_HARD_LIMIT, fullPageCalls(profile) + RETRY_HEADROOM);

/** Whether the deployment's fullest page, with the headroom, fits under the hard limit. */
export const pageFitsLimit = (profile: StorefrontDeploymentProfile): boolean =>
  fullPageCalls(profile) + RETRY_HEADROOM <= PAGE_CALL_HARD_LIMIT;
