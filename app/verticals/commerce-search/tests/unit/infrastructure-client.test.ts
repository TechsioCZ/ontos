import { Layer, Effect } from 'effect';
import { expect, it } from 'effect-rstest';
import { HttpClient, HttpClientRequest, HttpClientResponse } from 'effect/http';

import { assembleEffectBffRuntime } from '@modern-js/bff-effect/assembly';
import { commerceSearchInfrastructureReadinessLive } from '../../api/infrastructure-health.ts';
import { commerceSearchFoundationApi } from '../../shared/api.ts';
import {
  CommerceSearchInfrastructureClient,
  CommerceSearchInfrastructureClientLive,
} from '../../shared/commerce-search-client.ts';
import { ultramodernApiMarker } from '../../shared/ultramodern-build.ts';

it.effect('reuses the injected native client and decodes real infrastructure health without Search methods', () =>
  Effect.gen(function* infrastructureClientRoundTrip() {
    const runtime = yield* Effect.acquireRelease(
      Effect.sync(() =>
        assembleEffectBffRuntime({
          api: commerceSearchFoundationApi,
          handlers: commerceSearchInfrastructureReadinessLive,
        }).createHandler(),
      ),
      (resource) => Effect.promise(() => resource.dispose()).pipe(Effect.orDie),
    );
    const requests: HttpClientRequest.HttpClientRequest[] = [];
    const httpClient = HttpClient.make((request, url, signal) =>
      Effect.gen(function* sendToNativeRuntime() {
        requests.push(request);
        const response = yield* Effect.promise(() =>
          runtime.handler(new Request(url, { headers: request.headers, method: request.method, signal })),
        );
        return HttpClientResponse.fromWeb(request, response);
      }),
    ).pipe(HttpClient.mapRequest(HttpClientRequest.prependUrl('http://localhost')));

    yield* Effect.gen(function* useInfrastructureClient() {
      const firstClient = yield* CommerceSearchInfrastructureClient;
      const firstHealth = yield* firstClient.foundation.readiness({});
      const secondClient = yield* CommerceSearchInfrastructureClient;
      const secondHealth = yield* secondClient.foundation.readiness({});

      expect(secondClient).toBe(firstClient);
      expect(Object.keys(firstClient)).toEqual(['foundation']);
      expect(Object.keys(firstClient.foundation)).toEqual(['readiness']);
      expect(secondHealth).toEqual(firstHealth);
      expect(firstHealth).toMatchObject({
        activationDefault: 'inactive',
        marker: {
          appId: ultramodernApiMarker.appId,
          build: ultramodernApiMarker.build,
          buildMarker: ultramodernApiMarker.buildMarker,
          sourceRevision: ultramodernApiMarker.sourceRevision,
          unitId: ultramodernApiMarker.unitId,
        },
        moduleId: 'commerce.search',
        searchPublished: true,
        status: 'full_search_unavailable',
      });
    }).pipe(
      Effect.provideContext(
        yield* Layer.build(CommerceSearchInfrastructureClientLive).pipe(
          Effect.provideService(HttpClient.HttpClient, httpClient),
        ),
      ),
    );

    expect(requests.map(({ method, url }) => ({ method, url }))).toEqual([
      { method: 'GET', url: 'http://localhost/commerce-search/readiness' },
      { method: 'GET', url: 'http://localhost/commerce-search/readiness' },
    ]);
  }),
);
