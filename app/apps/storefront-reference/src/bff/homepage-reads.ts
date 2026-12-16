import type { StorefrontDeploymentProfile } from '@app/storefront-foundation/host';
import { ContentFacts } from '@app/storefront-foundation/resolution';
import {
  decideMarket,
  MarketSelectionRequiredError,
  PageRefusedError,
  requireDisclosed,
} from '@app/storefront-foundation/bff';
import type { MarketDecision } from '@app/storefront-foundation/bff';
import type { StorefrontMarketSelection, StorefrontRequestContext } from '@app/storefront-url-contracts';
import { Effect } from 'effect';

/**
 * The mandatory reads of the homepage: the Market the request was resolved for if it has one, else the one the deployment
 * states (or the owner's request to choose one), then
 * every Content use the deployment names for it, each in exactly the scope it states. A use the owner does not disclose
 * refuses the page; nothing stands in for it.
 */
export const homepageReads = (profile: StorefrontDeploymentProfile) =>
  Effect.fn('StorefrontBff.homepageReads')(function* reads(page: {
    readonly context: StorefrontRequestContext;
    readonly marketSelection?: StorefrontMarketSelection;
  }) {
    // The Market of an address the resolution read is not asked of its owner again; the homepage has none, and reads its own.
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
    const content = yield* ContentFacts;
    const contents = yield* Effect.forEach(
      profile.contentUses.homepage,
      ({ scope, useKey }) =>
        content.read({ context, pageUse: { useKey }, scope }).pipe(Effect.flatMap(requireDisclosed)),
      { concurrency: 1 },
    );
    return { contents, market: decision.market };
  });
