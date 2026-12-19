import { NodeHttpServer } from '@effect/platform-node';
import { Context, Effect, Layer, Match, Option, Result, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpServerRequest, HttpServerResponse } from 'effect/http';
import { NetAddress } from 'effect/net';

import { ResendEmailDeliveryConfig, ResendEmailDeliveryLive } from '../../packages/email-delivery/src/resend.ts';
import {
  EmailDeliveryAcceptanceIndeterminate,
  EmailDeliveryService,
} from '../../packages/email-delivery/src/server.ts';
import { configuration, message } from '../../packages/email-delivery/tests/support/resend-fixture.ts';

const ACCEPTED_PATH = '/accepted';

/**
 * [#1616] A fetch based client follows a redirect by itself, and a 307 or 308 sends the message again. These cases run the
 * REAL fetch client and the real `fetch` of the runtime against a loopback TEST DOUBLE of the provider, which counts every
 * request that reaches it. Only the origin of the https endpoint is mapped to the double. Nothing here is provider evidence.
 * It lives with the repository tooling tests, next to `email-delivery-transport-boundary.test.mts`: the loopback server
 * needs `@effect/platform-node`, which the transport package does not depend on.
 */

/** Every path but the redirect target redirects, so a client that follows reaches an accepting answer. */
const redirectingProvider = Effect.fn('redirectingProvider')(function* serve(status: number) {
  const requests: string[] = [];
  const server = yield* NodeHttpServer.make(() => process.getBuiltinModule('node:http').createServer(), {
    host: '127.0.0.1',
    port: 0,
  });
  yield* server.serve(
    HttpServerRequest.HttpServerRequest.use((request) =>
      Effect.sync(() => {
        requests.push(`${request.method} ${request.url}`);
        return request.url === ACCEPTED_PATH
          ? HttpServerResponse.jsonUnsafe({ id: 'followed' })
          : HttpServerResponse.empty({ headers: { location: ACCEPTED_PATH }, status });
      }),
    ),
  );
  const address = yield* Match.value(server.address).pipe(
    Match.when(NetAddress.isInetAddress, (inetAddress) => Effect.succeed(inetAddress)),
    Match.orElse(() => Effect.die('the provider double did not bind to TCP')),
  );
  return { origin: `http://127.0.0.1:${address.port}`, requests };
});

/** The runtime's own `fetch`, with the origin of the https endpoint replaced by the loopback double. */
const fetchClientOf = (origin: string, defaults: globalThis.RequestInit) =>
  FetchHttpClient.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.effect(
          FetchHttpClient.Fetch,
          FetchHttpClient.Fetch.pipe(
            Effect.map(
              (runtimeFetch): typeof globalThis.fetch =>
                (input, init) =>
                  runtimeFetch(new URL(new URL(new Request(input).url).pathname, origin), init),
            ),
          ),
        ),
        Layer.succeed(FetchHttpClient.RequestInit, defaults),
      ),
    ),
  );

const compositions: readonly (readonly [string, globalThis.RequestInit])[] = [
  ['states no redirect policy', {}],
  ['asks to follow redirects', { redirect: 'follow' }],
];

describe('a redirect answer is one request and an unknown effect (#1616)', () => {
  it.live.each([301, 302, 303, 307, 308])('HTTP %s', (status) =>
    Effect.gen(function* redirected() {
      for (const [composition, defaults] of compositions) {
        const provider = yield* redirectingProvider(status);
        const services = yield* Layer.build(
          ResendEmailDeliveryLive.pipe(
            Layer.provide(Layer.succeed(ResendEmailDeliveryConfig, configuration)),
            Layer.provide(fetchClientOf(provider.origin, defaults)),
          ),
        );
        const result = yield* Effect.result(Context.get(services, EmailDeliveryService).send(message));
        const failure = Option.getOrThrow(Result.getFailure(result));
        expect([composition, provider.requests]).toStrictEqual([composition, ['POST /emails']]);
        expect(Schema.is(EmailDeliveryAcceptanceIndeterminate)(failure)).toBe(true);
        expect(failure).toMatchObject({ reason: 'response_invalid', status });
      }
    }).pipe(Effect.scoped),
  );

  it.live.each([307, 308])('control: the same double sees a second request when a client follows its %s', (status) =>
    Effect.gen(function* followed() {
      const provider = yield* redirectingProvider(status);
      const services = yield* Layer.build(fetchClientOf(provider.origin, {}));
      const client = Context.get(services, HttpClient.HttpClient);
      yield* client.execute(HttpClientRequest.post(configuration.endpoint));
      expect(provider.requests).toStrictEqual(['POST /emails', 'POST /accepted']);
    }).pipe(Effect.scoped),
  );
});
