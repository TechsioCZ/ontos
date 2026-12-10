import { Effect, Layer, Option, Redacted } from 'effect';

import { CommercePortalAuthInstance } from './auth.ts';
import { commercePortalAuthMfaSessionReadApiFromBetterAuth } from './mfa/http.ts';
import type { CommercePortalAuthMfaSessionReadApi } from './mfa/http.ts';
import { CommercePortalAuthSessionPossessionService } from './session-possession-service.ts';
import type { CommercePortalAuthSessionPossession } from './session-possession-service.ts';
import { CommercePortalAuthSessionPossessionUnavailable } from './session-possession-unavailable.ts';

/**
 * Possession is decided by Better Auth's own session route: it checks the cookie's keyed signature
 * in constant time and resolves the token, which this owner never reads, compares or retains.
 * The provider failure is dropped on purpose, because it can quote the presented token.
 */
export const makeCommercePortalAuthSessionPossession = (
  api: CommercePortalAuthMfaSessionReadApi,
): CommercePortalAuthSessionPossession => ({
  proveSession: (credential) =>
    api
      .getSession({
        asResponse: false,
        headers: new Headers({ cookie: Redacted.value(credential) }),
        // Proving possession never renews the session and never trusts a signed copy of it.
        query: { disableCookieCache: true, disableRefresh: true },
        returnHeaders: true,
      })
      .pipe(
        Effect.map(Option.map(({ session, user }) => ({ providerSubjectId: user.id, sessionId: session.id }))),
        // Only the closed failure reason survives; the provider's own failure value is not carried.
        Effect.mapError(
          ({ reason }) =>
            new CommercePortalAuthSessionPossessionUnavailable({
              reason: `Commerce portal session possession could not be verified: ${reason}`,
            }),
        ),
      ),
});

export const CommercePortalAuthSessionPossessionLive = Layer.effect(
  CommercePortalAuthSessionPossessionService,
  Effect.gen(function* makeCommercePortalAuthSessionPossessionLive() {
    const auth = yield* CommercePortalAuthInstance;
    return makeCommercePortalAuthSessionPossession(commercePortalAuthMfaSessionReadApiFromBetterAuth(auth.api));
  }),
);
