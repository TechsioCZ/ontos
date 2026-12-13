import { StorefrontChannelRequest } from '@app/commerce-storefront-api-contracts/channel-request';
import { defineTenantModuleEntrypoint } from '@app/core-runtime';
import { withOwnModuleCredential } from '@app/shared-contracts/gateway-context-server';
import { HttpApiBuilder, Layer } from '@modern-js/bff-effect/effect-edge';
import { Duration, Effect, Match, Redacted } from 'effect';
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpServerResponse } from 'effect/http';
import type { HttpServerRequest } from 'effect/http';

import { commerceStorefrontApiApi } from '../../shared/api.ts';
import { channelOutboundTransport, refuseOwnerFailure, storefrontChannelBoundaryLive } from './channel-gateway.ts';

/*
 * Demo divergence (demo/sales-crm only), see `shared/demo-owner-requests.ts`. The boundary has admitted the request
 * (access token, module state, Channel, Current application and, when it carries one, the registered origin).
 */

export const demoOwnerRequestsEntrypoint = defineTenantModuleEntrypoint({
  access: 'read',
  authorization: { kind: 'authenticated_principal' },
  entrypointKey: 'commerce.storefront-api.api.demo-owner-requests',
  moduleKey: 'commerce.storefront-api',
  role: 'api',
});

const notPermitted = { code: 'STOREFRONT_NOT_PERMITTED' } as const;
const unavailable = { code: 'AUTHORIZATION_UNAVAILABLE' } as const;

/** How long the Shell may take to open the stream; the route's own deadline bounds the whole request. */
const OWNER_TIMEOUT = Duration.seconds(25);

/** The Shell's live-changes stream, which this edge reaches as itself for an admitted storefront. */
const SHELL_LIVE_CHANGES_PATH = '/shell-super-app-api/live-changes';
const STOREFRONT_API_APP_ID = 'commerce-storefront-api';

const liveRefusal = (status: number) =>
  Match.value(status).pipe(
    Match.when(401, () => ({ code: 'STOREFRONT_AUTHENTICATION_FAILED' }) as const),
    Match.when(403, () => notPermitted),
    Match.orElse(() => unavailable),
  );

/**
 * The storefront's live-changes stream, after the boundary admitted the request (access token, module state, Channel,
 * Current application, registered origin): the Shell's stream for the token's company and the named owners, opened
 * with this edge's module credential and the storefront's access token, relayed frame by frame while it lasts.
 */
const liveChanges = Effect.fn('DemoOwnerRequests.liveChanges')(function* liveChanges({
  query,
  request,
}: {
  readonly query: { readonly owners: string };
  readonly request: HttpServerRequest.HttpServerRequest;
}) {
  const channel = yield* StorefrontChannelRequest;
  const accessToken = (request.headers['authorization'] ?? '').replace(/^Bearer /iu, '');
  const response = yield* withOwnModuleCredential(
    { callingAppId: STOREFRONT_API_APP_ID, requestCorrelation: channel.correlationId },
    (transport) =>
      HttpClient.execute(
        HttpClientRequest.get(new URL(SHELL_LIVE_CHANGES_PATH, transport.baseUrl).href).pipe(
          HttpClientRequest.setHeaders({
            accept: 'text/event-stream',
            'x-api-key': Redacted.value(transport.apiKey),
            'x-correlation-id': channel.correlationId,
            'x-ontos-live-audiences': query.owners,
            'x-ontos-storefront-access-token': accessToken,
          }),
        ),
      ).pipe(Effect.timeout(OWNER_TIMEOUT)),
  ).pipe(
    Effect.provideContext(channelOutboundTransport),
    Effect.catch((error) =>
      Effect.logWarning('Demo live changes could not be opened', error).pipe(
        Effect.andThen(refuseOwnerFailure(channel, unavailable)),
      ),
    ),
  );
  if (response.status !== 200) {
    return yield* channel.refuse(liveRefusal(response.status));
  }
  return HttpServerResponse.stream(response.stream, {
    contentType: 'text/event-stream; charset=utf-8',
    headers: { 'cache-control': 'no-store, no-transform', 'x-accel-buffering': 'no' },
  });
});

export const demoOwnerRequestsChannelIngressLive = HttpApiBuilder.group(
  commerceStorefrontApiApi,
  'demo-owner-requests',
  (handlers) => handlers.handleRaw('live-changes', liveChanges),
).pipe(Layer.provide(storefrontChannelBoundaryLive(demoOwnerRequestsEntrypoint)), Layer.provide(FetchHttpClient.layer));
