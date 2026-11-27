import { Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { makeCommerceStorefrontApiApiRuntime } from '../../api/index.ts';
import { commerceStorefrontApiReadinessSchema } from '../../shared/api.ts';

it.effect('production composition serves readiness and publishes no storefront or starter route', () =>
  Effect.gen(function* commerceStorefrontApiRuntimePublication() {
    const runtime = yield* Effect.acquireRelease(
      Effect.sync(() => makeCommerceStorefrontApiApiRuntime().createHandler()),
      (resource) => Effect.promise(() => resource.dispose()).pipe(Effect.orDie),
    );
    const send = (path: string, init?: RequestInit) =>
      Effect.promise(() => runtime.handler(new Request(`http://localhost${path}`, init)));
    const response = yield* send('/commerce-storefront-api/readiness');
    expect(response.status).toBe(200);
    const readiness = yield* Schema.decodeUnknownEffect(commerceStorefrontApiReadinessSchema)(
      yield* Effect.promise(() => response.json()),
    );
    expect(readiness.status).toBe('ready');
    expect(readiness.marker.appId).toBe('commerce-storefront-api');
    const unpublished = yield* Effect.all([
      send('/storefront/v1/products'),
      send('/commerce-storefront-api'),
      send('/commerce-storefront-api/starter-commerce-storefront-api'),
      send('/commerce-storefront-api', {
        body: '{"title":"starter"}',
        headers: { 'content-type': 'application/json' },
        method: 'POST',
      }),
    ]);
    expect(unpublished.map((result) => result.status)).toEqual([404, 404, 404, 404]);
  }),
);
