import { Schema } from 'effect';
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';

import { storefrontEndpoint } from './annotations.ts';
import { changeResolution, counterparty, counterpartyTest } from './endpoint-facts.ts';
import { StorefrontChannelBoundary } from './channel-boundary.ts';
import {
  StorefrontChangeResolutionResponseSchema,
  storefrontAddressChanges,
  storefrontChangeResolutionRequest,
} from './change-resolution.ts';
import {
  StorefrontCounterpartyAccessChangeGrantRequestSchema,
  StorefrontCounterpartyAccessChangeRevokeRequestSchema,
} from './counterparty-access-change.ts';
import { storefrontProblemSchemas } from './problems.ts';
import { StorefrontSelectorSchema } from './retail-address.ts';

const StorefrontCounterpartyChangeResolutionProfileParamsSchema = Schema.Struct({
  counterpartyId: StorefrontSelectorSchema,
  profileId: StorefrontSelectorSchema,
});
/** A change of the shared address book of this Counterparty profile. */
export const StorefrontCounterpartyChangeResolutionProfileRequestSchema = storefrontChangeResolutionRequest(
  Schema.Union(storefrontAddressChanges),
);
export type StorefrontCounterpartyChangeResolutionProfileRequest =
  typeof StorefrontCounterpartyChangeResolutionProfileRequestSchema.Type;
export const StorefrontCounterpartyChangeResolutionProfileResponseSchema = StorefrontChangeResolutionResponseSchema;

const StorefrontCounterpartyChangeResolutionAccessParamsSchema = Schema.Struct({
  counterpartyId: StorefrontSelectorSchema,
});
/** A grant or revocation of access to this Counterparty. */
export const StorefrontCounterpartyChangeResolutionAccessRequestSchema = storefrontChangeResolutionRequest(
  Schema.Union([
    Schema.Struct({
      operation: Schema.Literal('grant'),
      request: StorefrontCounterpartyAccessChangeGrantRequestSchema,
    }),
    Schema.Struct({
      grantId: StorefrontSelectorSchema,
      operation: Schema.Literal('revoke'),
      request: StorefrontCounterpartyAccessChangeRevokeRequestSchema,
    }),
  ]),
);
export type StorefrontCounterpartyChangeResolutionAccessRequest =
  typeof StorefrontCounterpartyChangeResolutionAccessRequestSchema.Type;
export const StorefrontCounterpartyChangeResolutionAccessResponseSchema = StorefrontChangeResolutionResponseSchema;

export const CounterpartyChangeResolutionChannelApi = HttpApi.make('CounterpartyChangeResolutionChannelApi').add(
  HttpApiGroup.make('counterparty-change-resolution')
    .add(
      HttpApiEndpoint.post(
        'profile',
        '/storefront/v1/counterparties/:counterpartyId/profiles/:profileId/change-resolutions',
        {
          error: storefrontProblemSchemas,
          params: StorefrontCounterpartyChangeResolutionProfileParamsSchema,
          payload: StorefrontCounterpartyChangeResolutionProfileRequestSchema,
          success: StorefrontCounterpartyChangeResolutionProfileResponseSchema,
        },
      ).annotateMerge(
        storefrontEndpoint(
          changeResolution({ audience: counterparty, positive: [counterpartyTest('ACT-05')], profile: true }),
        ),
      ),
    )
    .add(
      HttpApiEndpoint.post('access', '/storefront/v1/counterparties/:counterpartyId/access/change-resolutions', {
        error: storefrontProblemSchemas,
        params: StorefrontCounterpartyChangeResolutionAccessParamsSchema,
        payload: StorefrontCounterpartyChangeResolutionAccessRequestSchema,
        success: StorefrontCounterpartyChangeResolutionAccessResponseSchema,
      }).annotateMerge(
        storefrontEndpoint(
          changeResolution({ audience: counterparty, positive: [counterpartyTest('ACT-05')], profile: false }),
        ),
      ),
    )
    .middleware(StorefrontChannelBoundary),
);
