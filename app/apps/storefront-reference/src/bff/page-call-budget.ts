import { STOREFRONT_API_RATE } from '@app/storefront-foundation/d24';
import type { StorefrontDeploymentProfile } from '@app/storefront-foundation/host';
import { homepageAlternateLimit } from '@app/storefront-foundation/render';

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

/** A page includes canonical and alternate links. A scoped text includes its own destinations. */
const MARKET_CALLS = 2;
const TARGET_CALLS = 2;
const targetPageCalls = MARKET_CALLS + 1 + 2 * TARGET_CALLS;

export const fullProductPageCalls = (profile: StorefrontDeploymentProfile): number =>
  targetPageCalls + 2 + profile.contentUses.product.length;

/** Path and revision each verify mandatory homepage texts. Each assigned alternate also needs those texts. */
export const fullHomepageCalls = (profile: StorefrontDeploymentProfile): number => {
  const uses = profile.contentUses.homepage.length;
  const alternates = Math.min(Math.max(0, profile.languages.length - 1), homepageAlternateLimit(uses));
  return MARKET_CALLS + 1 + (3 + alternates) * uses;
};

/** The article itself is included in the target reads. */
export const fullContentPageCalls = (): number => targetPageCalls;

/** The most calls any page of the deployment needs when every read is answered the first time. */
export const fullPageCalls = (profile: StorefrontDeploymentProfile): number =>
  Math.max(fullProductPageCalls(profile), fullHomepageCalls(profile), fullContentPageCalls());

/**
 * Allow retries up to the hard limit. When live alternates make the worst case more expensive,
 * only a request that actually exhausts its budget fails, without serving partial output.
 */
export const pageCallBudget = (profile: StorefrontDeploymentProfile): number =>
  Math.min(PAGE_CALL_HARD_LIMIT, fullPageCalls(profile) + RETRY_HEADROOM);

/** Whether the deployment's fullest page, with the headroom, fits under the hard limit. */
export const pageFitsLimit = (profile: StorefrontDeploymentProfile): boolean =>
  fullPageCalls(profile) + RETRY_HEADROOM <= PAGE_CALL_HARD_LIMIT;
