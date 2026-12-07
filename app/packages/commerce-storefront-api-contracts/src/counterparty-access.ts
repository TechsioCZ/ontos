import { Schema } from 'effect';
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';

import { storefrontEndpoints } from './annotations.ts';
import { counterparty, counterpartyTest, CUSTOMER_CONTEXT, customerRead, PROFILE_READ_ROW } from './endpoint-facts.ts';
import { StorefrontChannelBoundary } from './channel-boundary.ts';
import { StorefrontCounterpartyAccessGrantSchema } from './counterparty-access-grant.ts';
import { storefrontProblemSchemas } from './problems.ts';
import { StorefrontSelectorSchema } from './retail-address.ts';

const StorefrontCounterpartyAccessListParamsSchema = Schema.Struct({ counterpartyId: StorefrontSelectorSchema });

/** The grants the signed-in administrator may see in this storefront: the Counterparty-wide ones and its own. */
export const StorefrontCounterpartyAccessListResponseSchema = Schema.Struct({
  grants: Schema.Array(StorefrontCounterpartyAccessGrantSchema),
});
export type StorefrontCounterpartyAccessListResponse = typeof StorefrontCounterpartyAccessListResponseSchema.Type;

const counterpartyAccessEndpoints = [
  HttpApiEndpoint.get('list', '/storefront/v1/counterparties/:counterpartyId/access-grants', {
    error: storefrontProblemSchemas,
    params: StorefrontCounterpartyAccessListParamsSchema,
    success: StorefrontCounterpartyAccessListResponseSchema,
  }),
] as const;

export const CounterpartyAccessChannelApi = HttpApi.make('CounterpartyAccessChannelApi').add(
  HttpApiGroup.make('counterparty-access')
    .add(...counterpartyAccessEndpoints)
    .middleware(StorefrontChannelBoundary)
    .annotateMerge(
      storefrontEndpoints(counterpartyAccessEndpoints, {
        list: customerRead({
          audience: counterparty,
          ownerOperations: [`${CUSTOMER_CONTEXT}.api.counterparty-commerce-access-list`],
          permission: `${CUSTOMER_CONTEXT}.counterparty-commerce-access.list; Counterparty permission counterparty.access.read for the Counterparty in this storefront`,
          positive: [counterpartyTest('ID-08', PROFILE_READ_ROW)],
          profile: false,
          purpose:
            'The access grants of a Counterparty that hold in this storefront: the Counterparty-wide ones and the storefront’s own, active and revoked.',
        }),
      }),
    ),
);
