import { Schema } from 'effect';
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';

import { storefrontEndpoint } from './annotations.ts';
import { changeResolution, composed, retail } from './endpoint-facts.ts';
import { StorefrontChannelBoundary } from './channel-boundary.ts';
import {
  StorefrontChangeResolutionResponseSchema,
  storefrontAddressChanges,
  storefrontChangeResolutionRequest,
} from './change-resolution.ts';
import { storefrontProblemSchemas } from './problems.ts';
import { StorefrontSelectorSchema } from './retail-address.ts';

const StorefrontRetailChangeResolutionResolveParamsSchema = Schema.Struct({ profileId: StorefrontSelectorSchema });
/** A change of this Retail profile: its saved addresses and their defaults. */
export const StorefrontRetailChangeResolutionResolveRequestSchema = storefrontChangeResolutionRequest(
  Schema.Union(storefrontAddressChanges),
);
export type StorefrontRetailChangeResolutionResolveRequest =
  typeof StorefrontRetailChangeResolutionResolveRequestSchema.Type;
export const StorefrontRetailChangeResolutionResolveResponseSchema = StorefrontChangeResolutionResponseSchema;

export const RetailChangeResolutionChannelApi = HttpApi.make('RetailChangeResolutionChannelApi').add(
  HttpApiGroup.make('retail-change-resolution')
    .add(
      HttpApiEndpoint.post('resolve', '/storefront/v1/retail-profiles/:profileId/change-resolutions', {
        error: storefrontProblemSchemas,
        params: StorefrontRetailChangeResolutionResolveParamsSchema,
        payload: StorefrontRetailChangeResolutionResolveRequestSchema,
        success: StorefrontRetailChangeResolutionResolveResponseSchema,
      }).annotateMerge(
        storefrontEndpoint(
          changeResolution({ audience: retail, positive: [composed('actions', 'ACT-05')], profile: false }),
        ),
      ),
    )
    .middleware(StorefrontChannelBoundary),
);
