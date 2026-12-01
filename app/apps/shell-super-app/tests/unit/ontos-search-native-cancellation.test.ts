// @rstest-environment node
import type { ApplicationCompositionModule } from '@app/core-runtime';
import { makeModuleContractFixture } from '@app/core-runtime/testing/module-contract';
import { moduleReleaseApiBaseUrl, moduleReleaseFetch } from '@app/core-runtime/unit-service-fetch';
import { loadPartiesClientWithAuthorization } from '@app/party-registry/api/client';
import { GovernedClientTransport } from '@app/shared-contracts/client-transport';
import { Deferred, Effect, Fiber, Layer, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { HttpClientError } from 'effect/http';
import { TestClock } from 'effect/testing';

import { makeInstalledModuleCatalogLoader } from '../../api/modules/installed-module-catalog.ts';
import { OntosSearchReleaseFetch } from '../../api/ontos-search/release-fetch.ts';
import { OntosSearchGateway, OntosSearchGatewayLive } from '../../api/ontos-search/transport.ts';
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

it.effect('aborts the real owner socket at the whole-body deadline despite a late native-network chunk', () =>
  Effect.gen(function* cancelsNativeOwnerResponse() {
    const owner = yield* Effect.acquireRelease(
      listenOwner.pipe(Effect.timeout('2 seconds'), TestClock.withLive),
      closeOwner,
    );
    const contract = makeModuleContractFixture({ appId: 'party-registry', moduleId: 'party.registry' });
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
    const requestFinished = yield* Deferred.make<true>();
    // Observe real transport completion only; do not replace its response, body, signal or network.
    const observedTransport = Layer.succeed(OntosSearchReleaseFetch, {
      fetch: Effect.fn('OntosSearchNativeCancellationTest.fetch')((...input: Parameters<typeof moduleReleaseFetch>) =>
        moduleReleaseFetch(...input).pipe(Effect.tap(() => Deferred.succeed(headersReceived, true))),
      ),
    });
    const gateway = yield* OntosSearchGateway.pipe(
      Effect.provide(OntosSearchGatewayLive.pipe(Layer.provide(observedTransport))),
    );
    const responseFiber = yield* awaitOwnerResponse(owner.server).pipe(Effect.forkChild({ startImmediately: true }));
    const requestFiber = yield* loadPartiesClientWithAuthorization(
      { query: 'canonical' },
      'Bearer native-cancellation-test',
      'native-cancellation-test',
      {
        baseUrl: moduleReleaseApiBaseUrl(contract.deployment.appId, contract.deployment.buildMarker),
        compositionRevision: composition.revision,
      },
    ).pipe(
      Effect.provideService(GovernedClientTransport, gateway.nativeClientForCatalog(catalog)),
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

    const failure = yield* Fiber.join(requestFiber).pipe(Effect.flip, Effect.timeout('2 seconds'), TestClock.withLive);
    expect(HttpClientError.isHttpClientError(failure)).toBe(true);
    // These are actual peer close events, observed before cleanup can destroy any server connections.
    yield* Fiber.join(bodyCloseFiber).pipe(Effect.timeout('2 seconds'), TestClock.withLive);
    yield* Fiber.join(socketCloseFiber).pipe(Effect.timeout('2 seconds'), TestClock.withLive);
    expect(response.destroyed).toBe(true);
    expect(response.writableEnded).toBe(false);
  }),
);
