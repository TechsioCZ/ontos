import '../d24/server-only.ts';
import { StorefrontMarketChoicesSchema } from '@app/storefront-url-contracts';
import { Schema } from 'effect';

/** The visitor must choose a Market before this page can be answered. */
export class MarketSelectionRequiredError extends Schema.TaggedError<MarketSelectionRequiredError>()(
  'MarketSelectionRequiredError',
  { choices: StorefrontMarketChoicesSchema },
) {}
