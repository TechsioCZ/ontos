import { decideMarket, MarketSelectionRequiredError, PageRefusedError } from '@app/storefront-foundation/bff';
import type { MarketDecision } from '@app/storefront-foundation/bff';
import type { StorefrontDeploymentProfile } from '@app/storefront-foundation/host';
import { buildPageView, routeRequestOf } from '@app/storefront-foundation/render';
import type { AlternateUnverifiedError, PagePresentation } from '@app/storefront-foundation/render';
import {
  OwnerCapabilityMissingError,
  OwnerIndeterminateError,
  OwnerRateLimitedError,
} from '@app/storefront-foundation/resolution';
import { resolveRouteTarget } from '@app/storefront-foundation/routing';
import type { RouteTargetRequest, SafeTargetResolution } from '@app/storefront-foundation/routing';
import type {
  StorefrontMarketSelection,
  StorefrontPublicOutcome,
  StorefrontRequestContext,
} from '@app/storefront-url-contracts';
import { Effect } from 'effect';
import type { Redacted } from 'effect';

import { hasOwnWords, labelsOf } from '../storefront/labels.ts';
import { homepageReads } from './homepage-reads.ts';

type OkOutcome = Extract<StorefrontPublicOutcome, { readonly outcome: 'OK' }>;

interface PageAsk {
  readonly context: StorefrontRequestContext;
  readonly marketSelection?: StorefrontMarketSelection;
  readonly outcome: OkOutcome;
}

/**
 * The application's own words for the page, in the language of the request. A language it has no words for has no name for
 * the first step of a path, so its pages state no path (an English step in a Slovak page's data would be a wrong fact).
 */
const presentationOf = ({ host, language }: StorefrontRequestContext): PagePresentation => {
  const { page } = labelsOf(language);
  return hasOwnWords(language) ? { homeLabel: page.homeLabel, homeTitle: page.homeTitle } : { homeTitle: host };
};

const changed = (reason: string) => new OwnerIndeterminateError({ ownerCode: 'PAGE_CHANGED', reason });

/** The facts of the target for this request: what the address resolution decided, asked once more with the Market. */
const safeTargetOf = Effect.fn('StorefrontBff.safeTargetOf')(function* safeTarget(
  context: StorefrontRequestContext,
  outcome: OkOutcome,
) {
  const { selection, target } = outcome;
  const request: RouteTargetRequest =
    target.kind === 'PRODUCT' && selection !== undefined
      ? { context, navigation: { kind: 'DEEP_LINK', selection }, target }
      : routeRequestOf({ context }, target);
  const resolved = yield* resolveRouteTarget(request);
  if (resolved.outcome === 'SAFE') {
    return resolved satisfies SafeTargetResolution;
  }
  if (resolved.outcome === 'CAPABILITY_BLOCKED') {
    return yield* new OwnerCapabilityMissingError({
      capability: resolved.capability,
      reason: 'The page needs a read no owner offers',
    });
  }
  return yield* changed(`The target is no page now: ${resolved.outcome}`);
});

/** What the gate answers when the page cannot be built: an outage the next request decides again, or a missing capability. */
const failuresOfPage = {
  AlternateUnverifiedError: ({ language, outcome, retryAfterSeconds }: AlternateUnverifiedError) =>
    outcome === 'RATE_LIMITED'
      ? Effect.fail(
          new OwnerRateLimitedError({
            reason: `The language ${language} of the page was rate limited while it was verified`,
            retryAfterSeconds: retryAfterSeconds ?? 1,
          }),
        )
      : Effect.fail(
          new OwnerIndeterminateError({
            ownerCode: 'ALTERNATE_UNVERIFIED',
            reason: `The language ${language} of the page could not be verified: ${outcome}`,
          }),
        ),
  PageRevisionChangedError: ({ reason }: { readonly reason: string }) =>
    Effect.fail(changed(`The address of the page changed while it was read: ${reason}`)),
  RenderCapabilityMissingError: () =>
    Effect.fail(
      new OwnerCapabilityMissingError({
        capability: 'MEDIA_DELIVERY',
        reason: 'The page needs a render capability no owner offers',
      }),
    ),
} as const;

/**
 * The mandatory reads of every page: the Market the deployment states (or the owner's request to choose one), then the
 * one verified view of the page the address resolution released. The view is made from the resolver's own verified
 * outcome and the facts of the target, after the revision of its address was proven again: nothing of the page is read
 * by the route, so what is rendered is what the gate released.
 */
export const pageReads = (
  profile: StorefrontDeploymentProfile,
  quantity?: string,
  customerSession?: Redacted.Redacted,
) =>
  Effect.fn('StorefrontBff.pageReads')(function* reads(page: PageAsk) {
    const { outcome } = page;
    const presentation = presentationOf(page.context);
    if (outcome.target.kind === 'HOMEPAGE') {
      const { contents, market } = yield* homepageReads(profile)(page);
      const view = yield* buildPageView({
        context: page.context,
        homepageContents: contents,
        outcome,
        presentation,
        profile,
        safe: { family: 'HOMEPAGE', outcome: 'SAFE', target: outcome.target },
      }).pipe(Effect.catchTags(failuresOfPage));
      return { market, page: view };
    }
    // The Market the address resolution read is the request's own: it is not asked of its owner a second time.
    const decision: MarketDecision =
      page.context.market === undefined
        ? yield* decideMarket(profile, page.context, page.marketSelection)
        : { market: page.context.market, outcome: 'RESOLVED' };
    if (decision.outcome === 'SELECTION_REQUIRED') {
      return yield* new MarketSelectionRequiredError({ choices: decision.choices });
    }
    if (decision.outcome === 'REFUSED') {
      return yield* new PageRefusedError({ refusal: decision.refusal });
    }
    const context = { ...page.context, market: decision.market };
    const safe = yield* safeTargetOf(context, outcome);
    const view = yield* buildPageView({
      context,
      customerSession,
      outcome,
      presentation,
      profile,
      quantity,
      safe,
    }).pipe(Effect.catchTags(failuresOfPage));
    return { market: decision.market, page: view };
  });
