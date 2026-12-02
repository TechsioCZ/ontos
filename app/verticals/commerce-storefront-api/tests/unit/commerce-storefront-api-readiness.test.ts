import { StorefrontAuthenticationProblemSchema } from '@app/commerce-storefront-api-contracts';
import { ModuleStateGateLive, TenantModuleStateService } from '@app/core-runtime';
import {
  ActiveApplicationCompositionService,
  makeActiveApplicationCompositionService,
} from '@app/core-runtime/modules/active-application-composition';
import { makeGatewayPrincipalVerifierLayer } from '@app/gateway-principal-verifier/server';
import { layer as nodeCryptoLayer } from '@effect/platform-node/NodeCrypto';
import { createEffectBffTestHandler, defineEffectBff } from '@modern-js/bff-effect/effect-edge';
import { ConfigProvider, Effect, Layer, Schema, Struct } from 'effect';
import { expect, it } from 'effect-rstest';

import { makeCommerceStorefrontApiApiRuntime } from '../../api/index.ts';
import { channelRouteOwnerAttempts, channelRoutes } from '../../api/ingress/channel-routes.ts';
import { commerceStorefrontApiReadinessSchema } from '../../shared/api.ts';

/** No database, composition or key material is reachable: nothing here may be needed to refuse a request. */
const unreachableDependencies = Layer.mergeAll(
  ModuleStateGateLive.pipe(
    Layer.provide(
      Layer.succeed(TenantModuleStateService, {
        getTenantModuleStates: () => Effect.die('The module state must not be read'),
        listActiveTenantModules: () => Effect.die('The module state must not be listed'),
        listTenantModuleStates: () => Effect.die('The module state must not be listed'),
      }),
    ),
  ),
  Layer.succeed(
    ActiveApplicationCompositionService,
    makeActiveApplicationCompositionService(Effect.die('The composition must not be read')),
  ),
  makeGatewayPrincipalVerifierLayer(ConfigProvider.fromUnknown({})),
  nodeCryptoLayer,
);

const routeLimits = JSON.stringify(
  Object.fromEntries(
    Struct.keys(channelRoutes).map((routeKey) => [
      routeKey,
      { deadlineMillis: 5000, maxBodyBytes: 0, maxOwnerAttempts: channelRouteOwnerAttempts(routeKey) },
    ]),
  ),
);

const startRuntime = (environment: Readonly<Record<string, string>>) => {
  const runtime = makeCommerceStorefrontApiApiRuntime(unreachableDependencies);
  return Effect.acquireRelease(
    Effect.promise(() =>
      createEffectBffTestHandler({
        module: {
          default: defineEffectBff({
            ...runtime,
            layer: runtime.layer.pipe(
              Layer.provideMerge(ConfigProvider.layer(ConfigProvider.fromUnknown(environment))),
            ),
          }),
        },
        prefix: '/commerce-storefront-api-api',
      }),
    ),
    (resource) => Effect.promise(resource.dispose.bind(resource)),
  ).pipe(
    Effect.map(
      (resource) => (path: string, init?: RequestInit) =>
        Effect.promise(() =>
          resource.handler(new Request(`http://localhost/commerce-storefront-api-api${path}`, init)),
        ),
    ),
  );
};

it.live('serves readiness and publishes no undeclared or unmounted route', () =>
  Effect.gen(function* commerceStorefrontApiRuntimePublication() {
    const send = yield* startRuntime({ ONTOS_STOREFRONT_ROUTE_LIMITS: routeLimits });
    const response = yield* send('/commerce-storefront-api/readiness');
    expect(response.status).toBe(200);
    const readiness = yield* Schema.decodeUnknownEffect(commerceStorefrontApiReadinessSchema)(
      yield* Effect.promise(() => response.json()),
    );
    expect(readiness.marker.appId).toBe('commerce-storefront-api');
    const unpublished = yield* Effect.all([
      send('/storefront/v1/products', { method: 'POST' }),
      send('/storefront/v1/retail-profiles/11111111-1111-4111-8111-111111111111/orders'),
      send('/storefront/v1/context', { method: 'POST' }),
      send('/commerce-storefront-api/starter-commerce-storefront-api'),
    ]);
    expect(unpublished.map((result) => result.status)).toEqual([404, 404, 404, 404]);
  }),
);

it.live('refuses a request without a storefront access token before any dependency is used', () =>
  Effect.gen(function* refusesUnauthenticated() {
    const send = yield* startRuntime({ ONTOS_STOREFRONT_ROUTE_LIMITS: routeLimits });
    for (const headers of [{}, { authorization: 'Basic dXNlcjpzZWNyZXQ=' }]) {
      const response = yield* send('/storefront/v1/context', {
        headers: { ...headers, 'ontos-channel': 'B2C', 'x-correlation-id': 'edge-unit' },
      });
      expect(response.status).toBe(401);
      expect(response.headers.get('www-authenticate')).toBe('Bearer');
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(response.headers.get('x-correlation-id')).toBe('edge-unit');
      expect(response.headers.get('content-type')).toContain('application/problem+json');
      const body = yield* Effect.promise(() => response.text());
      expect(body).not.toContain('dXNlcjpzZWNyZXQ');
      const problem = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(StorefrontAuthenticationProblemSchema))(
        body,
      );
      expect(problem).toMatchObject({ code: 'STOREFRONT_AUTHENTICATION_FAILED', correlationId: 'edge-unit' });
    }
  }),
);

it.live('answers unavailable while the required route limits are not configured', () =>
  Effect.gen(function* requiresLimits() {
    const send = yield* startRuntime({});
    const response = yield* send('/storefront/v1/context', { headers: { 'ontos-channel': 'B2C' } });
    expect(response.status).toBe(503);
    expect(yield* Effect.promise(() => response.text())).toContain('STOREFRONT_CONFIGURATION_UNAVAILABLE');
  }),
);

/** The platform would answer an unparsable body itself, before admission and without the error contract. */
it.live('leaves a malformed JSON body to the edge admission', () =>
  Effect.gen(function* malformedBody() {
    const send = yield* startRuntime({ ONTOS_STOREFRONT_ROUTE_LIMITS: routeLimits });
    for (const contentType of ['application/json', 'Application/JSON; charset=utf-8']) {
      const response = yield* send('/storefront/v1/retail-profiles/11111111-1111-4111-8111-111111111111/addresses', {
        body: '{"label":',
        headers: { 'content-type': contentType, 'ontos-channel': 'B2C', 'x-correlation-id': 'edge-unit' },
        method: 'POST',
      });
      expect(response.status).toBe(401);
      expect(response.headers.get('x-correlation-id')).toBe('edge-unit');
      expect(response.headers.get('content-type')).toContain('application/problem+json');
      expect(yield* Effect.promise(() => response.text())).toContain('STOREFRONT_AUTHENTICATION_FAILED');
    }
  }),
);

/**
 * The platform would buffer a whole JSON body before routing or authentication, for every media type that merely
 * contains `application/json`.
 */
it.live('refuses an unauthenticated change without reading its JSON body', () =>
  Effect.gen(function* unreadBody() {
    const send = yield* startRuntime({ ONTOS_STOREFRONT_ROUTE_LIMITS: routeLimits });
    for (const contentType of ['application/json', 'application/json-patch+json', 'text/plain, application/json']) {
      let pulls = 0;
      const body = new ReadableStream<Uint8Array>(
        {
          // Only a read pulls; the body then ends, so a reader fails the count below instead of waiting.
          pull: (controller) => {
            pulls += 1;
            controller.close();
          },
        },
        { highWaterMark: 0 },
      );
      const init: RequestInit & { readonly duplex: 'half' } = {
        body,
        duplex: 'half',
        headers: { 'content-type': contentType, 'ontos-channel': 'B2C' },
        method: 'POST',
      };
      const path = '/storefront/v1/retail-profiles/11111111-1111-4111-8111-111111111111/addresses';
      const response = yield* send(path, init);
      expect(response.status, contentType).toBe(401);
      expect(pulls, contentType).toBe(0);
    }
  }),
);

/** The platform would decode its data envelope header, and answer an invalid one itself, before admission. */
it.live('leaves no data envelope header for the platform to answer', () =>
  Effect.gen(function* envelopeHeader() {
    const send = yield* startRuntime({ ONTOS_STOREFRONT_ROUTE_LIMITS: routeLimits });
    const response = yield* send('/storefront/v1/context', {
      headers: { 'ontos-channel': 'B2C', 'x-correlation-id': 'edge-unit', 'x-modernjs-data-envelope': 'none' },
    });
    expect(response.status).toBe(401);
    expect(response.headers.get('x-correlation-id')).toBe('edge-unit');
    expect(response.headers.get('content-type')).toContain('application/problem+json');
  }),
);

/** The framework's batch alias would dispatch up to 16 route calls under the one outer Authorization. */
it.live('serves no batch endpoint', () =>
  Effect.gen(function* refusesBatch() {
    const send = yield* startRuntime({ ONTOS_STOREFRONT_ROUTE_LIMITS: routeLimits });
    const response = yield* send('/_data/batch', {
      body: JSON.stringify({
        batchId: 'probe',
        items: [{ headers: { 'ontos-channel': 'B2C' }, id: 'one', method: 'GET', path: '/storefront/v1/context' }],
        protocolVersion: 2,
        sentAt: 0,
      }),
      headers: { authorization: 'Bearer probe', 'content-type': 'application/json' },
      method: 'POST',
    });
    expect(response.status).toBe(404);
  }),
);
