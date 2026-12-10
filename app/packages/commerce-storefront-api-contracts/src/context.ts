import { Schema } from 'effect';
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';

import { storefrontEndpoints } from './annotations.ts';
import { apiContextTest, composed, publicRead } from './endpoint-facts.ts';
import { StorefrontChannelBoundary } from './channel-boundary.ts';
import { storefrontProblemSchemas } from './problems.ts';

const marketId = Schema.toEncoded(
  Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300)).pipe(Schema.brand('MarketId')),
);
const sellingLegalEntityId = Schema.toEncoded(
  Schema.String.check(Schema.isUUID()).pipe(Schema.brand('SellingLegalEntityId')),
);
const channel = Schema.Literals(['B2C', 'B2B']);

/** A selection the client asks the owners to check: both members or neither. Neither grants anything. */
export const StorefrontContextQuerySchema = Schema.Struct({
  marketId: Schema.optionalKey(marketId),
  sellingLegalEntityId: Schema.optionalKey(sellingLegalEntityId),
});
export type StorefrontContextQuery = typeof StorefrontContextQuerySchema.Type;

const marketChoice = Schema.Struct({ channel, marketId, sellingLegalEntityId });
const selectedMarket = Schema.Struct({
  marketId,
  selectionSource: Schema.Literals(['EXPLICIT', 'BOOTSTRAP_DEFAULT', 'SOLE_ELIGIBLE']),
  sellingLegalEntityId,
});

/** The public answer: declare allowlisted fields here, never an owner schema. */
export const StorefrontContextResponseSchema = Schema.Struct({
  channel,
  choices: Schema.Array(marketChoice),
  market: Schema.optionalKey(selectedMarket),
  status: Schema.Literals(['RESOLVED', 'SELECTION_REQUIRED']),
});
export type StorefrontContextResponse = typeof StorefrontContextResponseSchema.Type;

const contextEndpoints = [
  HttpApiEndpoint.get('read', '/storefront/v1/context', {
    error: storefrontProblemSchemas,
    query: StorefrontContextQuerySchema,
    success: StorefrontContextResponseSchema,
  }),
] as const;

export const ContextChannelApi = HttpApi.make('ContextChannelApi').add(
  HttpApiGroup.make('context')
    .add(...contextEndpoints)
    .middleware(StorefrontChannelBoundary)
    .annotateMerge(
      storefrontEndpoints(contextEndpoints, {
        read: publicRead({
          audience: { actors: ['guest'], channels: ['B2C', 'B2B'] },
          errorCodes: [
            'AUTHORIZATION_UNAVAILABLE',
            'INTERNAL_ERROR',
            'MARKET_UNAVAILABLE_FOR_SELECTION',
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
          ownerOperations: ['commerce.customer-context.api.market-bootstrap-resolution'],
          positive: [apiContextTest('ID-09'), composed('identity', 'ID-02', 'ID-03')],
          purpose: 'The Current Commerce Market context of the storefront for its Channel and Selling Legal Entity.',
        }),
      }),
    ),
);
