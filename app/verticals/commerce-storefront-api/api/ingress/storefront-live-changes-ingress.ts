import type { StorefrontChannelRequestContext } from '@app/commerce-storefront-api-contracts/channel-request';
import type { StorefrontLiveChangesQuery } from '@app/commerce-storefront-api-contracts/storefront-live-changes';
import { defineTenantModuleEntrypoint } from '@app/core-runtime';
import { withOwnModuleCredential } from '@app/shared-contracts/gateway-context-server';
import { HttpApiBuilder, Layer } from '@modern-js/bff-effect/effect-edge';
import { Context, Duration, Effect, Match, Option, Redacted } from 'effect';
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpServerResponse } from 'effect/http';
import type { HttpServerRequest } from 'effect/http';

import { commerceStorefrontApiApi } from '../../shared/api.ts';
import {
  channelOutboundTransport,
  publicRead,
  refuseOwnerFailure,
  storefrontChannelBoundaryLive,
} from './channel-gateway.ts';
import { ChannelRelayTransport } from './channel-relay-transport.ts';

/*
 * Demo divergence (demo/sales-crm only), see the contract `storefront-live-changes.ts`: after the boundary admitted
 * the request (access token, module state, Channel, Current application, registered origin) the edge opens the Shell's
 * stream for the token's company and the named owners, with its own module credential and the storefront's access
 * token, and relays it frame by frame while it lasts. The stream is opened over the request's relay transport
 * (`ChannelRelayTransport`), never the owner response budget, which would cut a feed that lasts for hours.
 */

export const storefrontLiveChangesChannelEntrypoint = defineTenantModuleEntrypoint({
  access: 'read',
  authorization: { kind: 'authenticated_principal' },
  entrypointKey: 'commerce.storefront-api.api.storefront-live-changes',
  moduleKey: 'commerce.storefront-api',
  role: 'api',
});

/** The Shell's live-changes stream, which this edge reaches as itself for an admitted storefront. */
const SHELL_LIVE_CHANGES_PATH = '/shell-super-app-api/live-changes';
const STOREFRONT_API_APP_ID = 'commerce-storefront-api';
/** How long the Shell may take to open the stream; the stream itself lasts as long as the Shell keeps it. */
const OPEN_TIMEOUT = Duration.seconds(25);
const unavailable = { code: 'AUTHORIZATION_UNAVAILABLE' } as const;

const liveRefusal = (status: number) =>
  Match.value(status).pipe(
    Match.when(401, () => ({ code: 'STOREFRONT_AUTHENTICATION_FAILED' }) as const),
    Match.when(403, () => ({ code: 'STOREFRONT_NOT_PERMITTED' }) as const),
    Match.orElse(() => unavailable),
  );

const liveChanges = Effect.fn('StorefrontLiveChangesIngress.changes')(function* liveChanges(
  {
    query,
    request,
  }: { readonly query: StorefrontLiveChangesQuery; readonly request: HttpServerRequest.HttpServerRequest },
  channel: StorefrontChannelRequestContext,
) {
  const accessToken = (request.headers['authorization'] ?? '').replace(/^Bearer /iu, '');
  const relay = yield* Effect.serviceOption(ChannelRelayTransport);
  if (Option.isNone(relay)) {
    return yield* refuseOwnerFailure(channel, unavailable);
  }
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
      ).pipe(Effect.timeout(OPEN_TIMEOUT)),
  ).pipe(
    Effect.provideContext(Context.add(channelOutboundTransport, FetchHttpClient.Fetch, relay.value.fetch)),
    Effect.catch((error) =>
      Effect.logWarning('Storefront live changes could not be opened', error).pipe(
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

export const storefrontLiveChangesChannelIngressLive = HttpApiBuilder.group(
  commerceStorefrontApiApi,
  'storefront-live-changes',
  (handlers) =>
    // The stream is answered as the Shell's own response, frame by frame, never encoded as one text.
    handlers.handle(
      'changes',
      publicRead({ channels: ['B2C', 'B2B'], routeKey: 'storefront-live-changes.changes' }, liveChanges),
    ),
).pipe(
  Layer.provide(storefrontChannelBoundaryLive(storefrontLiveChangesChannelEntrypoint)),
  Layer.provide(FetchHttpClient.layer),
);
