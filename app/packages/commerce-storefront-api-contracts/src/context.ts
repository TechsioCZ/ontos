import { Schema } from 'effect';
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';

import {
  STOREFRONT_APPLICATION_HOSTS,
  StorefrontHostBindingsResponseSchema,
  StorefrontAddressQuerySchema,
  StorefrontAddressResponseSchema,
} from './host-bindings.ts';
import { subjectOperations, subjectTextCodes } from './contents.ts';
import { PRODUCT_LISTING, apiContextTest, composed, publicRead } from './endpoint-facts.ts';
import { storefrontEndpoints } from './annotations.ts';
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
  ...StorefrontAddressQuerySchema.fields,
  language: Schema.optionalKey(StorefrontAddressQuerySchema.fields.language),
  marketId: Schema.optionalKey(marketId),
  sellingLegalEntityId: Schema.optionalKey(sellingLegalEntityId),
  view: Schema.optionalKey(Schema.Literal('routing')),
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
    success: Schema.Union([
      StorefrontContextResponseSchema,
      StorefrontHostBindingsResponseSchema,
      StorefrontAddressResponseSchema,
    ]),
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
          errorCodes: subjectTextCodes,
          ownerOperations: [
            'commerce.customer-context.api.market-bootstrap-resolution',
            STOREFRONT_APPLICATION_HOSTS,
            ...subjectOperations,
            PRODUCT_LISTING,
          ],
          positive: [apiContextTest('ID-09'), composed('identity', 'ID-02', 'ID-03')],
          purpose:
            'By default, the current Market and choices for the authenticated storefront. Use view=routing alone for current hosts and enabled languages. For B2C page resolution include language and either host plus path or target (homepage, product:UUID or content:UUID/useKey/scope). Pass bindingSnapshot to pin routing and alternates=true to request verified translations. A variantId requires exact membership, while hintVariantId is optional guidance.',
        }),
      }),
    ),
);
