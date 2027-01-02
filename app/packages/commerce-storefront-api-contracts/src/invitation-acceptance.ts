/**
 * Accepting a Counterparty access invitation as the signed-in customer it was sent to (product owner, 8 December 2026).
 *
 * The storefront's claim page reads the invitation, the proof reference and the secret from the link the invitation
 * message carried (`{invitationId}` in the path, `{proofReference}` and `{proof}` in the fragment) and sends them here
 * once its customer is signed in. The route is not under `/counterparties/{id}`: the person has no Counterparty access
 * until this succeeds. A Retail-only customer may accept; the Retail profile stays as it is.
 *
 * Rules the edge keeps:
 * - The secret is never answered, logged or stored, and no refusal names it.
 * - Every invitation the secret does not open, of any kind, is one `404` INVITATION_NOT_FOUND. Only the holder of the
 *   secret learns that the invitation expired, that the customer has no verified email address (`403`
 *   INVITATION_EMAIL_UNVERIFIED), or that it was sent to another address than the customer's own verified one (`403`
 *   INVITATION_RECIPIENT_MISMATCH).
 * - A signed-in person with no portal role in the inviting company yet may accept: the edge asks Shell for a customer
 *   credential restricted to this one owner operation (ADR-0034 amendment of 8 December 2026).
 * - Idempotency-Key is required. Accepting again with the same secret answers the same acceptance; only the same
 *   request again under its Idempotency-Key is marked `Idempotent-Replayed`.
 */
import { Schema } from 'effect';
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';

import { storefrontEndpoints } from './annotations.ts';
import { StorefrontChannelBoundary } from './channel-boundary.ts';
import {
  StorefrontCounterpartyAccessScopeSchema,
  StorefrontCounterpartyPermissionSchema,
} from './counterparty-access-grant.ts';
import { composed, counterparty, COUNTERPARTY_PERMISSION_CATALOG, CUSTOMER_CONTEXT } from './endpoint-facts.ts';
import type { StorefrontProblemCode } from './error-catalogue.ts';
import { storefrontProblemSchemas } from './problems.ts';
import { storefrontChangedSuccess } from './request-headers.ts';
import { StorefrontSelectorSchema } from './retail-address.ts';

const CURRENT_APPLICATION = 'commerce.storefront-registry.api.current-storefront-application';

export const StorefrontInvitationAcceptanceParamsSchema = Schema.Struct({ invitationId: StorefrontSelectorSchema });
export type StorefrontInvitationAcceptanceParams = typeof StorefrontInvitationAcceptanceParamsSchema.Type;

/** What the claim link carried besides the invitation. Both values are opaque to the storefront. */
export const StorefrontInvitationAcceptanceRequestSchema = Schema.Struct({
  claimProof: Schema.String.check(Schema.isTrimmed(), Schema.isMinLength(16), Schema.isMaxLength(200)),
  proofReference: Schema.String.check(Schema.isTrimmed(), Schema.isMinLength(1), Schema.isMaxLength(200)),
});
export type StorefrontInvitationAcceptanceRequest = typeof StorefrontInvitationAcceptanceRequestSchema.Type;

/** The Counterparty the customer now has access to, and the Permissions the invitation granted, never the secret. */
export const StorefrontInvitationAcceptanceResponseSchema = Schema.Struct({
  counterpartyId: StorefrontSelectorSchema,
  invitationId: StorefrontSelectorSchema,
  permissions: Schema.Array(StorefrontCounterpartyPermissionSchema),
  scope: StorefrontCounterpartyAccessScopeSchema,
});
export type StorefrontInvitationAcceptanceResponse = typeof StorefrontInvitationAcceptanceResponseSchema.Type;

const acceptCodes = [
  'ACTION_ALREADY_COMMITTED',
  'ACTION_AUTHENTICATION_REQUIRED',
  'ACTION_COMMIT_UNCONFIRMED',
  'ACTION_IDEMPOTENCY_CONFLICT',
  'ACTION_IDEMPOTENCY_KEY_REQUIRED',
  'ACTION_INVALID_INPUT',
  'ACTION_PERMISSION_DENIED',
  'ACTION_RATE_LIMITED',
  'ACTION_REVISION_CONFLICT',
  'ACTION_SERVICE_UNAVAILABLE',
  'AUTHORIZATION_UNAVAILABLE',
  'CUSTOMER_SESSION_EXPIRED',
  'CUSTOMER_SESSION_INVALID',
  'INTERNAL_ERROR',
  'INVITATION_EMAIL_UNVERIFIED',
  'INVITATION_EXPIRED',
  'INVITATION_NOT_AUTHORIZED',
  'INVITATION_NOT_FOUND',
  'INVITATION_RECIPIENT_MISMATCH',
  'ORIGIN_NOT_ALLOWED',
  'REQUEST_INVALID',
  'REQUEST_LIMIT_EXCEEDED',
  'REQUEST_TOO_LARGE',
  'STOREFRONT_AUTHENTICATION_FAILED',
  'STOREFRONT_CHANNEL_FORBIDDEN',
  'STOREFRONT_CONFIGURATION_UNAVAILABLE',
  'STOREFRONT_NOT_CURRENT',
  'STOREFRONT_NOT_PERMITTED',
] as const satisfies readonly StorefrontProblemCode[];

const invitationAcceptanceEndpoints = [
  HttpApiEndpoint.put('accept', '/storefront/v1/invitations/:invitationId/acceptance', {
    error: storefrontProblemSchemas,
    params: StorefrontInvitationAcceptanceParamsSchema,
    payload: StorefrontInvitationAcceptanceRequestSchema,
    success: storefrontChangedSuccess(StorefrontInvitationAcceptanceResponseSchema),
  }),
] as const;

export const InvitationAcceptanceChannelApi = HttpApi.make('InvitationAcceptanceChannelApi').add(
  HttpApiGroup.make('invitation-acceptance')
    .add(...invitationAcceptanceEndpoints)
    .middleware(StorefrontChannelBoundary)
    .annotateMerge(
      storefrontEndpoints(invitationAcceptanceEndpoints, {
        accept: {
          acceptance: {
            negative: [composed('refusals', 'ID-03', 'ID-04', 'RD-08')],
            positive: [composed('invitation-acceptance', 'ACT-06')],
          },
          // the signed-in customer of any storefront, who may hold no Counterparty access yet or only a Retail profile
          audience: counterparty,
          errorCodes: acceptCodes,
          ownerIssues: [COUNTERPARTY_PERMISSION_CATALOG],
          // Customer Context runs its claim Action inside the acceptance; the edge asks only the acceptance
          ownerOperations: [CURRENT_APPLICATION, `${CUSTOMER_CONTEXT}.accept-counterparty-access-invitation`],
          permission:
            'The customer holds the invitation secret, and the customer verified the address the invitation was sent to; the claim Action then runs as the customer',
          purpose:
            'Accepts a Counterparty access invitation for the signed-in customer, with the proof reference and secret its link carried. A Counterparty-wide invitation is accepted on any storefront of the inviting company, a storefront invitation only on its storefront. Accepting again with the same secret answers the same acceptance.',
          waitingComponents: [],
        },
      }),
    ),
);
