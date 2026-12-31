import { NodeHttpServer } from '@effect/platform-node';
import { ConfigProvider, Context, Effect, Layer, Schema } from 'effect';
import { FetchHttpClient, HttpClient, HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http';
import { expect, it } from 'effect-rstest';
import {
  ActiveApplicationCompositionConfigLive,
  ActiveApplicationCompositionService,
  ActiveApplicationCompositionSnapshotSchema,
  loadActiveApplicationComposition,
} from '@app/core-runtime';
import { ActiveApplicationCompositionSourceLive } from '@app/core-runtime/modules/active-application-composition-source';

import { ultramodernApiMarker } from '../../shared/ultramodern-build.ts';
import { makeEnrollmentApplicationCompositionSnapshot } from '../support/enrollment-application-composition.ts';
import { servePurchaseFixtureHttpServer } from '../support/purchase-fixture-http-server.ts';
import { makeOwnerPlacement } from '../support/preproposal-basis-native.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

it.layer(FetchHttpClient.layer, { excludeTestServices: true })((suite) => {
  suite.effect('owner placement announces its own keep-alive while preserving end-to-end response content', () =>
    Effect.gen(function* honestPlacementConnection() {
      const ownerLayer = yield* Layer.build(NodeHttpServer.layerTest);
      const owner = Context.get(ownerLayer, HttpServer.HttpServer);
      yield* owner.serve(
        Effect.succeed(
          HttpServerResponse.text('owner response body', {
            headers: {
              connection: 'keep-alive, x-owner-hop, X-SECOND-HOP',
              'keep-alive': 'timeout=65',
              'x-end-to-end': 'retained-owner-value',
              'x-owner-hop': 'owner-connection-only',
              'x-second-hop': 'also-owner-connection-only',
            },
            status: 207,
          }),
        ),
      );
      const address = yield* Schema.decodeUnknownEffect(Schema.Struct({ port: Schema.Int }))(owner.address);
      const placement = yield* makeOwnerPlacement('commerce-customer-context', true);
      yield* placement.bind(address.port);
      const client = yield* HttpClient.HttpClient;
      const direct = yield* client.get(`http://127.0.0.1:${address.port}/owner-response`);
      expect(direct.headers['keep-alive']).toBe('timeout=65');
      expect(yield* direct.text).toBe('owner response body');
      const response = yield* client.get(`${placement.origin}/owner-response`);
      expect(response.status).toBe(207);
      expect(response.headers['connection']).toBe('keep-alive');
      expect(response.headers['keep-alive']).toBe('timeout=5');
      expect(response.headers['x-owner-hop']).toBeUndefined();
      expect(response.headers['x-second-hop']).toBeUndefined();
      expect(response.headers['x-end-to-end']).toBe('retained-owner-value');
      expect(yield* response.text).toBe('owner response body');
    }),
  );
});

it.layer(NodeHttpServer.layerTest, { excludeTestServices: true })('purchase fixture HTTP isolation', (test) => {
  test.effect('routes Catalog and composition requests through one root-owned listener without collisions', () =>
    Effect.gen(function* composedFixtureServer() {
      const snapshot = yield* makeEnrollmentApplicationCompositionSnapshot(ultramodernApiMarker.buildMarker, []);
      let catalogCalls = 0;
      const source = yield* servePurchaseFixtureHttpServer(
        snapshot,
        Effect.gen(function* catalogRequest() {
          const request = yield* HttpServerRequest.HttpServerRequest;
          const body = yield* request.json;
          expect(body).toEqual({ kind: 'catalog' });
          catalogCalls += 1;
          return HttpServerResponse.text('catalog');
        }),
      );
      if (!Schema.is(Schema.Struct({ port: Schema.Number }))(source.address)) {
        return yield* Effect.die('Fixture server requires a TCP address');
      }
      const sourcePort = source.address.port;
      const document = yield* Schema.encodeEffect(Schema.fromJsonString(ActiveApplicationCompositionSnapshotSchema))(
        snapshot,
      );
      const sourceResponse = yield* Effect.promise(() => fetch(`http://127.0.0.1:${sourcePort}/active-composition`));
      expect(sourceResponse.status).toBe(200);
      expect(yield* Effect.promise(() => sourceResponse.text())).toBe(document);
      expect(catalogCalls).toBe(0);
      const sourceConfiguration = ConfigProvider.layer(
        ConfigProvider.fromUnknown({
          ONTOS_ACTIVE_APPLICATION_COMPOSITION_URL: `http://127.0.0.1:${sourcePort}/active-composition`,
        }),
      );
      const compositionLayer = ActiveApplicationCompositionConfigLive.pipe(
        Layer.provide(ActiveApplicationCompositionSourceLive.pipe(Layer.provide(FetchHttpClient.layer))),
        Layer.provide(sourceConfiguration),
      );
      const compositionContext = yield* Layer.build(compositionLayer);
      const loaded = yield* loadActiveApplicationComposition(
        Context.get(compositionContext, ActiveApplicationCompositionService),
      );
      expect(loaded.composition.revision).toBe(snapshot.composition.revision);
      const catalogResponse = yield* Effect.promise(() =>
        fetch(`http://127.0.0.1:${sourcePort}/reads/current-payment-terms`, {
          body: '{"kind":"catalog"}',
          headers: { 'content-type': 'application/json' },
          method: 'POST',
        }),
      );
      expect(catalogResponse.status).toBe(200);
      expect(yield* Effect.promise(() => catalogResponse.text())).toBe('catalog');
      expect(catalogCalls).toBe(1);
      const missing = yield* Effect.promise(() => fetch(`http://127.0.0.1:${sourcePort}/unknown`));
      expect(missing.status).toBe(404);
      expect(catalogCalls).toBe(1);
      return yield* Effect.void;
    }).pipe(withStandInDatabaseClock),
  );
});
