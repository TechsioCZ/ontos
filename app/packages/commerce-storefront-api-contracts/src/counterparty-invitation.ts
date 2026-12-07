/**
 * Counterparty access invitations (D21 #326 lifecycle, D22 #1405 delivery) as the storefront changes them.
 *
 * Only revoking a pending invitation is published. Creating one, sending it again and accepting one wait on owner
 * pieces this edge cannot supply:
 * - create and resend: Customer Context relays the inviter's assertion to Party Registry for the invitee's contact
 *   point, and the Shell admits no Commerce customer delegation commerce-customer-context → party-registry (ADR-0035).
 * - acceptance: the raw `claimProof` is redeemed only inside Customer Context's portal enrollment journey; no owner
 *   Action redeems it for a signed-in customer.
 *
 * Rules the edge keeps:
 * - The invitation secret is never answered, logged or returned.
 * - The inviter's authority and the Counterparty come from the token and the path, never from the body.
 * - A revoke is a change of a versioned resource: Idempotency-Key and `If-Match` with the revision the storefront read.
 */
import { Schema } from 'effect';
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';

import { storefrontEndpoints } from './annotations.ts';
import { StorefrontChannelBoundary } from './channel-boundary.ts';
import {
  counterparty,
  COUNTERPARTY_PERMISSION_CATALOG,
  counterpartyTest,
  composed,
  CUSTOMER_CONTEXT,
} from './endpoint-facts.ts';
import type { StorefrontProblemCode } from './error-catalogue.ts';
import { StorefrontCounterpartyAccessScopeSchema } from './counterparty-access-grant.ts';
import { storefrontProblemSchemas } from './problems.ts';
import { StorefrontRemovedSuccessSchema } from './request-headers.ts';
import { StorefrontSelectorSchema } from './retail-address.ts';

const CURRENT_APPLICATION = 'commerce.storefront-registry.api.current-storefront-application';

export const StorefrontCounterpartyInvitationParamsSchema = Schema.Struct({
  counterpartyId: StorefrontSelectorSchema,
  invitationId: StorefrontSelectorSchema,
});
export type StorefrontCounterpartyInvitationParams = typeof StorefrontCounterpartyInvitationParamsSchema.Type;

/** The scope the invitation was made in: Counterparty-wide, or for this storefront. */
export const StorefrontCounterpartyInvitationRevokeQuerySchema = Schema.Struct({
  scope: StorefrontCounterpartyAccessScopeSchema,
});
export type StorefrontCounterpartyInvitationRevokeQuery = typeof StorefrontCounterpartyInvitationRevokeQuerySchema.Type;

const revokeCodes = [
  'ACTION_ALREADY_COMMITTED',
  'ACTION_APPROVAL_REQUIRED',
  'ACTION_AUTHENTICATION_REQUIRED',
  'ACTION_COMMIT_UNCONFIRMED',
  'ACTION_IDEMPOTENCY_CONFLICT',
  'ACTION_IDEMPOTENCY_KEY_REQUIRED',
  'ACTION_INVALID_INPUT',
  'ACTION_PERMISSION_DENIED',
  'ACTION_RATE_LIMITED',
  'ACTION_REVISION_CONFLICT',
  'ACTION_REVISION_REQUIRED',
  'ACTION_SERVICE_UNAVAILABLE',
  'AUTHORIZATION_UNAVAILABLE',
  'CUSTOMER_DATA_NOT_FOUND',
  'CUSTOMER_SESSION_EXPIRED',
  'CUSTOMER_SESSION_INVALID',
  'INTERNAL_ERROR',
  'INVITATION_EXPIRED',
  'INVITATION_NOT_AUTHORIZED',
  'PROFILE_ACCESS_DENIED',
  'REQUEST_INVALID',
  'REQUEST_LIMIT_EXCEEDED',
  'REQUEST_TOO_LARGE',
  'STOREFRONT_AUTHENTICATION_FAILED',
  'STOREFRONT_CHANNEL_FORBIDDEN',
  'STOREFRONT_CONFIGURATION_UNAVAILABLE',
  'STOREFRONT_NOT_CURRENT',
  'STOREFRONT_NOT_PERMITTED',
] as const satisfies readonly StorefrontProblemCode[];

const counterpartyInvitationEndpoints = [
  HttpApiEndpoint.delete('revoke', '/storefront/v1/counterparties/:counterpartyId/invitations/:invitationId', {
    error: storefrontProblemSchemas,
    params: StorefrontCounterpartyInvitationParamsSchema,
    query: StorefrontCounterpartyInvitationRevokeQuerySchema,
    success: StorefrontRemovedSuccessSchema,
  }),
] as const;

export const CounterpartyInvitationChannelApi = HttpApi.make('CounterpartyInvitationChannelApi').add(
  HttpApiGroup.make('counterparty-invitation')
    .add(...counterpartyInvitationEndpoints)
    .middleware(StorefrontChannelBoundary)
    .annotateMerge(
      storefrontEndpoints(counterpartyInvitationEndpoints, {
        revoke: {
          acceptance: {
            negative: [composed('refusals', 'ID-03', 'ID-04', 'RD-08')],
            positive: [counterpartyTest('ACT-06')],
          },
          audience: counterparty,
          errorCodes: revokeCodes,
          ownerIssues: [COUNTERPARTY_PERMISSION_CATALOG],
          ownerOperations: [CURRENT_APPLICATION, `${CUSTOMER_CONTEXT}.revoke-counterparty-access-invitation`],
          permission: `${CUSTOMER_CONTEXT}.revoke-counterparty-access-invitation; Counterparty permission counterparty.access.manage for the Counterparty in the stated scope`,
          purpose:
            'Revokes a pending invitation to the Counterparty, against the revision in `If-Match`. An invitation already revoked answers the same `204`; a claimed or expired one is refused.',
          waitingComponents: [],
        },
      }),
    ),
);
