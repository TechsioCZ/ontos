import { Schema } from 'effect';
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';

import { storefrontEndpoints } from './annotations.ts';
import { StorefrontChannelBoundary } from './channel-boundary.ts';
import { anonymousVisitor, composed, publicChange } from './endpoint-facts.ts';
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
        issue: publicChange({
          action: 'commerce.customer-context.issue-guest-session',
          audience: anonymousVisitor,
          positive: [composed('price', 'ID-06', 'RD-04')],
          purpose:
            'A new Guest session of an anonymous visitor, which Customer Context records and verifies. It names no person and opens no account; it expires, and the storefront presents it on the price and availability of a purchase.',
        }),
      }),
    ),
);
