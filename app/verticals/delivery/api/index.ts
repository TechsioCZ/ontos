import { requestTelemetryMiddleware } from '@app/core-runtime/observability/request-telemetry';
import { makeTelemetryLive } from '@app/core-runtime/observability/telemetry';
import {
  OwnerActionApprovalSchemaErrorLive,
  makeOwnerActionApproveHandler,
  makeOwnerActionInspectHandler,
} from '@app/core-runtime/access/approvals/owner-http';
import { makeOwnerActionApprovalsLive } from '@app/core-runtime/access/approvals/owner-runtime';
import { ModuleCallRouteLive } from '@app/shared-contracts/server/sdk-module-call-route';
import { deliveryRegistration } from '../vertical.registration.ts';
import { RequestSchemaProblemLive } from '@app/shared-contracts/server/http-error-seam';
import {
  defineDatabaseIdentityEnrollment,
  makeDatabaseIdentityEnrollmentLive,
  ContextAccessLive,
  CoreDatabasePool,
  DATABASE_POOLS,
  CorePersistenceLive,
  DatabaseConfigLive,
  makeReadRuntimeLive,
  TenantModuleStateServiceLive,
  makeActionRuntimeLive,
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
import { ActiveApplicationCompositionConfigLive } from '@app/core-runtime/modules/active-application-composition';
import { ActiveApplicationCompositionSourceLive } from '@app/core-runtime/modules/active-application-composition-source';
import { microVerticalOperationAttributes } from '@app/shared-contracts';
import { layer as nodeCryptoLayer } from '@effect/platform-node/NodeCrypto';
import { assembleEffectBffRuntime } from '@modern-js/bff-effect/assembly';
import { Effect, HttpApiBuilder, Layer } from '@modern-js/bff-effect/effect-edge';
import type { EffectBffDefinition, EffectBffRuntime } from '@modern-js/bff-effect/effect-edge';
import { Layer as GovernedReadLayer, Logger, References, Tracer } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { PgClient } from '@effect/sql-pg';
import { Reactivity } from 'effect/reactivity';
import { deliveryApi, deliveryOperationContexts } from '../shared/api.ts';
import { ultramodernApiMarker, ultramodernDeliveryUnit } from '../shared/ultramodern-build.ts';
// <generated-governed-http-handler-support-imports>
import {
  ActionPrincipalVerifierLive as GovernedActionPrincipalVerifierLive,
  authenticateOperationPrincipal as authenticateOwnerApprovalPrincipal,
} from './auth/action-principal.ts';
import {
  GatewayAssertionRedemptionDatabaseLive,
  GatewayAssertionRedemptionLive as GovernedGatewayAssertionRedemptionLive,
  gatewayAssertionRedemptionPgClient,
} from './auth/gateway-assertion-redemption.ts';
// </generated-governed-http-handler-support-imports>

// <generated-governed-http-handler-imports>
import { collectionCapabilityReadApiLive } from './collection-capability-read-server.ts';
import { configureMethodActionApiLive } from './configure-method-action-server.ts';
import { configureProviderActionApiLive } from './configure-provider-action-server.ts';
import { deliveryCheckoutReadApiLive } from './delivery-checkout-read-server.ts';
import { deliveryConfigurationReadApiLive } from './delivery-configuration-read-server.ts';
import { deliveryHealthReadApiLive } from './delivery-health-read-server.ts';
import { pickupDirectoryReadApiLive } from './pickup-directory-read-server.ts';
// </generated-governed-http-handler-imports>

const databaseIdentitiesLive = makeDatabaseIdentityEnrollmentLive(defineDatabaseIdentityEnrollment([]));
/** This host's Core pool, stated once: every Core persistence layer of the host opens it. */
const corePersistenceLive = CorePersistenceLive.pipe(
  Layer.provide(Layer.succeed(CoreDatabasePool, DATABASE_POOLS.ownerRequest)),
);

const deliveryReadinessLayer = HttpApiBuilder.group(deliveryApi, 'foundation', (handlers) =>
  handlers.handle('readiness', () =>
    Effect.succeed({
      checks: {
        api: 'ready' as const,
        moduleFederation: 'ready' as const,
        ssr: 'ready' as const,
        translations: 'ready' as const,
      },
      marker: ultramodernApiMarker,
      status: 'ready' as const,
      versionSkew: 'none' as const,
    }).pipe(
      Effect.withSpan('ultramodern.api.delivery.readiness', {
        attributes: microVerticalOperationAttributes(deliveryOperationContexts.readiness),
        kind: 'server',
      }),
    ),
  ),
);

const localObservabilityLive = Layer.mergeAll(
  Logger.layer([Logger.defaultLogger, Logger.tracerLogger]),
  Layer.effect(Tracer.Tracer, Tracer.Tracer),
  Layer.succeed(References.MinimumLogLevel, 'Info'),
);
const runtimeObservabilityLive = makeTelemetryLive(ultramodernApiMarker.appId).pipe(
  Layer.provideMerge(localObservabilityLive),
);
const tenantModuleStateServiceLive = TenantModuleStateServiceLive.pipe(Layer.provide(corePersistenceLive));
const moduleStateGateLive = ModuleStateGateLive.pipe(Layer.provide(tenantModuleStateServiceLive));
const accessEnforcementLive = AccessDecisionLive.pipe(
  Layer.provideMerge(AccessEnforcementPortsLive),
  Layer.provide(TenantIntentLoaderLive),
  Layer.provide(corePersistenceLive),
  Layer.provide(DatabaseConfigLive),
  Layer.provide(nodeCryptoLayer),
);
const operationalScopeResolverLive = OperationalScopeResolverLive.pipe(
  Layer.provide(Layer.mergeAll(corePersistenceLive, ContextAccessLive, accessEnforcementLive)),
);
const moduleEntrypointGatewayLive = ModuleEntrypointGatewayLive.pipe(Layer.provide(moduleStateGateLive));
const readRuntimeDependenciesLive = Layer.mergeAll(
  corePersistenceLive,
  ContextAccessLive,
  moduleEntrypointGatewayLive,
  operationalScopeResolverLive,
  accessEnforcementLive,
);
const compositionHttpClientLive = FetchHttpClient.layer.pipe(
  Layer.provide(Layer.succeed(FetchHttpClient.RequestInit, { cache: 'no-store', redirect: 'manual' })),
);
const compositionSourceLive = ActiveApplicationCompositionSourceLive.pipe(Layer.provide(compositionHttpClientLive));
const activeApplicationCompositionLive = ActiveApplicationCompositionConfigLive.pipe(
  Layer.provide(compositionSourceLive),
);
const readRuntimeLive = makeReadRuntimeLive(ultramodernDeliveryUnit, deliveryRegistration).pipe(
  Layer.provide(readRuntimeDependenciesLive),
  Layer.provide(DatabaseConfigLive),
  Layer.provide(activeApplicationCompositionLive),
  Layer.provide(ModuleCallRouteLive.pipe(Layer.provide(Layer.mergeAll(nodeCryptoLayer, compositionHttpClientLive)))),
);

/** Read runtime bound by generated governed HTTP handlers mounted in the slot below. */
export const governedReadRuntimeLive = readRuntimeLive;
const ownerActionApprovalsLive = makeOwnerActionApprovalsLive(ultramodernDeliveryUnit, deliveryRegistration).pipe(
  Layer.provide(
    Layer.mergeAll(
      activeApplicationCompositionLive,
      corePersistenceLive,
      ActionRepositoryLive,
      ActionPermissionLive,
      ContextAccessLive,
      moduleStateGateLive,
      moduleEntrypointGatewayLive,
      operationalScopeResolverLive,
      accessEnforcementLive,
    ),
  ),
  Layer.provide(DatabaseConfigLive),
  Layer.provide(databaseIdentitiesLive),
);
const actionRuntimeLive = makeActionRuntimeLive(ultramodernDeliveryUnit, deliveryRegistration).pipe(
  Layer.provideMerge(ownerActionApprovalsLive),
  Layer.provide(
    Layer.mergeAll(
      activeApplicationCompositionLive,
      corePersistenceLive,
      ActionRepositoryLive,
      ActionPermissionLive,
      ContextAccessLive,
      moduleStateGateLive,
      moduleEntrypointGatewayLive,
      operationalScopeResolverLive,
      accessEnforcementLive,
    ),
  ),
  Layer.provide(DatabaseConfigLive),
  Layer.provide(databaseIdentitiesLive),
);
/** Action runtime bound by generated governed Action HTTP handlers mounted in the slot below. */
export const governedActionRuntimeLive = actionRuntimeLive;

/** The database of the gateway assertion redemption ledger the generated support layer redeems on. */
const gatewayAssertionRedemptionDatabaseLive = GatewayAssertionRedemptionDatabaseLive.pipe(
  Layer.provide(PgClient.layerFrom(gatewayAssertionRedemptionPgClient)),
  Layer.provide(Layer.mergeAll(DatabaseConfigLive, Reactivity.layer)),
);

export const governedReadApiHandlersLive = GovernedReadLayer.mergeAll(
  deliveryReadinessLayer,
  HttpApiBuilder.group(deliveryApi, 'ownerActionApprovals', (handlers) =>
    handlers
      .handle('approve', makeOwnerActionApproveHandler(authenticateOwnerApprovalPrincipal))
      .handle('inspect', makeOwnerActionInspectHandler(authenticateOwnerApprovalPrincipal)),
  ).pipe(Layer.provide(OwnerActionApprovalSchemaErrorLive), Layer.provide(governedActionRuntimeLive)),
  // <generated-governed-http-handler-layers>
  collectionCapabilityReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  configureMethodActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  configureProviderActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  deliveryCheckoutReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  deliveryConfigurationReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  deliveryHealthReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  pickupDirectoryReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  // </generated-governed-http-handler-layers>
).pipe(
  // <generated-governed-http-handler-support-layers>
  GovernedReadLayer.provide(
    GovernedReadLayer.mergeAll(GovernedActionPrincipalVerifierLive, GovernedGatewayAssertionRedemptionLive),
  ),
  // </generated-governed-http-handler-support-layers>
  Layer.provide(gatewayAssertionRedemptionDatabaseLive),
  Layer.provide(compositionSourceLive),
  Layer.provide(Layer.mergeAll(RequestSchemaProblemLive, nodeCryptoLayer, databaseIdentitiesLive)),
);
const resolvedApiHandlersLive = governedReadApiHandlersLive.pipe(Layer.provide(runtimeObservabilityLive), Layer.orDie);

export const makeDeliveryApiRuntime = (): EffectBffDefinition<typeof deliveryApi> &
  EffectBffRuntime<typeof deliveryApi> =>
  assembleEffectBffRuntime({
    api: deliveryApi,
    handlers: resolvedApiHandlersLive,
    transport: requestTelemetryMiddleware.pipe(Layer.provideMerge(runtimeObservabilityLive)),
  });

const apiRuntime: EffectBffDefinition<typeof deliveryApi> & EffectBffRuntime<typeof deliveryApi> =
  makeDeliveryApiRuntime();

export default apiRuntime;
