import { ModuleCallRouteLive } from '@app/shared-contracts/server/sdk-module-call-route';
import {
  ActiveApplicationCompositionService,
  ContextAccessLive,
  loadActiveApplicationComposition,
  CorePersistenceLive,
  DatabaseConfig,
  makeReadRuntimeLive,
  TenantModuleStateServiceLive,
  makeActionRuntimeLive,
  parseDatabaseConfig,
  parseDatabaseConnectionPair,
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
import { staffAuthenticationNamespaceRegistryLayer } from '@app/core-runtime/auth/staff-authentication-namespace';
import { ActiveApplicationCompositionConfigLive } from '@app/core-runtime/modules/active-application-composition';
import { ActiveApplicationCompositionSourceLive } from '@app/core-runtime/modules/active-application-composition-source';
import { assembleEffectBffRuntime } from '@modern-js/bff-effect/assembly';
import { RequestSchemaProblemLive } from '@app/shared-contracts/server/http-error-seam';
import { NodeCrypto, NodeHttpServer, NodeServices } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { asc, eq } from 'drizzle-orm';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { resolveEffectBffModuleHandler } from '@modern-js/bff-effect/effect';
import { HttpApi, dispatchEffectBffRequest } from '@modern-js/bff-effect/effect-edge';
import {
  ConfigProvider,
  Context,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Option,
  Path,
  Redacted,
  Ref,
  Schema,
  Scope,
  Stream,
} from 'effect';
import { FetchHttpClient, HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http';
import { ChildProcess } from 'effect/process';
import { Reactivity } from 'effect/reactivity';

import { applicationCompositionMarketReferenceOwnerDeploymentStateAuthorityLive } from '../../api/application-composition-market-reference-owner-authority.ts';
import { ActionPrincipalVerifierLive } from '../../api/auth/action-principal.ts';
import {
  GatewayAssertionRedemptionDatabaseLive,
  GatewayAssertionRedemptionLive,
  gatewayAssertionRedemptionPgClient,
} from '../../api/auth/gateway-assertion-redemption.ts';
import { marketAffectedUseAssessmentReadApiLive } from '../../api/market-affected-use-assessment-read-server.ts';
import { marketRetirementReservationRecoveryReadApiLive } from '../../api/market-retirement-reservation-recovery-read-server.ts';
import { reserveMarketRetirementActionApiLive } from '../../api/reserve-market-retirement-action-server.ts';
import { commerceCustomerContextRegistration } from '../../vertical.registration.ts';
import { commerceCustomerContextApi, commerceCustomerContextApiContract } from '../../shared/api.ts';
import { commerceCustomerContextRelations, marketRetirementReservations } from '../../src/database/schema.ts';
import { ultramodernApiMarker, ultramodernDeliveryUnit } from '../../shared/ultramodern-build.ts';
import { commerceCustomerContextOwnerAuthorizationOverlayLive } from '../../src/persistence/owner-authorization-overlay.ts';

export interface MarketRetirementNativeReceiverOptions {
  readonly compositionRevision: string;
  readonly compositionSourceUrl: string;
  readonly issuer: string;
  readonly publicJwks: string;
  readonly runtimeConnectionString: Redacted.Redacted;
}

export interface MarketRetirementNativeMigrationOptions {
  readonly adminConnectionString: Redacted.Redacted;
  readonly runtimeConnectionString: Redacted.Redacted;
}

/**
 * A transport fault at the reservation Action. It starts at the first request of the named operation:
 * `OUTAGE` never reaches the owner and keeps it unreachable, `LOST_ACK` applies the effect and drops
 * that one reply, `LOST_ACK_THEN_OUTAGE` applies the effect, drops the reply and stays unreachable.
 */
export interface MarketRetirementNativeFault {
  readonly mode: 'LOST_ACK' | 'LOST_ACK_THEN_OUTAGE' | 'OUTAGE';
  readonly operation: 'COMMIT' | 'RELEASE' | 'RESERVE';
}

const reservationOperation = Schema.fromJsonString(
  Schema.Struct({ operation: Schema.Literals(['COMMIT', 'RELEASE', 'RESERVE']) }),
);

export class MarketRetirementNativeReceiverError extends Schema.TaggedError<MarketRetirementNativeReceiverError>()(
  'MarketRetirementNativeReceiverError',
  {
    cause: Schema.optionalKey(Schema.Redacted(Schema.Defect())),
    stage: Schema.Literals(['configuration', 'migration', 'activation', 'closed', 'request']),
  },
) {}

const unavailable = (stage: MarketRetirementNativeReceiverError['stage'], cause?: unknown) =>
  new MarketRetirementNativeReceiverError({ cause: Redacted.make(cause), stage });
const receiverConfiguration = Schema.Struct({
  compositionRevision: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)),
  compositionSourceUrl: Schema.URLFromString,
  issuer: Schema.URLFromString,
  publicJwks: Schema.String.check(Schema.isMinLength(1)),
});
const isOwnedDatabase = (database: string) =>
  database.startsWith('ontos_test_party_gateway_') || database.startsWith('ontos_1094_');

/**
 * CCC-owned native test infrastructure, not a business endpoint or Current-response fixture.
 * The three existing production groups retain their generated handlers, default owner factories,
 * real Core composition locks/scope/permissions and durable gateway redemption. Business rows
 * are never manufactured here: an empty exact Market predicate is read from the actual owner DB.
 */
export const makeMarketRetirementNativeReceiver = Effect.fn('MarketRetirementNativeReceiver.make')(
  function* makeMarketRetirementNativeReceiver() {
    const closed = yield* Ref.make(false);
    const ownedScope = yield* Scope.make();
    yield* Effect.addFinalizer((exit) => Ref.set(closed, true).pipe(Effect.andThen(Scope.close(ownedScope, exit))));
    const server = Context.get(
      yield* Layer.build(NodeHttpServer.layerTest).pipe(Scope.provide(ownedScope)),
      HttpServer.HttpServer,
    );
    if (!Schema.is(Schema.Struct({ port: Schema.Int }))(server.address)) {
      return yield* unavailable('configuration');
    }
    const activated = yield* Ref.make(false);
    const migrated = yield* Ref.make(Option.none<Effect.Success<ReturnType<typeof parseDatabaseConfig>>>());
    const installed = yield* Ref.make(Option.none<Awaited<ReturnType<typeof resolveEffectBffModuleHandler>>>());
    const fault = yield* Ref.make(Option.none<MarketRetirementNativeFault>());
    const unreachable = yield* Ref.make(false);
    const injections = yield* Ref.make(0);
    const adminConnection = yield* Ref.make(Option.none<Redacted.Redacted>());
    const faultFor = Effect.fn('MarketRetirementNativeReceiver.faultFor')(function* faultFor(request: Request) {
      const armed = yield* Ref.get(fault);
      if (Option.isNone(armed) || !new URL(request.url).pathname.endsWith('/actions/reserve-market-retirement')) {
        return Option.none<MarketRetirementNativeFault>();
      }
      const body = yield* Effect.tryPromise({
        catch: (cause) => unavailable('request', cause),
        try: async () => await request.clone().text(),
      });
      const decoded = yield* Schema.decodeEffect(reservationOperation)(body).pipe(
        Effect.mapError((cause) => unavailable('request', cause)),
      );
      return armed.value.operation === decoded.operation ? armed : Option.none<MarketRetirementNativeFault>();
    });
    const ensureOpen = Ref.get(closed).pipe(
      Effect.flatMap((value) => (value ? Effect.fail(unavailable('closed')) : Effect.void)),
    );
    yield* server
      .serve(
        Effect.gen(function* receiveMarketRetirementRequest() {
          const handler = yield* Ref.get(installed);
          if (Option.isNone(handler) || handler.value === null || (yield* Ref.get(unreachable))) {
            return HttpServerResponse.empty({ status: 503 });
          }
          const request = yield* HttpServerRequest.toWeb(yield* HttpServerRequest.HttpServerRequest);
          const injected = yield* faultFor(request);
          if (Option.isSome(injected)) {
            yield* Ref.set(fault, Option.none());
            yield* Ref.update(injections, (count) => count + 1);
            yield* Ref.set(unreachable, injected.value.mode !== 'LOST_ACK');
            if (injected.value.mode === 'OUTAGE') {
              return HttpServerResponse.empty({ status: 503 });
            }
          }
          const response = yield* Effect.tryPromise({
            catch: (cause) => unavailable('request', cause),
            try: dispatchEffectBffRequest.bind(undefined, handler.value.handler, request, {
              prefix: commerceCustomerContextApiContract.apiPrefix,
            }),
          });
          return Option.isSome(injected)
            ? HttpServerResponse.empty({ status: 503 })
            : HttpServerResponse.fromWeb(response);
        }),
      )
      .pipe(Scope.provide(ownedScope));

    return Object.freeze({
      activate: Effect.fn('MarketRetirementNativeReceiver.activate')(function* activate(
        options: MarketRetirementNativeReceiverOptions,
      ) {
        yield* ensureOpen;
        if (yield* Ref.getAndSet(activated, true)) {
          return yield* unavailable('activation');
        }
        const configuration = yield* Schema.decodeEffect(receiverConfiguration)({
          compositionRevision: options.compositionRevision,
          compositionSourceUrl: options.compositionSourceUrl,
          issuer: options.issuer,
          publicJwks: options.publicJwks,
        }).pipe(Effect.mapError((cause) => unavailable('configuration', cause)));
        const runtime = yield* parseDatabaseConfig({
          DATABASE_URL: Redacted.value(options.runtimeConnectionString),
        }).pipe(Effect.mapError((cause) => unavailable('configuration', cause)));
        const previous = yield* Ref.get(migrated);
        if (
          !isOwnedDatabase(runtime.database) ||
          (Option.isSome(previous) &&
            (previous.value.database !== runtime.database ||
              previous.value.host !== runtime.host ||
              previous.value.port !== runtime.port ||
              previous.value.user !== runtime.user))
        ) {
          return yield* unavailable('configuration');
        }
        const inherited = yield* ConfigProvider.ConfigProvider;
        const provider = ConfigProvider.orElse(
          ConfigProvider.fromEnvRecord({
            ONTOS_ACTIVE_APPLICATION_COMPOSITION_URL: configuration.compositionSourceUrl.href,
            ONTOS_GATEWAY_ISSUER: options.issuer,
            ONTOS_GATEWAY_PUBLIC_JWKS: configuration.publicJwks,
          }),
          inherited,
        );
        const database = Layer.succeed(DatabaseConfig, runtime);
        const persistence = CorePersistenceLive.pipe(
          Layer.provide(Layer.succeed(CoreDatabasePool, DATABASE_POOLS.ownerRequest)),
          Layer.provide(database),
        );
        const states = TenantModuleStateServiceLive.pipe(Layer.provide(persistence));
        const gate = ModuleStateGateLive.pipe(Layer.provide(states));
        const gateway = ModuleEntrypointGatewayLive.pipe(Layer.provide(gate));
        const accessEnforcement = AccessDecisionLive.pipe(
          Layer.provideMerge(AccessEnforcementPortsLive),
          Layer.provide(TenantIntentLoaderLive),
          Layer.provide(persistence),
          Layer.provide(NodeCrypto.layer),
        );
        const resolver = OperationalScopeResolverLive.pipe(
          Layer.provide(Layer.mergeAll(persistence, ContextAccessLive, accessEnforcement)),
        );
        const namespace = staffAuthenticationNamespaceRegistryLayer(['commerce-customer-context']);
        const compositionHttp = FetchHttpClient.layer.pipe(
          Layer.provide(Layer.succeed(FetchHttpClient.RequestInit, { cache: 'no-store', redirect: 'manual' })),
        );
        const source = ActiveApplicationCompositionSourceLive.pipe(Layer.provide(compositionHttp));
        const composition = ActiveApplicationCompositionConfigLive.pipe(Layer.provideMerge(source));
        const owners = applicationCompositionMarketReferenceOwnerDeploymentStateAuthorityLive.pipe(
          Layer.provide(Layer.mergeAll(composition, NodeCrypto.layer)),
        );
        const overlay = commerceCustomerContextOwnerAuthorizationOverlayLive;
        const common = Layer.mergeAll(
          persistence,
          ContextAccessLive,
          accessEnforcement,
          gate,
          gateway,
          resolver,
          namespace,
          composition,
          overlay,
        );
        const actions = makeActionRuntimeLive(ultramodernDeliveryUnit, commerceCustomerContextRegistration).pipe(
          Layer.provide(Layer.mergeAll(common, ActionRepositoryLive, ActionPermissionLive)),
        );
        const reads = makeReadRuntimeLive(ultramodernDeliveryUnit, commerceCustomerContextRegistration).pipe(
          Layer.provide(common),
          Layer.provide(
            ModuleCallRouteLive.pipe(Layer.provide(Layer.mergeAll(NodeCrypto.layer, FetchHttpClient.layer))),
          ),
        );
        const redemptionDatabase = GatewayAssertionRedemptionDatabaseLive.pipe(
          Layer.provide(PgClient.layerFrom(gatewayAssertionRedemptionPgClient)),
          Layer.provide(Reactivity.layer),
          Layer.provide(database),
        );
        const redemption = GatewayAssertionRedemptionLive.pipe(Layer.provide(redemptionDatabase));
        const verifier = ActionPrincipalVerifierLive.pipe(Layer.provide(composition));
        const services = Layer.mergeAll(
          actions,
          reads,
          namespace,
          owners,
          redemption,
          verifier,
          RequestSchemaProblemLive,
          common,
        );
        const api = HttpApi.make('CommerceCustomerContextApi')
          .add(commerceCustomerContextApi.groups.marketAffectedUseAssessment)
          .add(commerceCustomerContextApi.groups.reserveMarketRetirementAction)
          .add(commerceCustomerContextApi.groups.marketRetirementReservationRecovery)
          .annotateMerge(commerceCustomerContextApi.annotations);
        const handlers = Layer.mergeAll(
          marketAffectedUseAssessmentReadApiLive,
          reserveMarketRetirementActionApiLive,
          marketRetirementReservationRecoveryReadApiLive,
        ).pipe(
          Layer.provide(services),
          Layer.provide(NodeCrypto.layer),
          Layer.provide(NodeServices.layer),
          Layer.provide(FetchHttpClient.layer),
          Layer.provide(ConfigProvider.layer(provider)),
          Layer.orDie,
        );
        const live = assembleEffectBffRuntime({ api, handlers, transport: Layer.empty });
        const current = yield* Layer.build(composition).pipe(
          Effect.provide(ConfigProvider.layer(provider)),
          Scope.provide(ownedScope),
          Effect.mapError((cause) => unavailable('activation', cause)),
        );
        const snapshot = yield* loadActiveApplicationComposition(
          Context.get(current, ActiveApplicationCompositionService),
        ).pipe(Effect.mapError((cause) => unavailable('activation', cause)));
        if (
          snapshot.composition.revision !== configuration.compositionRevision ||
          !snapshot.composition.modules.some(
            (module) =>
              module.moduleId === 'commerce.customer-context' &&
              module.deployment.appId === ultramodernApiMarker.appId &&
              module.deployment.buildMarker === ultramodernApiMarker.buildMarker,
          )
        ) {
          return yield* unavailable('activation');
        }
        const handler = yield* Effect.acquireRelease(
          Effect.promise(resolveEffectBffModuleHandler.bind(undefined, { default: live }, {})).pipe(
            Effect.flatMap((value) =>
              value === null ? Effect.fail(unavailable('activation')) : Effect.succeed(value),
            ),
          ),
          (value) => (value.dispose === undefined ? Effect.void : Effect.promise(value.dispose).pipe(Effect.orDie)),
        ).pipe(Scope.provide(ownedScope));
        return yield* Ref.set(installed, Option.some(handler));
      }),
      baseUrl: `http://127.0.0.1:${server.address.port}/`,
      close: Ref.set(closed, true).pipe(Effect.andThen(Scope.close(ownedScope, Exit.void))),
      deployment: Object.freeze({ appId: ultramodernApiMarker.appId, buildMarker: ultramodernApiMarker.buildMarker }),
      migrate: Effect.fn('MarketRetirementNativeReceiver.migrate')(function* migrate(
        options: MarketRetirementNativeMigrationOptions,
      ) {
        yield* ensureOpen;
        if (yield* Ref.get(activated)) {
          return yield* unavailable('migration');
        }
        const pair = yield* parseDatabaseConnectionPair({
          DATABASE_ADMIN_URL: Redacted.value(options.adminConnectionString),
          DATABASE_URL: Redacted.value(options.runtimeConnectionString),
        }).pipe(Effect.mapError((cause) => unavailable('configuration', cause)));
        if (
          !isOwnedDatabase(pair.runtime.database) ||
          pair.admin.database !== pair.runtime.database ||
          pair.admin.host !== pair.runtime.host ||
          pair.admin.port !== pair.runtime.port
        ) {
          return yield* unavailable('configuration');
        }
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const temporary = yield* fs
          .makeTempDirectoryScoped({ prefix: 'ontos-market-retirement-ccc-' })
          .pipe(Effect.mapError((cause) => unavailable('migration', cause)));
        const config = path.join(temporary, 'drizzle.config.mjs');
        yield* fs
          .writeFileString(
            config,
            `export default { dialect: 'postgresql', out: process.env.ONTOS_CCC_RETIREMENT_MIGRATIONS, schema: process.env.ONTOS_CCC_RETIREMENT_SCHEMA, dbCredentials: { url: process.env.DATABASE_ADMIN_URL }, migrations: { schema: 'drizzle', table: '__drizzle_migrations_commerce_customer_context' } };`,
          )
          .pipe(Effect.mapError((cause) => unavailable('migration', cause)));
        const child = yield* ChildProcess.make(
          'mise',
          [
            'exec',
            '--',
            'pnpm',
            '--filter',
            '@app/commerce-customer-context',
            'exec',
            'drizzle-kit',
            'migrate',
            '--config',
            config,
          ],
          {
            cwd: new URL('../../../../', import.meta.url).pathname,
            env: {
              APP_ENV_PATH: '/dev/null',
              DATABASE_ADMIN_URL: pair.admin.connectionString,
              ONTOS_CCC_RETIREMENT_MIGRATIONS: new URL('../../drizzle/', import.meta.url).pathname,
              ONTOS_CCC_RETIREMENT_SCHEMA: new URL('../../src/database/schema.ts', import.meta.url).pathname,
            },
            extendEnv: true,
            stderr: 'pipe',
            stdin: 'ignore',
            stdout: 'pipe',
          },
        ).pipe(Effect.mapError((cause) => unavailable('migration', cause)));
        const [status] = yield* Effect.all(
          [child.exitCode, Stream.runDrain(child.stdout), Stream.runDrain(child.stderr)],
          { concurrency: 3 },
        ).pipe(Effect.mapError((cause) => unavailable('migration', cause)));
        if (Number(status) !== 0) {
          return yield* unavailable('migration');
        }
        yield* Ref.set(adminConnection, Option.some(Redacted.make(pair.admin.connectionString)));
        return yield* Ref.set(migrated, Option.some(pair.runtime));
      }),
      /**
       * Read-only owner observation of one disposable Tenant: its durable reservations, oldest first, and how
       * many armed faults have fired (a lost acknowledgement is otherwise invisible to a successful caller).
       */
      observe: Effect.fn('MarketRetirementNativeReceiver.observe')(function* observe(tenantId: string) {
        const connection = yield* Ref.get(adminConnection);
        if (Option.isNone(connection)) {
          return yield* unavailable('request');
        }
        const reservations = yield* Effect.scoped(
          Effect.gen(function* readReservations() {
            const client = yield* PgClient.make({ url: connection.value }).pipe(Effect.provide(Reactivity.layer));
            const database = yield* makeWithDefaults({ relations: commerceCustomerContextRelations }).pipe(
              Effect.provideService(PgClient.PgClient, client),
            );
            return yield* database
              .select({
                evaluatedAt: marketRetirementReservations.evaluatedAt,
                lifecycle: marketRetirementReservations.lifecycle,
                marketResourceId: marketRetirementReservations.marketResourceId,
                marketRevision: marketRetirementReservations.marketRevision,
                reservationToken: marketRetirementReservations.marketRetirementReservationId,
                reservationVersion: marketRetirementReservations.reservationVersion,
                sourceActionInvocationId: marketRetirementReservations.sourceActionInvocationId,
              })
              .from(marketRetirementReservations)
              .where(eq(marketRetirementReservations.tenantId, tenantId))
              .orderBy(asc(marketRetirementReservations.createdAt));
          }),
        ).pipe(Effect.mapError((cause) => unavailable('request', cause)));
        return { injectedFaults: yield* Ref.get(injections), reservations };
      }),
      /** Arms one fault, or restores a reachable owner. */
      setFault: (next: Option.Option<MarketRetirementNativeFault>) =>
        Ref.set(fault, next).pipe(Effect.andThen(Ref.set(unreachable, false))),
    });
  },
);
