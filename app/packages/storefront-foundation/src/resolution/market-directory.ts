import { Context } from 'effect';
import type { Effect } from 'effect';

import type { OwnerAnswer, OwnerFactsError } from './owner-answer.ts';
import type { OwnerReadRequest } from './owner-read-request.ts';

/** What the storefront's own directory states of one of its Markets, as far as a visitor's choice is labelled with it. */
export interface StorefrontMarketListing {
  readonly currencyCode?: string;
  readonly marketCode: string;
  readonly marketId: string;
  readonly sellingLegalEntityId: string;
}

export interface MarketDirectoryService {
  /** The storefront's current Markets. It chooses none, and states nothing of which a visitor may use. */
  readonly list: (
    query: OwnerReadRequest,
  ) => Effect.Effect<OwnerAnswer<readonly StorefrontMarketListing[]>, OwnerFactsError>;
}

export class MarketDirectory extends Context.Service<MarketDirectory, MarketDirectoryService>()(
  '@app/storefront-foundation/resolution/market-directory/MarketDirectory',
) {}
