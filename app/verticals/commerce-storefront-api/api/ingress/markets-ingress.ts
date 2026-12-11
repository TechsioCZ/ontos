import { executeMarketBootstrapContextWithAuthorization } from '@app/commerce-customer-context-contracts/market-bootstrap-context/client';
import type {
  MarketBootstrapContextView,
  MarketBootstrapMarket,
} from '@app/commerce-customer-context-contracts/market-bootstrap-context';
import type { StorefrontPurchasingContextView } from '@app/commerce-customer-context-contracts/purchasing-context';
import type { StorefrontChannel, StorefrontProblemCause } from '@app/commerce-storefront-api-contracts';
import type { StorefrontChannelRequestContext } from '@app/commerce-storefront-api-contracts/channel-request';
import type { StorefrontMarket, StorefrontMarketsResponse } from '@app/commerce-storefront-api-contracts/markets';
import { defineTenantModuleEntrypoint } from '@app/core-runtime';
import { HttpApiBuilder, Layer } from '@modern-js/bff-effect/effect-edge';
import { Effect, Option, Result } from 'effect';
import type { HttpServerRequest } from 'effect/http';

import { commerceStorefrontApiApi } from '../../shared/api.ts';
import { callStorefrontOwner, publicRead, storefrontChannelBoundaryLive } from './channel-gateway.ts';
import { STOREFRONT_MARKETS_BUDGET } from './channel-routes.ts';
import { marketBootstrapRequest } from './context-projection.ts';
import { askStorefrontPurchasingContext } from './purchasing-context.ts';

export const marketsChannelEntrypoint = defineTenantModuleEntrypoint({
  access: 'read',
  authorization: { kind: 'authenticated_principal' },
  entrypointKey: 'commerce.storefront-api.api.markets',
  moduleKey: 'commerce.storefront-api',
  role: 'api',
});

const unavailable: StorefrontProblemCause = { code: 'AUTHORIZATION_UNAVAILABLE' };

/** A Current Market of the storefront, without the display currency Customer Context decides for it. */
export type EligibleStorefrontMarket = Omit<StorefrontMarket, 'currencyCode'>;

const projectMarket = (
  sellingLegalEntityId: string,
  { lifecycle, marketCode, marketRef, supportedLocales, validity }: MarketBootstrapMarket,
): Option.Option<EligibleStorefrontMarket> => {
  const [primary] = supportedLocales;
  return primary === undefined
    ? Option.none()
    : Option.some({
        locales: { primary, supported: supportedLocales },
        marketCode,
        marketId: marketRef.resourceId,
        sellingLegalEntityId,
        state: lifecycle,
        validity,
      });
};

/**
 * Each Current Market of the seller once, ordered by its selector, as the Market Catalog's definition states it. An
 * eligible Market the owner states no definition for is an answer the edge cannot verify, never a shorter list.
 */
export const projectMarkets = ({
  eligibleMarketResponse,
}: MarketBootstrapContextView): Result.Result<readonly EligibleStorefrontMarket[], StorefrontProblemCause> => {
  if (eligibleMarketResponse.outcome !== 'ELIGIBLE_MARKET_TUPLES') {
    return Result.fail(unavailable);
  }
  const definitions = new Map(
    (eligibleMarketResponse.markets ?? []).map((market) => [market.marketRef.resourceId, market]),
  );
  const markets = new Map<string, EligibleStorefrontMarket>();
  for (const { marketRef, sellingLegalEntityRef } of eligibleMarketResponse.tuples) {
    const definition = definitions.get(marketRef.resourceId);
    const market =
      definition === undefined ? Option.none() : projectMarket(sellingLegalEntityRef.resourceId, definition);
    if (Option.isNone(market)) {
      return Result.fail(unavailable);
    }
    markets.set(`${sellingLegalEntityRef.resourceId}\u0000${marketRef.resourceId}`, market.value);
  }
  return Result.succeed([...markets.values()].toSorted((left, right) => left.marketId.localeCompare(right.marketId)));
};

/**
 * The Market with the display currency Customer Context issues for a visitor in it. A Market it cannot issue one for
 * now (no Current Purchase Currency, or not selectable) has none.
 */
export const withDisplayCurrency = (
  market: EligibleStorefrontMarket,
  view: StorefrontPurchasingContextView,
): StorefrontMarket => (view.outcome === 'ISSUED' ? { ...market, currencyCode: view.currencyCode } : market);

/** The route has no selector, so nothing of the request reaches the owner call. */
interface UnselectedRequest {
  readonly request: HttpServerRequest.HttpServerRequest;
}

/**
 * Customer Context answers the Market Catalog's eligible Markets of the storefront's seller and Channel now, then the
 * display currency of each, one owner call per Market.
 */
const listMarkets = Effect.fn('MarketsIngress.list')(function* listStorefrontMarkets(
  _request: UnselectedRequest,
  channel: StorefrontChannelRequestContext,
) {
  const request = marketBootstrapRequest({}, channel);
  if (Result.isFailure(request)) {
    return yield* channel.refuse(request.failure);
  }
  const delegation = yield* channel.delegate('commerce-customer-context');
  const view = yield* callStorefrontOwner(
    channel,
    executeMarketBootstrapContextWithAuthorization(request.success, delegation.authorization, channel.correlationId, {
      baseUrl: delegation.apiBaseUrl,
      compositionRevision: delegation.compositionRevision,
    }),
  );
  const eligible = projectMarkets(view);
  if (Result.isFailure(eligible)) {
    return yield* channel.refuse(eligible.failure);
  }
  // More Markets than the route may ask display currencies for is a registration this deployment cannot answer.
  if (eligible.success.length > STOREFRONT_MARKETS_BUDGET) {
    return yield* channel.refuse({ code: 'STOREFRONT_CONFIGURATION_UNAVAILABLE' });
  }
  const markets = yield* Effect.forEach(
    eligible.success,
    (market) =>
      callStorefrontOwner(channel, askStorefrontPurchasingContext(channel, market.marketId)).pipe(
        Effect.map((issued) => withDisplayCurrency(market, issued)),
      ),
    { concurrency: 3 },
  );
  const answer: StorefrontMarketsResponse = { channel: channel.channel satisfies StorefrontChannel, markets };
  return answer;
});

export const marketsChannelIngressLive = HttpApiBuilder.group(commerceStorefrontApiApi, 'markets', (handlers) =>
  handlers.handle('list', publicRead({ channels: ['B2C', 'B2B'], routeKey: 'markets.list' }, listMarkets)),
).pipe(Layer.provide(storefrontChannelBoundaryLive(marketsChannelEntrypoint)));
