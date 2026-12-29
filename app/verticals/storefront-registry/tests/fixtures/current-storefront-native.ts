import { Reactivity } from 'effect/reactivity';
import { PgClient } from '@effect/sql-pg';
import { Hex } from 'effect/encoding';
import { storefrontRegistryRegistration } from '../../vertical.registration.ts';
import { storefrontRegistryManifest } from '../../vertical.manifest.ts';
import { HttpApi } from 'effect/http-api';
import { resolveEffectBffModuleHandler } from '@modern-js/bff-effect/effect';
import type { DatabaseConnectionPair, TrustedPrincipalContext } from '@app/core-runtime';
import {
  canonicalOntosPublicApiKey,
  extractVerticalRuntimeSafeDescriptors,
  OntosModuleDeploymentContractSchema,
  ActionRuntime,
  ReadRuntime,
  DatabaseConfig,
  defineDatabaseIdentityEnrollment,
  makeDatabaseIdentityEnrollmentLive,
  parseDatabaseConnectionPair,
  ContextAccessLive,
  CorePersistenceLive,
  TenantModuleStateServiceLive,
  OwnerAuthorizationOverlay,
  makeActionRuntimeLive,
  makeReadRuntimeLive,
  DATABASE_POOLS,
  CoreDatabasePool,
} from '@app/core-runtime';
import {
  AccessDecisionLive,
  AccessEnforcementPortsLive,
  ActionPermissionLive,
  ActionRepositoryLive,
  ModuleEntrypointGatewayLive,
  ModuleStateGateLive,
  OperationalScopeResolverLive,
  TenantIntentLoaderLive,
} from '@app/core-runtime/actions/runtime-wiring';
import { OwnerActionApprovals, makeOwnerActionApprovalsLive } from '@app/core-runtime/access/approvals/owner-runtime';
import { ActiveApplicationCompositionConfigLive } from '@app/core-runtime/modules/active-application-composition';
import { ActiveApplicationCompositionSourceLive } from '@app/core-runtime/modules/active-application-composition-source';
import { defineEffectBff, dispatchEffectBffRequest } from '@modern-js/bff-effect/effect-edge';
import {
  Array as EffectArray,
  ConfigProvider,
  Context,
  Duration,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  Redacted,
  Ref,
  Schema,
  Stream,
} from 'effect';
import { Digest } from 'effect/crypto';

import { NodeCrypto, NodeHttpServer } from '@effect/platform-node';
import { ChildProcess } from 'effect/process';
import { FetchHttpClient, HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http';
import {
  GatewayAssertionRedemptionDatabaseLive,
  GatewayAssertionRedemptionLive,
  gatewayAssertionRedemptionPgClient,
} from '../../api/auth/gateway-assertion-redemption.ts';
import { storefrontRegistryApiRuntimeFromContext } from '../../api/index.ts';
import { storefrontRegistryApiContract } from '../../shared/api.ts';
import { ultramodernApiMarker, ultramodernDeliveryUnit } from '../../shared/ultramodern-build.ts';

import type { RegisterStorefrontApplicationPayloadSchema } from '../../shared/actions/register-storefront-application.ts';
import { registerStorefrontApplicationAction } from '../../src/actions/register-storefront-application.action.ts';
import { withUnrecordedStaffWrites } from '../support/unrecorded-staff-writers.ts';

export class CurrentStorefrontNativeFixtureError extends Schema.TaggedError<CurrentStorefrontNativeFixtureError>()(
  'CurrentStorefrontNativeFixtureError',
  { cause: Schema.Defect().pipe(Schema.Redacted, Schema.optionalKey), reason: Schema.String },
) {}

// The Registry shares the Core request/issuer identities and declares no owner-specific database role.
const databaseIdentitiesLive = makeDatabaseIdentityEnrollmentLive(defineDatabaseIdentityEnrollment([]));

const unavailable = (cause?: unknown) =>
  new CurrentStorefrontNativeFixtureError({
    cause: Redacted.make(cause),
    reason: 'The scoped Registry test fixture is unavailable',
  });
const configurationSchema = Schema.Struct({
  compositionSourceUrl: Schema.URLFromString,
  issuer: Schema.URLFromString,
  publicJwks: Schema.String.check(Schema.isMinLength(1)),
});
export interface CurrentStorefrontNativeFixtureOptions {
  readonly compositionRevision: string;
  readonly compositionSourceUrl: string;
  readonly issuer: string;
  readonly principal: TrustedPrincipalContext;
  readonly publicJwks: string;
  readonly storefrontAppId: string;
}

/**
 * Owner-local component fixture. The real verifier and native Read runtime consume each assertion.
 * Replay protection uses the actual owner-native durable redemption adapter in the owned database.
 * Database migration and exact resource grants remain with the caller's owned test infrastructure.
 */
export const makeCurrentStorefrontNativeFixture = Effect.fn('CurrentStorefrontNativeFixture.make')(
  function* makeCurrentStorefrontNativeFixture(options: CurrentStorefrontNativeFixtureOptions) {
    const configuration = yield* Schema.decodeUnknownEffect(configurationSchema)(options).pipe(
      Effect.mapError(unavailable),
    );
    if (!/^[a-f0-9]{64}$/u.test(options.compositionRevision) || options.storefrontAppId.length === 0) {
      return yield* unavailable();
    }
    const inheritedConfiguration = yield* ConfigProvider.ConfigProvider;
    const provider = ConfigProvider.orElse(
      ConfigProvider.fromEnvRecord({
        ONTOS_ACTIVE_APPLICATION_COMPOSITION_URL: configuration.compositionSourceUrl.href,
        ONTOS_GATEWAY_ISSUER: options.issuer,
        ONTOS_GATEWAY_PUBLIC_JWKS: options.publicJwks,
      }),
      inheritedConfiguration,
    );
    const inheritedOverlay = yield* Effect.serviceOption(OwnerAuthorizationOverlay);
    const overlay = Option.isSome(inheritedOverlay)
      ? Layer.succeed(OwnerAuthorizationOverlay, inheritedOverlay.value)
      : Layer.empty;
    const persistence = CorePersistenceLive.pipe(
      Layer.provide(Layer.succeed(CoreDatabasePool, DATABASE_POOLS.ownerRequest)),
    );
    const states = TenantModuleStateServiceLive.pipe(Layer.provide(persistence));
    const gate = ModuleStateGateLive.pipe(Layer.provide(states));
    const gateway = ModuleEntrypointGatewayLive.pipe(Layer.provide(gate));
    const accessEnforcement = AccessDecisionLive.pipe(
      Layer.provideMerge(AccessEnforcementPortsLive),
      Layer.provide(TenantIntentLoaderLive),
      Layer.provide(persistence),
    );
    const resolver = OperationalScopeResolverLive.pipe(
      Layer.provide(Layer.mergeAll(persistence, ContextAccessLive, accessEnforcement)),
    );
    const source = ActiveApplicationCompositionSourceLive.pipe(
      Layer.provide(
        FetchHttpClient.layer.pipe(
          Layer.provide(Layer.succeed(FetchHttpClient.RequestInit, { cache: 'no-store', redirect: 'manual' })),
        ),
      ),
    );
    const composition = ActiveApplicationCompositionConfigLive.pipe(Layer.provideMerge(source));
    const common = Layer.mergeAll(
      persistence,
      ContextAccessLive,
      gate,
      gateway,
      resolver,
      composition,
      overlay,
      accessEnforcement,
    );
    const ownerApprovals = makeOwnerActionApprovalsLive(ultramodernDeliveryUnit, storefrontRegistryRegistration).pipe(
      Layer.provide(common),
    );
    // The Registry creates both runtimes from its own published registration and compiled release.
    const runtimes = Layer.mergeAll(
      makeActionRuntimeLive(ultramodernDeliveryUnit, storefrontRegistryRegistration).pipe(
        Layer.provideMerge(ownerApprovals),
        Layer.provide(Layer.mergeAll(common, ActionRepositoryLive, ActionPermissionLive)),
      ),
      makeReadRuntimeLive(ultramodernDeliveryUnit, storefrontRegistryRegistration).pipe(Layer.provide(common)),
    ).pipe(Layer.provide(NodeCrypto.layer), Layer.provide(databaseIdentitiesLive));
    const ownerContext = yield* Layer.build(runtimes).pipe(
      Effect.provideService(ConfigProvider.ConfigProvider, provider),
    );
    const actionRuntime = Context.get(ownerContext, ActionRuntime);
    const readRuntime = Context.get(ownerContext, ReadRuntime);
    const closed = yield* Ref.make(false);
    yield* Effect.addFinalizer(() => Ref.set(closed, true));
    const redemption = yield* Layer.build(
      GatewayAssertionRedemptionLive.pipe(
        Layer.provide(GatewayAssertionRedemptionDatabaseLive),
        Layer.provide(PgClient.layerFrom(gatewayAssertionRedemptionPgClient)),
        Layer.provide(Reactivity.layer),
        Layer.provide(databaseIdentitiesLive),
      ),
    );
    // Static imports describe the owner runtime; acquire it only after validated fixture setup.
    const runtime = yield* storefrontRegistryApiRuntimeFromContext.pipe(
      Effect.provideService(ReadRuntime, readRuntime),
      Effect.provideService(ActionRuntime, actionRuntime),
      Effect.provideService(OwnerActionApprovals, Context.get(ownerContext, OwnerActionApprovals)),
      Effect.provideContext(redemption),
      withUnrecordedStaffWrites,
      Effect.catchDefect((cause) => Effect.fail(unavailable(cause))),
      Effect.timeoutOrElse({ duration: Duration.seconds(10), orElse: () => Effect.fail(unavailable()) }),
    );
    const configured = defineEffectBff({
      api: runtime.api,
      layer: runtime.layer.pipe(
        Layer.provide(
          Layer.succeed(
            ConfigProvider.ConfigProvider,
            ConfigProvider.fromEnvRecord({
              ONTOS_ACTIVE_APPLICATION_COMPOSITION_URL: configuration.compositionSourceUrl.href,
              ONTOS_GATEWAY_ISSUER: options.issuer,
              ONTOS_GATEWAY_PUBLIC_JWKS: options.publicJwks,
            }),
          ),
        ),
      ),
    });
    const handler = yield* Effect.acquireRelease(
      Effect.promise(resolveEffectBffModuleHandler.bind(undefined, { default: configured }, {})).pipe(
        Effect.flatMap((value) => (value === null ? Effect.fail(unavailable()) : Effect.succeed(value))),
      ),
      (value) => (value.dispose === undefined ? Effect.void : Effect.promise(value.dispose).pipe(Effect.orDie)),
    );
    const ensureOpen = Ref.get(closed).pipe(
      Effect.flatMap((current) => (current ? Effect.fail(unavailable()) : Effect.void)),
    );
    return Object.freeze({
      dispatch: (request: Request) =>
        ensureOpen.pipe(
          Effect.andThen(
            Effect.tryPromise({
              catch: unavailable,
              try: dispatchEffectBffRequest.bind(
                undefined,
                handler.handler,
                request,
                new URL(request.url).pathname.startsWith(`${storefrontRegistryApiContract.apiPrefix}/`)
                  ? { prefix: storefrontRegistryApiContract.apiPrefix }
                  : {},
              ),
            }).pipe(Effect.timeoutOrElse({ duration: Duration.seconds(10), orElse: () => Effect.fail(unavailable()) })),
          ),
        ),
      register: Effect.fn('CurrentStorefrontNativeFixture.register')(function* register(
        input: typeof RegisterStorefrontApplicationPayloadSchema.Encoded,
      ) {
        yield* ensureOpen;
        if (input.storefrontAppId !== options.storefrontAppId) {
          return yield* unavailable();
        }
        return yield* actionRuntime
          .runAction({
            payload: input,
            principal: options.principal,
            registration: registerStorefrontApplicationAction,
            transport: {
              correlationId: 'registry-native-register',
              idempotencyKey: `registry-native:${options.storefrontAppId}`,
            },
          })
          .pipe(withUnrecordedStaffWrites);
      }),
    });
  },
);

interface RegistryNativeConnectionOptions {
  readonly adminConnectionString: Redacted.Redacted;
  readonly runtimeConnectionString: Redacted.Redacted;
}

/** Allocate the receiving address before sealing the immutable cross-owner test composition. */
const compareFixtureApiKeys = (left: string, right: string): -1 | 0 | 1 => {
  const compared = left.localeCompare(right);
  if (compared < 0) {
    return -1;
  }
  if (compared > 0) {
    return 1;
  }
  return 0;
};
const fixtureDigest = Effect.fn('SourceOwnerFixture.digest')(function* digest(document: string) {
  const crypto = yield* Digest.Digest;
  return Hex.encode(new Uint8Array(yield* crypto.digest(Digest.sha256, new TextEncoder().encode(document))));
});
/** Controlled SOURCE fixture DTO from the actual owner; this is not a published receiver claim. */
const makeRegistrySourceContract = Effect.fn('CurrentStorefrontNative.sourceContract')(function* sourceContract() {
  const owner = yield* Effect.try({
    catch: unavailable,
    try: () => extractVerticalRuntimeSafeDescriptors(storefrontRegistryRegistration),
  });
  const manifest = storefrontRegistryManifest;
  const events = yield* Effect.all(
    manifest.publicSurface.events.map((event) =>
      Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown, { space: 2 }))(
        Schema.toJsonSchemaDocument(event.payloadSchema),
      ).pipe(
        Effect.flatMap((document) => fixtureDigest(`${document}\n`)),
        Effect.map((payloadContract) => ({
          key: event.key,
          owningModuleId: event.owningModuleId,
          payloadContract,
          referencesResourceTypes: event.referencesResourceTypes,
          tense: event.tense,
          visibility: event.visibility,
        })),
      ),
    ),
  );
  const apis = yield* Effect.forEach(Object.entries(manifest.publicSurface.api), ([key, api]) => {
    if (!HttpApi.isHttpApi(api)) {
      return Effect.fail(unavailable('Actual fixture owner API is not an HttpApi'));
    }
    return Effect.succeed({
      key: canonicalOntosPublicApiKey(owner.moduleId, key),
      operationKeys: EffectArray.sort(
        Object.values(api.groups).flatMap((group) =>
          Object.values(group.endpoints).map((endpoint) =>
            group.topLevel ? endpoint.identifier : `${group.identifier}.${endpoint.identifier}`,
          ),
        ),
        compareFixtureApiKeys,
      ),
    });
  });
  const authoredManifest = {
    activation: manifest.activation,
    module: manifest.module,
    publicSurface: {
      actions: owner.actions,
      api: apis,
      businessPermissions: manifest.publicSurface.businessPermissions ?? [],
      components: Object.values(manifest.publicSurface.components),
      events,
      operationContracts: owner.operationContracts,
      reports: manifest.publicSurface.reports,
      resourceTypes: manifest.publicSurface.resourceTypes,
      search: manifest.publicSurface.search,
      shellContributions: owner.shellContributions,
    },
  };
  if (owner.requirements !== undefined) {
    Object.assign(authoredManifest, { requirements: owner.requirements });
  }
  return yield* Schema.decodeUnknownEffect(OntosModuleDeploymentContractSchema, { onExcessProperty: 'error' })({
    deployment: { appId: ultramodernApiMarker.appId, buildMarker: ultramodernApiMarker.buildMarker },
    manifest: authoredManifest,
    runtime: { outboxSubscriptions: owner.outboxSubscriptions },
    schemaVersion: '2',
  });
});

export const makeCurrentStorefrontNativeReceiver = Effect.fn('CurrentStorefrontNativeReceiver.make')(
  function* makeCurrentStorefrontNativeReceiver() {
    const contract = yield* makeRegistrySourceContract();
    const server = Context.get(yield* Layer.build(NodeHttpServer.layerTest), HttpServer.HttpServer);
    if (!Schema.is(Schema.Struct({ port: Schema.Int }))(server.address)) {
      return yield* unavailable();
    }
    type Fixture = Effect.Success<ReturnType<typeof makeCurrentStorefrontNativeFixture>>;
    const installed = yield* Ref.make(Option.none<Fixture>());
    const activated = yield* Ref.make(false);
    const ownedRuntime = yield* Ref.make(Option.none<DatabaseConnectionPair['runtime']>());
    const closed = yield* Ref.make(false);
    yield* Effect.addFinalizer(() =>
      Effect.all([Ref.set(closed, true), Ref.set(ownedRuntime, Option.none()), Ref.set(installed, Option.none())], {
        concurrency: 1,
        discard: true,
      }),
    );
    const ensureOpen = Ref.get(closed).pipe(
      Effect.flatMap((value) => (value ? Effect.fail(unavailable()) : Effect.void)),
    );
    yield* server.serve(
      Effect.gen(function* receiveOriginalOwnerHttp() {
        const fixture = yield* Ref.get(installed);
        if (Option.isNone(fixture)) {
          return HttpServerResponse.empty({ status: 503 });
        }
        const request = yield* HttpServerRequest.toWeb(yield* HttpServerRequest.HttpServerRequest);
        return HttpServerResponse.fromWeb(yield* fixture.value.dispatch(request));
      }),
    );
    return Object.freeze({
      activate: Effect.fn('CurrentStorefrontNativeReceiver.activate')(function* activate(
        options: CurrentStorefrontNativeFixtureOptions,
      ) {
        yield* ensureOpen;
        if (yield* Ref.getAndSet(activated, true)) {
          return yield* unavailable();
        }
        const configuration = yield* Ref.get(ownedRuntime);
        if (Option.isNone(configuration)) {
          return yield* unavailable();
        }
        const fixture = yield* makeCurrentStorefrontNativeFixture(options).pipe(
          Effect.provideService(DatabaseConfig, configuration.value),
        );
        yield* Ref.set(installed, Option.some(fixture));
        return fixture;
      }),
      baseUrl: `http://127.0.0.1:${server.address.port}/`,
      contract,
      deployment: Object.freeze({ appId: ultramodernApiMarker.appId, buildMarker: ultramodernApiMarker.buildMarker }),
      migrate: Effect.fn('CurrentStorefrontNativeReceiver.migrate')(function* migrate(
        options: RegistryNativeConnectionOptions,
      ) {
        yield* ensureOpen;
        const connections = yield* parseDatabaseConnectionPair({
          DATABASE_ADMIN_URL: Redacted.value(options.adminConnectionString),
          DATABASE_URL: Redacted.value(options.runtimeConnectionString),
        }).pipe(Effect.mapError(unavailable));
        if (
          !connections.admin.database.startsWith('ontos_test_party_gateway_') ||
          connections.admin.database !== connections.runtime.database
        ) {
          return yield* unavailable();
        }
        const filesystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const temporary = yield* filesystem.makeTempDirectoryScoped({ prefix: 'ontos-1250-registry-' });
        const configuration = path.join(temporary, 'drizzle.config.mjs');
        yield* filesystem.writeFileString(
          configuration,
          `export default { dialect: 'postgresql', out: process.env.ONTOS_1250_REGISTRY_MIGRATIONS, schema: process.env.ONTOS_1250_REGISTRY_SCHEMA, dbCredentials: { url: process.env.DATABASE_ADMIN_URL }, migrations: { schema: 'drizzle', table: '__drizzle_migrations_storefront_registry' } };`,
        );
        const process = yield* ChildProcess.make(
          'mise',
          [
            'exec',
            '--',
            'pnpm',
            '--filter',
            '@app/storefront-registry',
            'exec',
            'drizzle-kit',
            'migrate',
            '--config',
            configuration,
          ],
          {
            cwd: new URL('../../../../', import.meta.url).pathname,
            env: {
              DATABASE_ADMIN_URL: connections.admin.connectionString,
              ONTOS_1250_REGISTRY_MIGRATIONS: new URL('../../drizzle/', import.meta.url).pathname,
              ONTOS_1250_REGISTRY_SCHEMA: new URL('../../src/database/schema.ts', import.meta.url).pathname,
            },
            extendEnv: true,
            stderr: 'pipe',
            stdout: 'pipe',
          },
        );
        const [exit] = yield* Effect.all(
          [process.exitCode, Stream.runDrain(process.stdout), Stream.runDrain(process.stderr)],
          { concurrency: 3 },
        );
        if (Number(exit) !== 0) {
          return yield* unavailable();
        }
        yield* Ref.set(ownedRuntime, Option.some(connections.runtime));
        return yield* Effect.void;
      }),
    });
  },
);
