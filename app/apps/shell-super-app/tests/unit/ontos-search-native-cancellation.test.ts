// @rstest-environment node
import type { ApplicationCompositionModule } from '@app/core-runtime';
import { makeModuleContractFixture } from '@app/core-runtime/testing/module-contract';
import { moduleReleaseFetch } from '@app/core-runtime/unit-service-fetch';
import { PartyRegistrySearchClientLive } from '@app/party-registry/apis/search/client';
import { partyResourceDescriptor } from '@app/party-registry/resources/party';
import { Context, Deferred, Effect, Fiber, Layer, Redacted, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { HttpClient } from 'effect/http';
import { TestClock } from 'effect/testing';

import { CapturedShellCompositionCatalog } from '../../api/modules/captured-shell-catalog.ts';
import { makeInstalledModuleCatalogLoader } from '../../api/modules/installed-module-catalog.ts';
import { ShellProviderUnavailableError } from '../../api/ontos-search/provider-contracts.ts';
import { OntosSearchReleaseFetch } from '../../api/ontos-search/release-fetch.ts';
import {
  OntosSearchGateway,
  OntosSearchGatewayLive,
  OntosSearchNativeHttpClientLive,
} from '../../api/ontos-search/transport.ts';
import { makeCompositionSnapshot, sealComposition } from '../fixtures/application-composition.ts';

const http = process.getBuiltinModule('node:http');
const { Readable } = process.getBuiltinModule('node:stream');
const { pipeline } = process.getBuiltinModule('node:stream/promises');
type OwnerServer = ReturnType<typeof http.createServer>;
type OwnerRequest = Parameters<NonNullable<Parameters<typeof http.createServer>[1]>>[0];
type OwnerResponse = Parameters<NonNullable<Parameters<typeof http.createServer>[1]>>[1];

const listenOwner = Effect.callback<{ readonly baseUrl: string; readonly server: OwnerServer }, Error>((resume) => {
  const server = http.createServer((request, response) => {
    request.resume();
    response.writeHead(200, { 'content-type': 'application/json' });
    response.write('[');
  });
  const onError = (error: Error) => resume(Effect.fail(error));
  server.once('error', onError);
  server.listen(0, '127.0.0.1', () => {
    server.off('error', onError);
    resume(
      Schema.decodeUnknownEffect(Schema.Struct({ port: Schema.Number }))(server.address()).pipe(
        Effect.map(({ port }) => ({ baseUrl: `http://127.0.0.1:${port}/`, server })),
      ),
    );
  });
  return Effect.sync(() => {
    server.closeAllConnections();
    server.close();
  });
});

const closeOwner = ({ server }: { readonly server: OwnerServer }) =>
  Effect.callback<true>((resume) => {
    server.closeAllConnections();
    server.close(() => resume(Effect.succeed(true)));
  }).pipe(Effect.timeout('2 seconds'), Effect.orDie, TestClock.withLive);

const awaitOwnerResponse = (server: OwnerServer) =>
  Effect.callback<OwnerResponse>((resume) => {
    const onRequest = (_request: OwnerRequest, response: OwnerResponse) => resume(Effect.succeed(response));
    server.once('request', onRequest);
    return Effect.sync(() => {
      server.off('request', onRequest);
    });
  });

const awaitBodyClose = (response: OwnerResponse) =>
  Effect.callback<true>((resume) => {
    const onClose = () => resume(Effect.succeed(true));
    response.once('close', onClose);
    return Effect.sync(() => {
      response.off('close', onClose);
    });
  });

const awaitSocketClose = (response: OwnerResponse) =>
  Effect.callback<true>((resume) => {
    const { socket } = response;
    if (socket === null) {
      resume(Effect.die('Native cancellation owner lost its socket before the deadline'));
      return Effect.void;
    }
    const onClose = () => resume(Effect.succeed(true));
    socket.once('close', onClose);
    return Effect.sync(() => {
      socket.off('close', onClose);
    });
  });

const writeLateChunk = (response: OwnerResponse) =>
  Effect.tryPromise(() => pipeline(Readable.from([' ']), response, { end: false }));

const makeOwnerFixture = Effect.gen(function* makeOwnerFixture() {
  const owner = yield* Effect.acquireRelease(
    listenOwner.pipe(Effect.timeout('2 seconds'), TestClock.withLive),
    closeOwner,
  );
  const base = makeModuleContractFixture({ appId: 'party-registry', moduleId: 'party.registry' });
  const contract = {
    ...base,
    manifest: {
      ...base.manifest,
      publicSurface: {
        ...base.manifest.publicSurface,
        resourceTypes: [partyResourceDescriptor],
        search: [
          {
            accessFiltering: 'tenant_scope',
            accessKey: 'party.registry.party.search',
            key: 'party.registry.parties',
            legalEntityScope: 'optional',
            owningModuleId: 'party.registry',
            resourceType: 'party.registry.party',
            tenantPermission: 'read_party_identity',
          },
        ],
        shellContributions: {
          ...base.manifest.publicSurface.shellContributions,
          search: [
            {
              accessDeclaration: {
                key: 'party.registry.party.search',
                kind: 'read',
                modes: ['run'],
                placement: { group: 'search', level: 'basic' },
                risk: 'sensitive',
                selectors: ['all'],
              },
              contributionKey: 'party.registry.search.parties',
              entrypoint: {
                access: 'read',
                authorization: { kind: 'protected' },
                entrypointKey: 'party.registry.search.parties',
                moduleKey: 'party.registry',
                role: 'search',
                scope: 'tenant',
              },
              searchKey: 'party.registry.parties',
            },
          ],
        },
      },
    },
  };
  const snapshot = yield* makeCompositionSnapshot([contract]);
  const composition = sealComposition({
    ...snapshot.composition,
    modules: snapshot.composition.modules.map((module): ApplicationCompositionModule => ({
      ...module,
      backend: { baseUrl: owner.baseUrl, transport: 'node-http' },
    })),
  });
  const catalog = yield* makeInstalledModuleCatalogLoader(Effect.succeed({ ...snapshot, composition }));
  const headersReceived = yield* Deferred.make<true>();
  return { catalog, headersReceived, owner };
});

class NativeOwnerFixture extends Context.Service<NativeOwnerFixture, Effect.Success<typeof makeOwnerFixture>>()(
  '@app/shell-super-app/tests/unit/ontos-search-native-cancellation/NativeOwnerFixture',
) {}

const ownerFixtureLayer = Layer.effect(NativeOwnerFixture, makeOwnerFixture);
const observedTransport = Layer.effect(
  OntosSearchReleaseFetch,
  NativeOwnerFixture.pipe(
    Effect.map(({ headersReceived }) => ({
      // Observe real network completion, without replacing the response, body or request signal.
      fetch: Effect.fn('OntosSearchNativeCancellationTest.fetch')((...input: Parameters<typeof moduleReleaseFetch>) =>
        moduleReleaseFetch(...input).pipe(Effect.tap(() => Deferred.succeed(headersReceived, true))),
      ),
    })),
  ),
);
const nativeLayer = OntosSearchNativeHttpClientLive.pipe(Layer.provide(observedTransport));
const ownerClientLayer = PartyRegistrySearchClientLive.pipe(Layer.provide(nativeLayer));
const gatewayLayer = OntosSearchGatewayLive.pipe(Layer.provide(ownerClientLayer));
const testRoot = Layer.mergeAll(
  gatewayLayer,
  Layer.effect(CapturedShellCompositionCatalog, NativeOwnerFixture.pipe(Effect.map(({ catalog }) => catalog))),
  Layer.succeed(HttpClient.TracerPropagationEnabled, false),
).pipe(Layer.provideMerge(ownerFixtureLayer));

it.layer(testRoot)('native Search socket cancellation', (suite) => {
  suite.effect('aborts the real owner socket at the whole-body deadline despite a late native-network chunk', () =>
    Effect.gen(function* cancelsNativeOwnerResponse() {
      const { catalog, headersReceived, owner } = yield* NativeOwnerFixture;
      const requestFinished = yield* Deferred.make<true>();
      const gateway = yield* OntosSearchGateway;
      const responseFiber = yield* awaitOwnerResponse(owner.server).pipe(Effect.forkChild({ startImmediately: true }));
      const release = yield* Effect.fromNullishOr(
        catalog.composition.modules.find((module) => module.moduleId === 'party.registry'),
      );
      const requestFiber = yield* gateway
        .search({
          appId: 'party-registry',
          authorization: Redacted.make('Bearer native-cancellation-test'),
          catalog,
          compositionRevision: catalog.composition.revision,
          contributionKey: 'party.registry.search.parties',
          correlationId: 'native-cancellation-test',
          moduleId: 'party.registry',
          query: 'canonical',
          release,
          resourceType: 'party.registry.party',
          searchKey: 'party.registry.parties',
        })
        .pipe(
          Effect.onExit(() => Deferred.succeed(requestFinished, true)),
          Effect.forkChild,
        );
      const response = yield* Fiber.join(responseFiber).pipe(Effect.timeout('2 seconds'), TestClock.withLive);
      const bodyCloseFiber = yield* awaitBodyClose(response).pipe(Effect.forkChild({ startImmediately: true }));
      const socketCloseFiber = yield* awaitSocketClose(response).pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(headersReceived).pipe(Effect.timeout('2 seconds'), TestClock.withLive);

      yield* TestClock.adjust('29 seconds');
      expect(yield* Deferred.isDone(requestFinished)).toBe(false);
      expect(response.destroyed).toBe(false);
      yield* writeLateChunk(response).pipe(Effect.timeout('2 seconds'), TestClock.withLive);
      yield* TestClock.adjust('1 second');

      const failure = yield* Fiber.join(requestFiber).pipe(
        Effect.flip,
        Effect.timeout('2 seconds'),
        TestClock.withLive,
      );
      expect(Schema.is(ShellProviderUnavailableError)(failure)).toBe(true);
      // These are actual peer close events, observed before cleanup can destroy any server connections.
      yield* Fiber.join(bodyCloseFiber).pipe(Effect.timeout('2 seconds'), TestClock.withLive);
      yield* Fiber.join(socketCloseFiber).pipe(Effect.timeout('2 seconds'), TestClock.withLive);
      expect(response.destroyed).toBe(true);
      expect(response.writableEnded).toBe(false);
    }),
  );
});
