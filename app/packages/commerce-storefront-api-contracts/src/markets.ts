/**
 * The Current Markets of the storefront: every Market its Selling Legal Entity sells in through the storefront's
 * Channel now, with what a storefront needs to offer it: its locales, its display currency, its state and how long the
 * answer holds. Customer Context answers them from the Market Catalog's eligible tuples and Market definitions for the
 * storefront's own registration, as it does for the Market context, and decides each Market's display currency as it
 * does for a display price (ADR-0036, ADR-0039).
 */
import { Schema } from 'effect';
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';

import { storefrontEndpoints } from './annotations.ts';
import { StorefrontChannelBoundary } from './channel-boundary.ts';
import { CUSTOMER_CONTEXT, STOREFRONT_PURCHASING_CONTEXT, edgeTest, publicRead } from './endpoint-facts.ts';
import { StorefrontCurrencyCodeSchema } from './price.ts';
import { storefrontProblemSchemas } from './problems.ts';
import { StorefrontChannelSchema } from './request-headers.ts';

/** Customer Context's Market bootstrap, which carries the Market Catalog's eligible tuples and Markets. */
export const MARKET_BOOTSTRAP_RESOLUTION = `${CUSTOMER_CONTEXT}.api.market-bootstrap-resolution`;

const marketId = Schema.toEncoded(
  Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300)).pipe(Schema.brand('MarketId')),
);
const sellingLegalEntityId = Schema.toEncoded(
  Schema.String.check(Schema.isUUID()).pipe(Schema.brand('SellingLegalEntityId')),
);
const locale = Schema.String.check(Schema.isMinLength(2), Schema.isMaxLength(35));
const instant = Schema.toEncoded(Schema.DateTimeUtcFromString);

/** One Current Market of the storefront's Selling Legal Entity; the selector of `GET /context?marketId=`. */
export const StorefrontMarketSchema = Schema.Struct({
  /**
   * The display currency of the Market for a visitor, decided as for a display price. Absent: no Purchase Currency is
   * Current for the Market now, so nothing can be priced or bought in it yet.
   */
  currencyCode: Schema.optionalKey(StorefrontCurrencyCodeSchema),
  /** The Market's locales, the primary one first. */
  locales: Schema.Struct({ primary: locale, supported: Schema.Array(locale) }),
  marketCode: Schema.String.check(Schema.isMinLength(2), Schema.isMaxLength(64)),
  marketId,
  sellingLegalEntityId,
  /** The Market's lifecycle in the Market Catalog. */
  state: Schema.Literals(['ACTIVE', 'SUSPENDED', 'RETIRED']),
  /** When the Market is the storefront's: `until` is absent while no end is scheduled. */
  validity: Schema.Struct({ from: instant, until: Schema.optionalKey(instant) }),
});
export type StorefrontMarket = typeof StorefrontMarketSchema.Type;

/** The public answer: declare allowlisted fields here, never an owner schema. */
export const StorefrontMarketsResponseSchema = Schema.Struct({
  channel: StorefrontChannelSchema,
  markets: Schema.Array(StorefrontMarketSchema),
});
export type StorefrontMarketsResponse = typeof StorefrontMarketsResponseSchema.Type;

const marketsEndpoints = [
  HttpApiEndpoint.get('list', '/storefront/v1/markets', {
    error: storefrontProblemSchemas,
    success: StorefrontMarketsResponseSchema,
  }),
] as const;

export const MarketsChannelApi = HttpApi.make('MarketsChannelApi').add(
  HttpApiGroup.make('markets')
    .add(...marketsEndpoints)
    .middleware(StorefrontChannelBoundary)
    .annotateMerge(
      storefrontEndpoints(marketsEndpoints, {
        list: publicRead({
          audience: { actors: ['guest'], channels: ['B2C', 'B2B'] },
          errorCodes: [
            'AUTHORIZATION_UNAVAILABLE',
            'INTERNAL_ERROR',
            'ORIGIN_NOT_ALLOWED',
            'OWNER_SERVICE_TIMEOUT',
            'REQUEST_INVALID',
            'REQUEST_LIMIT_EXCEEDED',
            'REQUEST_TOO_LARGE',
            'STOREFRONT_AUTHENTICATION_FAILED',
            'STOREFRONT_CHANNEL_FORBIDDEN',
            'STOREFRONT_CONFIGURATION_UNAVAILABLE',
            'STOREFRONT_NOT_CURRENT',
            'STOREFRONT_NOT_PERMITTED',
          ],
          negative: [edgeTest('storefront-registered-access', 'ID-03', 'RD-08')],
          ownerOperations: [MARKET_BOOTSTRAP_RESOLUTION, STOREFRONT_PURCHASING_CONTEXT],
          positive: [edgeTest('storefront-registered-access', 'ID-09')],
          purpose:
            'The Current Markets of the storefront for its Channel and Selling Legal Entity, each once, ordered by `marketId`, with their locales (primary first), display currency, state and validity. An empty list means the storefront sells in no Market now; `GET /context?marketId=` selects one of them. A Market without `currencyCode` has no Current Purchase Currency yet. Customer Context decides each Market’s currency in its own call, so a storefront of more than 10 Current Markets is answered `503` `STOREFRONT_CONFIGURATION_UNAVAILABLE`.',
        }),
      }),
    ),
);
