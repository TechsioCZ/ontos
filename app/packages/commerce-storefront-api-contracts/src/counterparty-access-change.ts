import { Schema } from 'effect';
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';

import { storefrontEndpoint } from './annotations.ts';
import { counterpartyAccessChange, CUSTOMER_CONTEXT } from './endpoint-facts.ts';
import { StorefrontChannelBoundary } from './channel-boundary.ts';
import {
  StorefrontCounterpartyAccessGrantSchema,
  StorefrontCounterpartyAccessScopeSchema,
  StorefrontGrantableCounterpartyPermissionSchema,
} from './counterparty-access-grant.ts';
import { storefrontProblemSchemas } from './problems.ts';
import { StorefrontRemovedSuccessSchema, storefrontCreatedSuccess } from './request-headers.ts';
import { StorefrontSelectorSchema } from './retail-address.ts';

const StorefrontCounterpartyAccessChangeGrantParamsSchema = Schema.Struct({
  counterpartyId: StorefrontSelectorSchema,
});
const StorefrontCounterpartyAccessChangeRevokeParamsSchema = Schema.Struct({
  counterpartyId: StorefrontSelectorSchema,
  grantId: StorefrontSelectorSchema,
});

/*
 * What a client may state about a grant: whose access, which permission and how far it reaches. The owner references
 * come from the token and the path, a `STOREFRONT` scope means the calling storefront, and the edge states the reason.
 * A revocation names the grant in its path only; the edge states the rest from the owner's own record of that grant.
 */
export const StorefrontCounterpartyAccessChangeGrantRequestSchema = Schema.Struct({
  permission: StorefrontGrantableCounterpartyPermissionSchema,
  principalId: StorefrontSelectorSchema,
  scope: StorefrontCounterpartyAccessScopeSchema,
});
export type StorefrontCounterpartyAccessChangeGrantRequest =
  typeof StorefrontCounterpartyAccessChangeGrantRequestSchema.Type;

/** The public answer: allowlisted fields only, never an owner schema. */
export const StorefrontCounterpartyAccessChangeGrantResponseSchema = Schema.Struct({
  grant: StorefrontCounterpartyAccessGrantSchema,
  outcome: Schema.Literals(['APPLIED', 'ALREADY_ACTIVE', 'CONFLICT']),
});
export type StorefrontCounterpartyAccessChangeGrantResponse =
  typeof StorefrontCounterpartyAccessChangeGrantResponseSchema.Type;

export const CounterpartyAccessChangeChannelApi = HttpApi.make('CounterpartyAccessChangeChannelApi').add(
  HttpApiGroup.make('counterparty-access-change')
    .add(
      HttpApiEndpoint.post('grant', '/storefront/v1/counterparties/:counterpartyId/access-grants', {
        error: storefrontProblemSchemas,
        params: StorefrontCounterpartyAccessChangeGrantParamsSchema,
        payload: StorefrontCounterpartyAccessChangeGrantRequestSchema,
        success: storefrontCreatedSuccess(StorefrontCounterpartyAccessChangeGrantResponseSchema),
      }).annotateMerge(
        storefrontEndpoint(
          counterpartyAccessChange({
            action: 'grant-counterparty-commerce-access',
            permission: `${CUSTOMER_CONTEXT}.counterparty-commerce-access.grant; Counterparty permission counterparty.access.manage for the Counterparty in the stated scope; only customer-delegable permissions`,
            purpose:
              'Grants one permission of the Counterparty to a Principal, Counterparty-wide or for this storefront. A grant already active is answered as it is.',
          }),
        ),
      ),
    )
    .add(
      HttpApiEndpoint.delete('revoke', '/storefront/v1/counterparties/:counterpartyId/access-grants/:grantId', {
        error: storefrontProblemSchemas,
        params: StorefrontCounterpartyAccessChangeRevokeParamsSchema,
        success: StorefrontRemovedSuccessSchema,
      }).annotateMerge(
        storefrontEndpoint(
          counterpartyAccessChange({
            action: 'revoke-counterparty-commerce-access',
            errorCodes: ['CUSTOMER_DATA_NOT_FOUND'],
            permission: `${CUSTOMER_CONTEXT}.counterparty-commerce-access.list and ${CUSTOMER_CONTEXT}.counterparty-commerce-access.revoke; Counterparty permissions counterparty.access.read and counterparty.access.manage for the Counterparty in the grant’s scope; only customer-delegable permissions`,
            purpose:
              'Revokes one grant the Counterparty holds in this storefront. A grant already revoked answers the same. The last access administrator of a Counterparty is protected: revoking that grant is refused as ACTION_PERMISSION_DENIED. A grant this storefront does not list is CUSTOMER_DATA_NOT_FOUND.',
            reads: [`${CUSTOMER_CONTEXT}.api.counterparty-commerce-access-list`],
          }),
        ),
      ),
    )
    .middleware(StorefrontChannelBoundary),
);
