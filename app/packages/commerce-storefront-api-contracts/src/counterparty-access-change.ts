import { Schema } from 'effect';
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';

import { storefrontEndpoint } from './annotations.ts';
import { counterpartyAccessChange, CUSTOMER_CONTEXT } from './endpoint-facts.ts';
import { StorefrontChannelBoundary } from './channel-boundary.ts';
import {
  StorefrontCounterpartyAccessGrantSchema,
  StorefrontCounterpartyAccessScopeSchema,
  StorefrontCounterpartyPermissionSchema,
  StorefrontGrantableCounterpartyPermissionSchema,
} from './counterparty-access-grant.ts';
import { storefrontProblemSchemas } from './problems.ts';
import { StorefrontSelectorSchema } from './retail-address.ts';

const StorefrontCounterpartyAccessChangeGrantParamsSchema = Schema.Struct({
  counterpartyId: StorefrontSelectorSchema,
});
const StorefrontCounterpartyAccessChangeRevokeParamsSchema = Schema.Struct({
  counterpartyId: StorefrontSelectorSchema,
  grantId: StorefrontSelectorSchema,
});

/*
 * What a client may state about an access change: whose access, which permission and how far it reaches. The owner
 * references come from the token and the path, a `STOREFRONT` scope means the calling storefront, and the edge states
 * the reason.
 */
const accessChange = Schema.Struct({
  permission: StorefrontCounterpartyPermissionSchema,
  principalId: StorefrontSelectorSchema,
  scope: StorefrontCounterpartyAccessScopeSchema,
});
export const StorefrontCounterpartyAccessChangeGrantRequestSchema = Schema.Struct({
  ...accessChange.fields,
  permission: StorefrontGrantableCounterpartyPermissionSchema,
});
export const StorefrontCounterpartyAccessChangeRevokeRequestSchema = accessChange;
export type StorefrontCounterpartyAccessChangeRequest = typeof accessChange.Type;

/** The public answers: allowlisted fields only, never an owner schema. */
export const StorefrontCounterpartyAccessChangeGrantResponseSchema = Schema.Struct({
  grant: StorefrontCounterpartyAccessGrantSchema,
  outcome: Schema.Literals(['APPLIED', 'ALREADY_ACTIVE', 'CONFLICT']),
});
export type StorefrontCounterpartyAccessChangeGrantResponse =
  typeof StorefrontCounterpartyAccessChangeGrantResponseSchema.Type;

/**
 * Only `REVOKED` withdrew anything with this request. `SCOPE_MISMATCH` means the stated permission, person or scope is
 * not the named grant's, so no grant is answered.
 */
export const StorefrontCounterpartyAccessChangeRevokeResponseSchema = Schema.Struct({
  grant: Schema.optionalKey(StorefrontCounterpartyAccessGrantSchema),
  outcome: Schema.Literals(['REVOKED', 'ALREADY_REVOKED', 'LAST_ADMIN_PROTECTED', 'SCOPE_MISMATCH']),
});
export type StorefrontCounterpartyAccessChangeRevokeResponse =
  typeof StorefrontCounterpartyAccessChangeRevokeResponseSchema.Type;

export const CounterpartyAccessChangeChannelApi = HttpApi.make('CounterpartyAccessChangeChannelApi').add(
  HttpApiGroup.make('counterparty-access-change')
    .add(
      HttpApiEndpoint.post('grant', '/storefront/v1/counterparties/:counterpartyId/access', {
        error: storefrontProblemSchemas,
        params: StorefrontCounterpartyAccessChangeGrantParamsSchema,
        payload: StorefrontCounterpartyAccessChangeGrantRequestSchema,
        success: StorefrontCounterpartyAccessChangeGrantResponseSchema,
      }).annotateMerge(
        storefrontEndpoint(
          counterpartyAccessChange({
            action: 'grant-counterparty-commerce-access',
            permission: `${CUSTOMER_CONTEXT}.counterparty-commerce-access.grant; Counterparty permission counterparty.access.manage for the Counterparty in the stated scope; only customer-delegable permissions`,
            purpose:
              'Grants one permission of the Counterparty to a Principal, Counterparty-wide or for this storefront.',
          }),
        ),
      ),
    )
    .add(
      HttpApiEndpoint.post('revoke', '/storefront/v1/counterparties/:counterpartyId/access/:grantId/removal', {
        error: storefrontProblemSchemas,
        params: StorefrontCounterpartyAccessChangeRevokeParamsSchema,
        payload: StorefrontCounterpartyAccessChangeRevokeRequestSchema,
        success: StorefrontCounterpartyAccessChangeRevokeResponseSchema,
      }).annotateMerge(
        storefrontEndpoint(
          counterpartyAccessChange({
            action: 'revoke-counterparty-commerce-access',
            permission: `${CUSTOMER_CONTEXT}.counterparty-commerce-access.revoke; Counterparty permission counterparty.access.manage for the Counterparty in the stated scope; only customer-delegable permissions`,
            purpose:
              'Revokes one named grant. The last access administrator of a Counterparty is protected and a mismatched statement revokes nothing; both answer an outcome, not an error.',
          }),
        ),
      ),
    )
    .middleware(StorefrontChannelBoundary),
);
