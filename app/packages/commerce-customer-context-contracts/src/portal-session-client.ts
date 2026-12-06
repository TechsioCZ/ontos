import { Effect, makeEffectHttpApiClient } from '@modern-js/bff-effect/effect-client';
import { Context, Option, Redacted } from 'effect';
import { HttpClient, HttpClientRequest } from 'effect/http';

import { PortalSessionApi } from './portal-session.ts';

interface PortalSessionReadOptions {
  readonly baseUrl: URL;
  readonly requestCorrelation: string;
}

/** The destination and proof of one read. They exist only in the fiber of that read, never on the client. */
const PortalSessionTransport = Context.Reference<
  Option.Option<PortalSessionReadOptions & { readonly cookie: Redacted.Redacted }>
>('@app/commerce-customer-context-contracts/portal-session-client/PortalSessionTransport', {
  defaultValue: Option.none,
});

const portalSessionClient = makeEffectHttpApiClient(PortalSessionApi, {
  transformClient: HttpClient.mapRequestEffect((request) =>
    PortalSessionTransport.pipe(
      Effect.map(
        Option.match({
          onNone: () => request,
          onSome: ({ baseUrl, cookie, requestCorrelation }) =>
            request.pipe(
              HttpClientRequest.prependUrl(baseUrl.toString()),
              HttpClientRequest.setHeader('cookie', Redacted.value(cookie)),
              HttpClientRequest.setHeader('x-correlation-id', requestCorrelation),
            ),
        }),
      ),
    ),
  ),
});

/**
 * Asks the portal realm which session a presented cookie belongs to. The base URL is the caller's own pinned
 * configuration; the cookie is unwrapped only into the request header.
 */
export const readPortalSession = (cookie: Redacted.Redacted, options: PortalSessionReadOptions) =>
  portalSessionClient.pipe(
    Effect.flatMap((client) => client.portalAuthSession.getSession()),
    Effect.updateService(PortalSessionTransport, () => Option.some({ ...options, cookie })),
  );
