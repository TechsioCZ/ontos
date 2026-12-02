import { getVerticalRuntimeEntrypoints, getVerticalRuntimeOutboxWorkers } from '@app/core-runtime';
import { Effect, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { makeCommerceSearchApiRuntime } from '../../api/index.ts';
import { commerceSearchApi } from '../../shared/api.ts';
import { CommerceSearchInfrastructureHealthSchema } from '../../shared/infrastructure-health.ts';
import { ultramodernApiMarker } from '../../shared/ultramodern-build.ts';
import {
  COMMERCE_SEARCH_APP_ID,
  COMMERCE_SEARCH_CONTRACT_VERSION,
  COMMERCE_SEARCH_MODULE_ID,
} from '../../src/module.ts';
import { commerceSearchManifest } from '../../vertical.manifest.ts';
import { commerceSearchRegistration } from '../../vertical.registration.ts';

describe('native Commerce Search consumer module', () => {
  it('keeps application and semantic module identities separate', () => {
    expect(COMMERCE_SEARCH_APP_ID).toBe('commerce-search');
    expect(COMMERCE_SEARCH_CONTRACT_VERSION).toBe(1);
    expect(commerceSearchManifest.module.id).toBe(COMMERCE_SEARCH_MODULE_ID);
    expect(commerceSearchRegistration.moduleId).toBe(COMMERCE_SEARCH_MODULE_ID);
  });

  it('starts inactive with no business permissions, owner resources, workers or Shell contributions', () => {
    expect(commerceSearchManifest.activation.defaultState).toBe('inactive');
    expect(commerceSearchManifest.publicSurface.actions).toEqual([]);
    expect(commerceSearchManifest).toMatchObject({ publicSurface: { businessPermissions: [] } });
    expect(commerceSearchManifest.publicSurface.resourceTypes).toEqual([]);
    expect(commerceSearchManifest.publicSurface.search).toEqual([]);
    expect(commerceSearchManifest.publicSurface.shellContributions?.pages).toEqual([]);
    expect(getVerticalRuntimeOutboxWorkers(commerceSearchRegistration)).toEqual([]);
  });

  it('removes generated demo CRUD and fake ready responses without publishing ungoverned Search', () => {
    expect(Object.keys(commerceSearchApi.groups)).toEqual(['foundation']);
    expect(Object.keys(commerceSearchApi.groups.foundation.endpoints)).toEqual(['readiness']);
    expect(commerceSearchManifest.publicSurface.api).toEqual({});
    expect(getVerticalRuntimeEntrypoints(commerceSearchRegistration).api).toEqual({});
  });

  it.effect(
    'serves truthful infrastructure health without claiming Tenant activation or customer Search readiness',
    () =>
      Effect.gen(function* infrastructureHealth() {
        const runtime = yield* Effect.acquireRelease(
          Effect.sync(() => makeCommerceSearchApiRuntime().createHandler()),
          (resource) => Effect.promise(() => resource.dispose()).pipe(Effect.orDie),
        );
        const response = yield* Effect.promise(() =>
          runtime.handler(new Request('http://localhost/commerce-search/readiness')),
        );
        expect(response.status).toBe(200);
        const body = yield* Schema.decodeUnknownEffect(CommerceSearchInfrastructureHealthSchema, {
          onExcessProperty: 'error',
        })(yield* Effect.promise(() => response.json()));
        expect(body).toMatchObject({
          activationDefault: commerceSearchManifest.activation.defaultState,
          marker: {
            appId: ultramodernApiMarker.appId,
            build: ultramodernApiMarker.build,
            buildMarker: ultramodernApiMarker.buildMarker,
            sourceRevision: ultramodernApiMarker.sourceRevision,
            unitId: ultramodernApiMarker.unitId,
          },
          moduleId: commerceSearchRegistration.moduleId,
          searchPublished: false,
          status: 'foundation_only',
        });
      }),
  );

  it.effect('serves no demo data or Search endpoint through the actual native runtime', () =>
    Effect.gen(function* unpublishedBusinessRoutes() {
      const runtime = yield* Effect.acquireRelease(
        Effect.sync(() => makeCommerceSearchApiRuntime().createHandler()),
        (resource) => Effect.promise(() => resource.dispose()).pipe(Effect.orDie),
      );
      const routes = [
        ['GET', '/commerce-search'],
        ['POST', '/commerce-search'],
        ['GET', '/commerce-search/starter-commerce-search'],
        ['POST', '/search'],
      ] satisfies readonly (readonly [string, string])[];
      yield* Effect.all(
        routes.map(([method, path]) =>
          Effect.gen(function* unpublishedRoute() {
            const response = yield* Effect.promise(() =>
              runtime.handler(new Request(`http://localhost${path}`, { method })),
            );
            expect(response.status).toBe(404);
          }),
        ),
      );
    }),
  );
});
