import { NodeHttpServer } from '@effect/platform-node';
import {
  TenantModuleStateReadUnavailableError,
  TenantModuleStateService,
  TenantServingStatus,
  TenantWorkloadBindingStatus,
} from '@app/core-runtime';
import type { TenantModuleState } from '@app/core-runtime';
import { assembleEffectBffRuntime } from '@modern-js/bff-effect/assembly';
import { PgClient } from '@effect/sql-pg';
import { Context, Deferred, Duration, Effect, Layer } from 'effect';
import { HttpClient, HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http';
import { ConnectionError, SqlError } from 'effect/sql/SqlError';

import {
  publicDocumentsAnswersLive,
  publicDocumentsApiLive,
  publicDocumentsUntracedLive,
} from '../../api/public-documents-server.ts';
import { PublicDocumentsApi } from '../../shared/public-documents-api.ts';
import { PublicDocumentsLive } from '../../src/serving/public-documents.service.ts';
import type { PublicDocuments } from '../../src/serving/public-documents.service.ts';
import { PublicServingConfig } from '../../src/serving/public-serving-config.ts';
import { noRestoreHold } from './restore-hold.fixture.ts';
import type { RestoreHoldLayer } from './restore-hold.fixture.ts';
import type { LifecycleWorld } from './lifecycle-world.fixture.ts';

/*
 * The production public route (#1736) over a service a test supplies: its own module states, restore epoch, deadlines
 * and failing database. The composed production API of this unit is proven separately; here the integration tests drive
 * the same contract and handlers through the web handler and through a real Node HTTP server.
 */

type PgRuntime = LifecycleWorld['runtime'];

/** The assembly production uses for this group, with the service layer supplied by the test. */
export const makePublicDocumentsRuntime = (service: Layer.Layer<PublicDocuments>) =>
  assembleEffectBffRuntime({
    api: PublicDocumentsApi,
    handlers: publicDocumentsApiLive.pipe(Layer.provide(service)),
    transport: publicDocumentsUntracedLive.pipe(Layer.provide(publicDocumentsAnswersLive)),
  });

/**
 * A real Node HTTP server in front of the web handler, served by the platform's own test server layer, and the client
 * of that server. The status line, the headers and the body are judged as bytes on a socket: a body that ends early
 * surfaces to the client as a failed transfer, which it cannot mistake for a file.
 */
export const serveOnSocket = Effect.fnUntraced(function* serveOnSocket(
  handler: (request: Request) => Promise<Response>,
) {
  const context = yield* Layer.build(NodeHttpServer.layerTest);
  const server = Context.get(context, HttpServer.HttpServer);
  yield* server.serve(
    Effect.gen(function* forwardRequest() {
      const request = yield* HttpServerRequest.toWeb(yield* HttpServerRequest.HttpServerRequest);
      return HttpServerResponse.fromWeb(yield* Effect.promise(async () => await handler(request)));
    }),
  );
  return Context.get(context, HttpClient.HttpClient);
});

/** The harness over a real socket with the given service: what an anonymous fetcher reaches, closed with the scope. */
export const servedPublicDocuments = Effect.fnUntraced(function* servedPublicDocuments(
  service: Layer.Layer<PublicDocuments>,
) {
  const runtime = makePublicDocumentsRuntime(service);
  const web = yield* Effect.acquireRelease(
    Effect.sync(() => runtime.createHandler()),
    (created) => Effect.promise(async () => await created.dispose()),
  );
  return yield* serveOnSocket(web.handler);
});

/**
 * Core's module states as the test states them: `stateOf` answers for one Tenant, `undefined` when Core holds no row,
 * and `unreadable` when Core cannot answer.
 */
export const moduleStatesOf = (stateOf: (tenantId: string) => TenantModuleState | 'unreadable' | undefined) =>
  Layer.succeed(TenantModuleStateService, {
    getTenantModuleStates: (tenantId, moduleKeys) =>
      Effect.suspend(() => {
        const state = stateOf(tenantId);
        return state === 'unreadable'
          ? Effect.fail(
              new TenantModuleStateReadUnavailableError({
                code: 'tenant_module_state_read_unavailable',
                reason: 'Tenant module state is temporarily unavailable',
              }),
            )
          : Effect.succeed(state === undefined ? [] : moduleKeys.map((moduleKey) => ({ moduleKey, state })));
      }),
    listActiveTenantModules: () => Effect.succeed([]),
    listTenantModuleStates: () => Effect.succeed([]),
  });

/** Core's answer on whether a Tenant is served, as the test states it. */
export const tenantStatusOf = (served: (tenantId: string) => boolean) =>
  Layer.succeed(TenantServingStatus, { isServed: (tenantId) => Effect.sync(() => served(tenantId)) });

/** Core's answer on whether the publishing identities of a Tenant are still bound, as the test states it. */
export const workloadBindingsOf = (bound: (tenantId: string) => boolean) =>
  Layer.succeed(TenantWorkloadBindingStatus, { allBound: (tenantId) => Effect.sync(() => bound(tenantId)) });

/** The `PublicDocuments` service over one PgClient, with the restore hold and deadline a deployment supplies. */
export const configuredServingLayer = (
  client: PgRuntime,
  config: {
    readonly chunkDeadline?: Duration.Duration;
    readonly databasePoolSize?: number;
    readonly maxConcurrentResponses?: number;
    readonly maxStreamsPerPublication?: number;
    readonly moduleStates?: Layer.Layer<TenantModuleStateService> | undefined;
    readonly responseDeadline?: Duration.Duration;
    readonly restoreHold?: RestoreHoldLayer | undefined;
    readonly tenantStatus?: Layer.Layer<TenantServingStatus> | undefined;
    readonly workloadBindings?: Layer.Layer<TenantWorkloadBindingStatus> | undefined;
  } = {},
) =>
  PublicDocumentsLive.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(PgClient.PgClient, client),
        config.moduleStates ?? moduleStatesOf(() => 'active'),
        config.tenantStatus ?? tenantStatusOf(() => true),
        config.workloadBindings ?? workloadBindingsOf(() => true),
        config.restoreHold ?? noRestoreHold,
        Layer.succeed(PublicServingConfig, {
          chunkDeadline: config.chunkDeadline ?? Duration.seconds(30),
          // The test world's runtime pool holds four connections: three streams leave one for the gate and lookups.
          databasePoolSize: config.databasePoolSize ?? 4,
          maxConcurrentResponses: config.maxConcurrentResponses ?? 3,
          maxStreamsPerPublication: config.maxStreamsPerPublication ?? 3,
          responseDeadline: config.responseDeadline ?? Duration.seconds(30),
        }),
      ),
    ),
  );

/** The same service for a test whose numbers are a valid configuration. */
export const servingLayer = (...options: Parameters<typeof configuredServingLayer>) =>
  configuredServingLayer(...options).pipe(Layer.orDie);

/** A database that stops answering once `down.value` is set: the two calls the service makes fail like an outage. */
export const outageOf = (client: PgRuntime, down: { value: boolean }): PgRuntime => {
  const outage = new SqlError({ reason: new ConnectionError({ cause: 'connection lost', operation: 'test' }) });
  const wrapped: PgRuntime = Object.create(client);
  Object.defineProperties(wrapped, {
    reserve: { value: Effect.suspend(() => (down.value ? Effect.fail(outage) : client.reserve)) },
    unsafe: {
      value: (statement: string, params?: readonly unknown[]) =>
        Effect.suspend(() => (down.value ? Effect.fail(outage) : client.unsafe(statement, params))),
    },
  });
  return wrapped;
};

/**
 * A database whose snapshot never answers the document lookup: the first statement that names `find_public_document`
 * announces itself on `started` and then waits for ever, so a test can interrupt a request that already holds its
 * reserved connection and an open transaction but has no document yet.
 */
export const stallingLookupOf = (client: PgRuntime, started: Deferred.Deferred<boolean>): PgRuntime => {
  const wrapped: PgRuntime = Object.create(client);
  Object.defineProperty(wrapped, 'reserve', {
    value: client.reserve.pipe(
      Effect.map((connection) => {
        const stalling: typeof connection = Object.create(connection);
        Object.defineProperty(stalling, 'executeValues', {
          value: (statement: string, params: readonly unknown[]) =>
            statement.includes('find_public_document')
              ? Deferred.succeed(started, true).pipe(Effect.andThen(Effect.never))
              : connection.executeValues(statement, params),
        });
        return stalling;
      }),
    ),
  });
  return wrapped;
};
