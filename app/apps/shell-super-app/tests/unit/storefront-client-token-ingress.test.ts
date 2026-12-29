// @rstest-environment node
import {
  StorefrontClientTokenApiGroup,
  StorefrontClientTokenRejectedProblemSchema,
  StorefrontClientTokenThrottledProblemSchema,
} from '@app/shared-contracts/storefront-client-token';
import { assembleEffectBffRuntime } from '@modern-js/bff-effect/assembly';
import { HttpApi } from '@modern-js/bff-effect/effect-client';
import { HttpApiBuilder, dispatchEffectBffRequest } from '@modern-js/bff-effect/effect-edge';
import { ConfigProvider, Effect, Layer, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { StorefrontClientTokenBoundary } from '../../api/auth/storefront-client/boundary.ts';
import { StorefrontClientTokenThrottleLive } from '../../api/auth/storefront-client/limits.ts';
import { storefrontClientTokenBoundaryLayer } from '../../api/auth/storefront-client/transport.ts';
import { withoutPrebufferedTokenBody } from '../../server/modern.server.ts';

/*
 * The framework reads a whole JSON body before any route middleware runs. The server's pre-middleware must take such
 * a body away from the token endpoint, so the endpoint's own boundary refuses and counts the request unread.
 */

const prefix = '/shell-super-app-api';
const host = 'https://shell.example.test';

const limits = JSON.stringify({
  failedAttemptsPerSource: 2,
  forwardedForHops: 1,
  maxBodyBytes: 64,
  requestsPerSource: 2,
  requestsTotal: 100,
  windowSeconds: 60,
});

/** The token group exactly as the Shell contract mounts it. */
const tokenApi = HttpApi.make('storefrontClientTokenIngress').add(
  StorefrontClientTokenApiGroup.middleware(StorefrontClientTokenBoundary),
);

const makeEndpoint = Effect.acquireRelease(
  Effect.sync(() =>
    assembleEffectBffRuntime({
      api: tokenApi,
      handlers: HttpApiBuilder.group(tokenApi, 'storefrontClientToken', (handlers) =>
        handlers.handle('issueStorefrontClientToken', () => Effect.die('No refused request reaches issuance')),
      ).pipe(
        Layer.provide(storefrontClientTokenBoundaryLayer((effect) => effect)),
        Layer.provide(StorefrontClientTokenThrottleLive),
        Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord({ ONTOS_STOREFRONT_TOKEN_LIMITS: limits }))),
      ),
    }).createHandler({
      dataPlatform: { batch: { enabled: false }, enabled: false },
      openapi: { path: '/openapi.json' },
    }),
  ),
  (runtime) => Effect.promise(runtime.dispose),
);

/** A body that never ends: reading it whole would hang, and `pulls` shows whether anything read it. */
const endlessRequest = (path: string, contentType: string | undefined) => {
  const observed = { pulls: 0 };
  const init: RequestInit & { readonly duplex: 'half' } = {
    body: new ReadableStream<Uint8Array>(
      {
        pull: (controller) => {
          observed.pulls += 1;
          controller.enqueue(new TextEncoder().encode(' '.repeat(1024)));
        },
      },
      { highWaterMark: 0 },
    ),
    duplex: 'half',
    headers: contentType === undefined ? {} : { 'content-type': contentType },
    method: 'POST',
  };
  return { observed, request: new Request(`${host}${path}`, init) };
};

const tokenPath = `${prefix}/auth/oauth2/token`;

const send = (runtime: Effect.Success<typeof makeEndpoint>, request: Request) =>
  Effect.promise(async () => {
    const response = await dispatchEffectBffRequest(
      (mounted) => runtime.handler(mounted),
      withoutPrebufferedTokenBody(request, prefix),
      { prefix },
    );
    return {
      cacheControl: response.headers.get('cache-control'),
      status: response.status,
      text: await response.text(),
    };
  });

it.effect('refuses a JSON token body unread, uncacheable and counted by the throttle', () =>
  Effect.gen(function* refusesJson() {
    const runtime = yield* makeEndpoint;
    const attempts = [
      endlessRequest(tokenPath, 'application/json'),
      // The same route as the router reads it, and a form type that still names JSON to the framework.
      endlessRequest(
        `${prefix}//AUTH/oauth2/%74oken/;%zz`,
        'application/x-www-form-urlencoded; profile=application/json',
      ),
      endlessRequest(tokenPath, 'Application/JSON; charset=utf-8'),
    ];
    const answers = [];
    for (const { request } of attempts) {
      answers.push(yield* send(runtime, request));
    }
    expect(answers.map(({ status }) => status)).toEqual([400, 400, 429]);
    expect(answers.map(({ cacheControl }) => cacheControl)).toEqual(['no-store', 'no-store', 'no-store']);
    expect(
      (yield* Schema.decodeUnknownEffect(Schema.fromJsonString(StorefrontClientTokenRejectedProblemSchema))(
        answers[0]?.text,
      )).error,
    ).toBe('invalid_request');
    yield* Schema.decodeUnknownEffect(Schema.fromJsonString(StorefrontClientTokenThrottledProblemSchema))(
      answers[2]?.text,
    );
    expect(attempts.map(({ observed }) => observed.pulls)).toEqual([0, 0, 0]);
  }),
);

it('leaves a form token request and every other route as they arrived', () => {
  for (const request of [
    endlessRequest(tokenPath, 'application/x-www-form-urlencoded; charset=utf-8').request,
    endlessRequest(`${prefix}/auth/api-key/gateway-context`, 'application/json').request,
    endlessRequest(`${prefix}/auth/oauth2/token/other`, 'application/json').request,
    new Request(`${host}${tokenPath}`),
  ]) {
    expect(withoutPrebufferedTokenBody(request, prefix)).toBe(request);
  }
});
