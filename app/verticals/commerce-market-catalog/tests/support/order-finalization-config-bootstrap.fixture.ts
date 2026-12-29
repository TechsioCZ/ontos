import { Reactivity } from 'effect/reactivity';
import { PgClient } from '@effect/sql-pg';
import { readFileSync, writeSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import type {
  holdOwnStoreCopy,
  receiveModuleCredentialHandover,
} from '../../../../scripts/zerops/module-credentials.mts';
import {
  ActionRuntime,
  ContextAccessLive,
  CorePersistenceLive,
  DatabaseConfig,
  GatewayAssertionRedemptionService,
  TenantModuleStateServiceLive,
  makeActionRuntimeLive,
  parseDatabaseConfig,
  defineDatabaseIdentityEnrollment,
  makeDatabaseIdentityEnrollmentLive,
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
import { ownModuleCredential } from '@app/core-runtime/auth/owner-module-credential';
import {
  ActiveApplicationCompositionService,
  loadActiveApplicationComposition,
} from '@app/core-runtime/modules/active-application-composition';
import { ActiveApplicationCompositionSourceLive } from '@app/core-runtime/modules/active-application-composition-source';
import { bindGatewayPrincipalVerifier } from '@app/gateway-principal-verifier/server';
import { NodeCrypto, NodeRuntime, NodeServices } from '@effect/platform-node';
import { Cause, Effect, Layer, Logger, Option, Redacted, Schema } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { ActionPrincipalVerifierLive } from '../../api/auth/action-principal.ts';
import {
  GatewayAssertionRedemptionDatabaseLive,
  GatewayAssertionRedemptionLive,
  gatewayAssertionRedemptionPgClient,
} from '../../api/auth/gateway-assertion-redemption.ts';
import { ultramodernApiMarker, ultramodernDeliveryUnit } from '../../shared/ultramodern-build.ts';
import { commerceMarketCatalogBackendRegistration } from '../../vertical.runtime-declaration.ts';
import { createMarketAction } from '../../src/actions/create-market.action.ts';
import { associateStorefrontAction } from '../../src/actions/associate-storefront.action.ts';
import {
  CreateMarketPayloadSchema,
  CreateMarketResultSchema,
  AssociateStorefrontPayloadSchema,
  StorefrontAssociationResultSchema,
} from '../../shared/action-contracts.ts';
import { UnrecordedStaffWritersLive } from './unrecorded-staff-writers.ts';

const OWNER_AUDIENCE = 'commerce-market-catalog';
const bounded = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200));
const requestContext = {
  authorization: Schema.RedactedFromValue(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(16_000))),
  compositionRevision: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)),
  correlationId: bounded,
  databaseName: Schema.String.check(Schema.isPattern(/^ontos_test_[a-z0-9_]+$/u)),
  idempotencyKey: bounded,
  runtimeConnectionString: Schema.RedactedFromValue(
    Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2000)),
  ),
};
const RequestSchema = Schema.Union([
  Schema.Struct({
    ...requestContext,
    operation: Schema.Literal('CREATE_MARKET'),
    parameters: Schema.toEncoded(CreateMarketPayloadSchema),
  }),
  Schema.Struct({
    ...requestContext,
    operation: Schema.Literal('ASSOCIATE_STOREFRONT'),
    parameters: Schema.toEncoded(AssociateStorefrontPayloadSchema),
  }),
]).annotate({ parseOptions: { onExcessProperty: 'error' } });
class OwnerProducerUnavailable extends Schema.TaggedError<OwnerProducerUnavailable>()('OwnerProducerUnavailable', {
  reason: Schema.String,
}) {}
const unavailable = () => new OwnerProducerUnavailable({ reason: 'The isolated owner producer failed' });

/**
 * Market's Actions call the Storefront Registry with Market's own module key. Like an owners process, this child claims
 * its credential store copy and takes the key on its private channel (file descriptor 3) before any Action runs. The
 * host side loads from the workspace at run time and is never bundled, so it claims the one store copy that the
 * workspace's delegated gateway client reads.
 */
const holdOwnModuleCredential = Effect.gen(function* holdOwnModuleCredential() {
  const host: {
    readonly holdOwnStoreCopy: typeof holdOwnStoreCopy;
    readonly receiveModuleCredentialHandover: typeof receiveModuleCredentialHandover;
  } = yield* Effect.tryPromise({
    catch: unavailable,
    try: async () => await import(pathToFileURL(`${process.cwd()}/scripts/zerops/module-credentials.mts`).href),
  });
  yield* host.holdOwnStoreCopy(yield* host.receiveModuleCredentialHandover([OWNER_AUDIENCE]), [OWNER_AUDIENCE]);
  // The channel is read in the background: wait until the copy holds the key.
  while (Option.isNone(yield* ownModuleCredential(OWNER_AUDIENCE))) {
    yield* Effect.sleep('20 millis');
  }
}).pipe(Effect.timeout('20 seconds'));

/** Real owner Actions only: verification, one-shot redemption, Core grants and transactional audit remain mandatory. */
const main = Effect.scoped(
  Effect.gen(function* runOwnerProducerChild() {
    yield* holdOwnModuleCredential;
    const request = yield* Effect.sync(() => readFileSync(0, 'utf-8')).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(RequestSchema))),
    );
    const configuration = yield* parseDatabaseConfig({ DATABASE_URL: Redacted.value(request.runtimeConnectionString) });
    if (
      !['127.0.0.1', 'localhost', '::1', '[::1]'].includes(configuration.host) ||
      configuration.database !== request.databaseName ||
      configuration.user !== 'ontos_runtime'
    ) {
      yield* unavailable();
    }
    const database = Layer.succeed(DatabaseConfig, configuration);
    const persistence = CorePersistenceLive.pipe(
      Layer.provide(Layer.succeed(CoreDatabasePool, DATABASE_POOLS.ownerRequest)),
      Layer.provide(database),
    );
    const states = TenantModuleStateServiceLive.pipe(Layer.provide(persistence));
    const gate = ModuleStateGateLive.pipe(Layer.provide(states));
    const gateway = ModuleEntrypointGatewayLive.pipe(Layer.provide(gate));
    // The owner's own access decision seam, composed exactly as the owner API composes it.
    const access = AccessDecisionLive.pipe(
      Layer.provideMerge(AccessEnforcementPortsLive),
      Layer.provide(TenantIntentLoaderLive),
      Layer.provide(persistence),
    );
    const scopes = OperationalScopeResolverLive.pipe(
      Layer.provide(Layer.mergeAll(persistence, ContextAccessLive, access)),
    );
    const actions = makeActionRuntimeLive(ultramodernDeliveryUnit, commerceMarketCatalogBackendRegistration).pipe(
      Layer.provide(
        Layer.mergeAll(ActionRepositoryLive, ActionPermissionLive, gate, gateway, scopes, ContextAccessLive, access),
      ),
      Layer.provide(persistence),
      Layer.provide(ActionPrincipalVerifierLive),
    );
    const live = Layer.mergeAll(
      actions,
      ActionPrincipalVerifierLive,
      // The fixture proves order finalization configuration; the Market's staff search entry is not its subject.
      UnrecordedStaffWritersLive,
      GatewayAssertionRedemptionLive.pipe(
        Layer.provide(GatewayAssertionRedemptionDatabaseLive),
        Layer.provide(PgClient.layerFrom(gatewayAssertionRedemptionPgClient)),
        Layer.provide(Reactivity.layer),
      ),
    ).pipe(
      Layer.provide(database),
      Layer.provide(
        ActiveApplicationCompositionSourceLive.pipe(
          Layer.provide(
            FetchHttpClient.layer.pipe(
              Layer.provide(Layer.succeed(FetchHttpClient.RequestInit, { cache: 'no-store', redirect: 'manual' })),
            ),
          ),
        ),
      ),
      Layer.provide(NodeCrypto.layer),
      Layer.provide(makeDatabaseIdentityEnrollmentLive(defineDatabaseIdentityEnrollment([]))),
    );
    const context = yield* Layer.build(live);
    const line = yield* Effect.gen(function* invokeActualOwnerAction() {
      const composition = yield* ActiveApplicationCompositionService;
      const snapshot = yield* loadActiveApplicationComposition(composition);
      if (snapshot.composition.revision !== request.compositionRevision) {
        return yield* unavailable();
      }
      const redemption = yield* GatewayAssertionRedemptionService;
      const principal = yield* bindGatewayPrincipalVerifier(OWNER_AUDIENCE, ultramodernApiMarker).verifyAndRedeem(
        request.authorization,
        { redemption },
      );
      const runtime = yield* ActionRuntime;
      const transport = {
        correlationId: request.correlationId,
        idempotencyKey: request.idempotencyKey,
        targetModuleKey: 'commerce.market-catalog',
      };
      if (request.operation === 'CREATE_MARKET') {
        const result = yield* runtime.runAction({
          audience: OWNER_AUDIENCE,
          payload: request.parameters,
          principal,
          registration: createMarketAction,
          transport,
        });
        return yield* Schema.encodeEffect(
          Schema.fromJsonString(
            Schema.Struct({ operation: Schema.Literal('CREATE_MARKET'), result: CreateMarketResultSchema }),
          ),
        )({ operation: request.operation, result });
      }
      const result = yield* runtime.runAction({
        audience: OWNER_AUDIENCE,
        payload: request.parameters,
        principal,
        registration: associateStorefrontAction,
        transport,
      });
      return yield* Schema.encodeEffect(
        Schema.fromJsonString(
          Schema.Struct({
            operation: Schema.Literal('ASSOCIATE_STOREFRONT'),
            result: StorefrontAssociationResultSchema,
          }),
        ),
      )({ operation: request.operation, result });
    }).pipe(Effect.provideContext(context));
    // Secret-bearing input and all child output use dedicated private parent IPC, never logs/stdout.
    yield* Effect.sync(() => writeSync(5, `${line}\n`));
  }),
).pipe(
  Effect.tapCause((cause) =>
    Effect.sync(() =>
      process.stderr.write(
        `owner-producer-cause: ${Cause.pretty(cause)
          .replaceAll(/(?<!\w)(?<scheme>\w+:\/\/)(?=[^\s/@][^\s/@]*:[^\s/@])[^\s/@]+@/gu, '$<scheme>[REDACTED]@')
          .replaceAll(/eyJ[\w-]+\.[\w-]+\.[\w-]+/gu, '[REDACTED]')
          .replaceAll(/(?<field>Bearer\s+)\S+/gu, '$<field>[REDACTED]')
          .slice(0, 6144)}\n`,
      ),
    ),
  ),
  Effect.mapError(unavailable),
);
NodeRuntime.runMain(
  Effect.scoped(
    Effect.gen(function* runProducer() {
      const platform = yield* Layer.build(Layer.mergeAll(NodeCrypto.layer, NodeServices.layer, Logger.layer([])));
      return yield* main.pipe(Effect.provideContext(platform));
    }),
  ),
  {
    disableErrorReporting: true,
  },
);
