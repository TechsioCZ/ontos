import { Schema } from 'effect';
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';

import { storefrontEndpoints } from './annotations.ts';
import { StorefrontChannelBoundary } from './channel-boundary.ts';
import {
  CUSTOMER_CONTEXT,
  STOREFRONT_WORKLOAD_PERMISSION,
  anonymousVisitor,
  composed,
  publicAction,
} from './endpoint-facts.ts';
import type { StorefrontProblemCode } from './error-catalogue.ts';
import { storefrontProblemSchemas } from './problems.ts';
import { StorefrontGuestSessionRefSchema, storefrontOwnerCreatedSuccess } from './request-headers.ts';

const instant = Schema.toEncoded(Schema.DateTimeUtcFromString);

/**
 * One new Guest session of the storefront (ADR-0037, decision 7 addition). It identifies no person and signs nobody in:
 * the storefront presents `guestSessionRef` in `ontos-guest-session` on the price and availability of a purchase until
 * `expiresAt`.
 */
export const StorefrontGuestSessionResponseSchema = Schema.Struct({
  channel: Schema.Literal('B2C'),
  expiresAt: instant,
  guestSessionRef: StorefrontGuestSessionRefSchema,
  issuedAt: instant,
});
export type StorefrontGuestSessionResponse = typeof StorefrontGuestSessionResponseSchema.Type;

/** The refusals of the Guest session Action the storefront forwards for an anonymous visitor. */
const issueCodes = [
  'ACTION_ALREADY_COMMITTED',
  'ACTION_APPROVAL_REQUIRED',
  'ACTION_COMMIT_UNCONFIRMED',
  'ACTION_IDEMPOTENCY_CONFLICT',
  'ACTION_IDEMPOTENCY_KEY_REQUIRED',
  'ACTION_INVALID_INPUT',
  'ACTION_PERMISSION_DENIED',
  'ACTION_RATE_LIMITED',
  'ACTION_REVISION_CONFLICT',
  'ACTION_SERVICE_UNAVAILABLE',
  'AUTHORIZATION_UNAVAILABLE',
  'INTERNAL_ERROR',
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

const guestSessionEndpoints = [
  HttpApiEndpoint.post('issue', '/storefront/v1/guest-sessions', {
    error: storefrontProblemSchemas,
    success: storefrontOwnerCreatedSuccess(StorefrontGuestSessionResponseSchema),
  }),
] as const;

export const GuestSessionsChannelApi = HttpApi.make('GuestSessionsChannelApi').add(
  HttpApiGroup.make('guest-sessions')
    .add(...guestSessionEndpoints)
    .middleware(StorefrontChannelBoundary)
    .annotateMerge(
      storefrontEndpoints(guestSessionEndpoints, {
        issue: publicAction({
          audience: anonymousVisitor,
          errorCodes: issueCodes,
          ownerOperations: [`${CUSTOMER_CONTEXT}.issue-guest-session`],
          permission: STOREFRONT_WORKLOAD_PERMISSION,
          positive: [composed('price', 'ID-06', 'RD-04')],
          purpose:
            'A new Guest session of an anonymous visitor, which Customer Context records and verifies. It names no person and opens no account; it expires, and the storefront presents it on the price and availability of a purchase.',
        }),
      }),
    ),
);
