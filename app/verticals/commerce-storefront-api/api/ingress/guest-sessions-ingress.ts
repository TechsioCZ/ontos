import { guestSessionActionClient } from '@app/commerce-customer-context-contracts/guest-session/client';
import type { StorefrontPublicChangeChannelContext } from '@app/commerce-storefront-api-contracts/channel-request';
import { defineTenantModuleEntrypoint } from '@app/core-runtime';
import { HttpApiBuilder, Layer } from '@modern-js/bff-effect/effect-edge';
import { Effect } from 'effect';
import { Aead } from 'effect/crypto';
import type { HttpServerRequest } from 'effect/http';

import { commerceStorefrontApiApi } from '../../shared/api.ts';
import { answerCreated, forwardOwnerIdempotentChange, storefrontLocation } from './change-semantics.ts';
import { publicAction, storefrontChannelBoundaryLive } from './channel-gateway.ts';

export const guestSessionsChannelEntrypoint = defineTenantModuleEntrypoint({
  access: 'write',
  authorization: { kind: 'authenticated_principal' },
  entrypointKey: 'commerce.storefront-api.api.guest-sessions',
  moduleKey: 'commerce.storefront-api',
  role: 'api',
});

/** The route has no selector and no body, so nothing of the request reaches the owner call. */
interface UnselectedRequest {
  readonly request: HttpServerRequest.HttpServerRequest;
}

/**
 * A new Guest session of the storefront, which Customer Context records. The edge mints and keeps nothing, and a repeat
 * under the same Idempotency-Key is answered by the owner Action.
 */
const answerIssue = Effect.fn('GuestSessionsIngress.issue')(function* issueGuestSession(
  _request: UnselectedRequest,
  channel: StorefrontPublicChangeChannelContext,
) {
  const delegation = yield* channel.delegate('commerce-customer-context');
  const session = yield* forwardOwnerIdempotentChange(
    channel,
    guestSessionActionClient(
      {
        baseUrl: delegation.apiBaseUrl,
        compositionRevision: delegation.compositionRevision,
        credential: delegation.authorization,
        requestCorrelation: channel.correlationId,
      },
      channel.change.idempotencyKey,
    ).pipe(Effect.flatMap((client) => client.issueGuestSessionAction.execute({ payload: {} }))),
  );
  const { expiresAt, guestSessionRef, issuedAt } = session;
  return answerCreated(
    { channel: 'B2C' as const, expiresAt, guestSessionRef, issuedAt },
    // The session has no read of its own: the Location names it, as the access grant's does (ADR-0037).
    { location: `${storefrontLocation('guest-sessions.issue', {})}/${guestSessionRef}` },
  );
});

export const guestSessionsChannelIngressLive = HttpApiBuilder.group(
  commerceStorefrontApiApi,
  'guest-sessions',
  (handlers) =>
    handlers.handle('issue', publicAction({ channels: ['B2C'], routeKey: 'guest-sessions.issue' }, answerIssue)),
).pipe(
  Layer.provide(storefrontChannelBoundaryLive(guestSessionsChannelEntrypoint)),
  Layer.provide(Aead.layerWebCrypto),
);
