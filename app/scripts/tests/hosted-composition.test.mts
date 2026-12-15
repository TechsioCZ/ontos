import { NodeHttpServer } from '@effect/platform-node';
import { ConfigProvider, Context, Effect, Layer } from 'effect';
import { FetchHttpClient, HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http';
import { NetAddress } from 'effect/net';
import { assert, expect, it } from 'effect-rstest';

import { governedSharedSingletonPackages } from '../../module-federation.shared.ts';
import {
  ActiveApplicationCompositionConfigLive,
  ActiveApplicationCompositionService,
  loadActiveApplicationComposition,
} from '../../packages/core-runtime/src/modules/active-application-composition.ts';
import { ActiveApplicationCompositionSourceLive } from '../../packages/core-runtime/src/modules/active-application-composition-source.node.ts';
import { moduleReleaseFetch } from '../../packages/core-runtime/src/http/unit-service-fetch.node.ts';
import { makeModuleContractFixture } from '../../packages/core-runtime/src/testing/module-contract.ts';
import { encodeActiveApplicationCompositionSnapshot } from '../active-application-composition.mts';
import { ActiveApplicationCompositionObservationError } from '../application-artifact.mts';
import { observeHostedComposition } from '../hosted-composition.mts';
import { createShellRuntimeContract } from '../ontos-shell-runtime-contract.ts';

const serveDocuments = Effect.fn('serveDocuments')(function* serve(documents: ReadonlyMap<string, string>) {
  const app = HttpServerRequest.HttpServerRequest.pipe(
    Effect.map(({ url }) => {
      const body = documents.get(url);
      return HttpServerResponse.text(body ?? '', {
        contentType: 'application/json',
        status: body === undefined ? 404 : 200,
      });
    }),
  );
  const context = yield* Layer.build(HttpServer.serve(app).pipe(Layer.provideMerge(NodeHttpServer.layerTest)));
  const { address } = Context.get(context, HttpServer.HttpServer);
  if (!NetAddress.isInetAddress(address)) {
    return yield* Effect.die('Expected TCP');
  }
  return address.port;
});

it.live('loads one same-origin release through the Node consumer and reaches its private owner', () =>
  Effect.gen(function* hostedRelease() {
    const shellFiles = new Map([
      ['/.well-known/ontos-shell-runtime.json', JSON.stringify(createShellRuntimeContract('shell-build'))],
      [
        '/mf-manifest.json',
        JSON.stringify({
          exposes: [],
          name: 'shellSuperApp',
          shared: governedSharedSingletonPackages.map((name) => ({ name, requiredVersion: '1.0.0', singleton: true })),
        }),
      ],
    ]);
    const files = new Map([
      [
        '/.well-known/ontos-module-manifest.json',
        JSON.stringify(makeModuleContractFixture({ appId: 'catalog', moduleId: 'catalog.products' })),
      ],
      ['/catalog-api/items?page=1', '["item"]'],
    ]);
    const privateFiles = new Map<string, string>();
    const shellPort = yield* serveDocuments(shellFiles);
    const ownerPort = yield* serveDocuments(files);
    const controlPort = yield* serveDocuments(privateFiles);
    const observe = observeHostedComposition({
      modules: [{ appId: 'catalog', browser: false, port: ownerPort }],
      publicOrigin: 'https://app.example',
      shellPort,
    });
    const snapshot = yield* observe;
    privateFiles.set('/active', yield* encodeActiveApplicationCompositionSnapshot(snapshot));
    const runtime = ActiveApplicationCompositionConfigLive.pipe(
      Layer.provide(ActiveApplicationCompositionSourceLive),
      Layer.provide(
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({
            ONTOS_ACTIVE_APPLICATION_COMPOSITION_URL: `http://127.0.0.1:${controlPort}/active`,
          }),
        ),
      ),
    );
    const loaded = yield* ActiveApplicationCompositionService.pipe(
      Effect.flatMap(loadActiveApplicationComposition),
      Effect.provide(runtime),
    );
    const [module] = loaded.composition.modules;
    assert.isDefined(module, 'Missing catalog');
    expect(module.contract.url).toBe('https://app.example/_m/catalog/.well-known/ontos-module-manifest.json');
    expect(loaded.composition.shell.federationManifest.url).toBe('https://app.example/mf-manifest.json');
    const response = yield* moduleReleaseFetch(new Request('https://app.example/catalog-api/items?page=1'), module);
    expect(yield* Effect.promise(() => response.json())).toEqual(['item']);
    files.delete('/.well-known/ontos-module-manifest.json');
    const failure = yield* Effect.flip(observe);
    expect(failure).toBeInstanceOf(ActiveApplicationCompositionObservationError);
    expect(failure).toHaveProperty('appId', 'catalog');
  }).pipe(Effect.scoped, Effect.provide(FetchHttpClient.layer)),
);
