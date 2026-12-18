import { StorefrontMarketChoicesSchema, StorefrontMarketContextSchema } from '@app/storefront-url-contracts';
import type { StorefrontMarketSelection, StorefrontRequestContext } from '@app/storefront-url-contracts';
import { Context, Effect, Schema } from 'effect';

import { withOptional } from '../optional-key.ts';
import type { OwnerAnswer, OwnerFactsError } from './owner-answer.ts';
import type { OwnerReadRequest } from './owner-read-request.ts';

export const StorefrontMarketAnswerSchema = Schema.Union([
  Schema.Struct({ market: StorefrontMarketContextSchema, status: Schema.Literal('RESOLVED') }),
  /** The Markets this visitor is permitted to choose among. */
  Schema.Struct({ choices: StorefrontMarketChoicesSchema, status: Schema.Literal('SELECTION_REQUIRED') }),
]);
export type StorefrontMarketAnswer = typeof StorefrontMarketAnswerSchema.Type;

export interface MarketFactsQuery extends OwnerReadRequest {
  /** What the visitor chose; the owner decides whether it may be used. */
  readonly selection?: StorefrontMarketSelection;
}

export interface MarketFactsService {
  readonly read: (query: MarketFactsQuery) => Effect.Effect<OwnerAnswer<StorefrontMarketAnswer>, OwnerFactsError>;
}

/** The Market a request is answered for, or the choices a visitor has. Nothing picks one of several. */
export class MarketFacts extends Context.Service<MarketFacts, MarketFactsService>()(
  '@app/storefront-foundation/resolution/market-facts/MarketFacts',
) {}

/**
 * The owner's answer for a request, where a selection the visitor holds that the owner does not offer is no selection:
 * a stale or forged cookie must not lock the visitor out of every page, so the owner is asked once more without it, with
 * the deployment's own stated Market if there is one, and the visitor is offered the choice again (or served that
 * Market). The refused selection is never sent twice and is told to no one. What is still refused after that is the
 * deployment's own Market, and its caller decides what that is.
 */
export const readMarketAnswer = Effect.fn('MarketFacts.readMarketAnswer')(function* readAnswer(
  context: StorefrontRequestContext,
  visitor: StorefrontMarketSelection | undefined,
  configured: StorefrontMarketSelection | undefined,
) {
  const facts = yield* MarketFacts;
  const first = yield* facts.read(withOptional({ context }, 'selection', visitor ?? configured));
  if (visitor === undefined || first.outcome !== 'INVALID_SELECTION') {
    return first;
  }
  yield* Effect.logInfo('A Market the visitor chose is not offered; it is ignored', { reason: 'INVALID_SELECTION' });
  return yield* facts.read(withOptional({ context }, 'selection', configured));
});
