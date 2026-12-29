import { Schema } from 'effect';
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';

import { storefrontEndpoints } from './annotations.ts';
import {
  apiContextTest,
  composed,
  COUNTERPARTY_PERMISSION_CATALOG,
  counterpartyTest,
  CUSTOMER_CONTEXT,
  customerRead,
  PROFILE_READ_ROW,
  RETAIL_PORTAL_PROFILE_BINDING,
} from './endpoint-facts.ts';
import { StorefrontChannelBoundary } from './channel-boundary.ts';
import { StorefrontHeldCounterpartyPermissionSchema } from './counterparty-access-grant.ts';
import { storefrontProblemSchemas } from './problems.ts';
import { StorefrontSelectorSchema } from './retail-address.ts';

const profileState = Schema.Literals(['ACTIVE', 'SUSPENDED', 'ARCHIVED']);

/**
 * The signed-in customer’s own subjects in the company of the storefront token. On `B2C`: the selectors of the
 * `retail-profiles/{profileId}` routes. On `B2B`: the Counterparties the customer may act for, the selectors of the
 * `counterparties/{counterpartyId}` routes, with exactly the customer’s own permissions. None is chosen for the
 * storefront, and a listed subject grants nothing.
 */
export const StorefrontMeReadResponseSchema = Schema.Union([
  Schema.Struct({
    retailProfiles: Schema.Array(
      Schema.Struct({
        profileId: StorefrontSelectorSchema,
        state: profileState,
      }),
    ),
  }),
  Schema.Struct({
    counterparties: Schema.Array(
      Schema.Struct({
        counterpartyId: StorefrontSelectorSchema,
        permissions: Schema.Array(StorefrontHeldCounterpartyPermissionSchema),
        profileId: StorefrontSelectorSchema,
        /** Stated only to a customer holding `counterparty.profile.read`. */
        state: Schema.optionalKey(profileState),
      }),
    ),
  }),
]);
export type StorefrontMeReadResponse = typeof StorefrontMeReadResponseSchema.Type;

const meEndpoints = [
  HttpApiEndpoint.get('read', '/storefront/v1/me', {
    error: storefrontProblemSchemas,
    success: StorefrontMeReadResponseSchema,
  }),
] as const;

export const MeChannelApi = HttpApi.make('MeChannelApi').add(
  HttpApiGroup.make('me')
    .add(...meEndpoints)
    .middleware(StorefrontChannelBoundary)
    .annotateMerge(
      storefrontEndpoints(meEndpoints, {
        read: customerRead({
          audience: { actors: ['retail', 'b2b'], channels: ['B2C', 'B2B'] },
          ownerIssues: [RETAIL_PORTAL_PROFILE_BINDING, COUNTERPARTY_PERMISSION_CATALOG],
          ownerOperations: [
            `${CUSTOMER_CONTEXT}.api.portal-access-subjects`,
            `${CUSTOMER_CONTEXT}.api.portal-counterparty-subjects`,
          ],
          permission: `B2C: ${CUSTOMER_CONTEXT}.portal-access-subjects.read; a profile is listed only with the customer’s own Active binding and Retail grant retail.profile.read on it. B2B: ${CUSTOMER_CONTEXT}.portal-counterparty-subjects.read; a Counterparty is listed only with the customer’s own Active Counterparty Commerce Access grant for it, Counterparty-wide or for this storefront`,
          positive: [
            apiContextTest('ID-04', PROFILE_READ_ROW),
            counterpartyTest('ID-08'),
            composed('permission-context', 'ID-07'),
          ],
          profile: false,
          purpose:
            'The subjects the signed-in customer may currently use in the Selling Legal Entity of the token: Retail profiles on B2C, Counterparties with the customer’s own permissions on B2B. One owner read per request, chosen by the Channel. An empty list is a customer admitted to the company with no such subject; no Party or binding fact is published.',
        }),
      }),
    ),
);
