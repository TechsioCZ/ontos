import { requestTelemetryMiddleware } from '@app/core-runtime/observability/request-telemetry';
import { makeTelemetryLive } from '@app/core-runtime/observability/telemetry';
import { ModuleCallRouteLive } from '@app/shared-contracts/server/sdk-module-call-route';
import { RequestSchemaProblemLive } from '@app/shared-contracts/server/http-error-seam';
import { layer as nodeCryptoLayer } from '@effect/platform-node/NodeCrypto';
import { redactingRuntimeLoggers } from '@app/core-runtime/observability/runtime-loggers';
import {
  ContextAccessLive,
  CoreDatabasePool,
  DATABASE_POOLS,
  CorePersistenceLive,
  DatabaseConfigLive,
  defineDatabaseIdentityEnrollment,
  makeDatabaseIdentityEnrollmentLive,
  makeReadRuntimeLive,
  TenantModuleStateServiceLive,
} from '@app/core-runtime';
import type { GatewayAssertionRedemptionService, ReadRuntime } from '@app/core-runtime';
import {
  AccessDecisionLive,
  AccessEnforcementPortsLive,
  ModuleEntrypointGatewayLive,
  ModuleStateGateLive,
  OperationalScopeResolverLive,
  TenantIntentLoaderLive,
} from '@app/core-runtime/actions/runtime-wiring';
import { ActiveApplicationCompositionConfigLive } from '@app/core-runtime/modules/active-application-composition';
import { ActiveApplicationCompositionSourceLive } from '@app/core-runtime/modules/active-application-composition-source';
import { assembleEffectBffRuntime } from '@modern-js/bff-effect/assembly';
import { Effect, HttpApiBuilder, Layer } from '@modern-js/bff-effect/effect-edge';
import type { EffectBffDefinition, EffectBffRuntime } from '@modern-js/bff-effect/effect-edge';
import { PgClient } from '@effect/sql-pg';
import { Layer as GovernedReadLayer, Logger, References, Tracer } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { Reactivity } from 'effect/reactivity';

import { availabilityApi, availabilityOperationContexts } from '../shared/api.ts';
import type { OperationContext } from '../shared/api.ts';
import { ultramodernApiMarker, ultramodernDeliveryUnit } from '../shared/ultramodern-build.ts';
import { availabilityRegistration } from '../vertical.registration.ts';

// <generated-governed-http-handler-support-imports>
import { ActionPrincipalVerifierLive as GovernedActionPrincipalVerifierLive } from './auth/action-principal.ts';
import {
  GatewayAssertionRedemptionDatabaseLive,
  GatewayAssertionRedemptionLive as GovernedGatewayAssertionRedemptionLive,
  gatewayAssertionRedemptionPgClient,
} from './auth/gateway-assertion-redemption.ts';
// </generated-governed-http-handler-support-imports>
// <generated-governed-http-handler-imports>
import { admitPurchaseCandidateReadApiLive } from './admit-purchase-candidate-read-server.ts';
import { currentAvailabilityReadApiLive } from './current-availability-read-server.ts';
import { publicationAvailabilityReadApiLive } from './publication-availability-read-server.ts';
import { currentAvailabilitySetReadApiLive } from './current-availability-set-read-server.ts';
import { verifyCartAvailabilityEvidenceReadApiLive } from './verify-cart-availability-evidence-read-server.ts';
// </generated-governed-http-handler-imports>

/** This host's Core pool, stated once: every Core persistence layer of the host opens it. */
const corePersistenceLive = CorePersistenceLive.pipe(
  Layer.provide(Layer.succeed(CoreDatabasePool, DATABASE_POOLS.ownerRequest)),
);

const operationAttributes = (operationContext: OperationContext) => {
  const attributes = {
    'modernjs.operation.id': operationContext.operationId,
    'modernjs.operation.method': operationContext.method,
    'modernjs.operation.route': operationContext.routePath,
    'modernjs.operation.source': operationContext.source,
  };
  return operationContext.traceId === undefined
    ? attributes
    : { ...attributes, 'modernjs.trace.id': operationContext.traceId };
};

/** The native assembly installs handlers; the owner composes actual logging and span services here. */
const localObservabilityLive = GovernedReadLayer.mergeAll(
  Logger.layer(redactingRuntimeLoggers),
  GovernedReadLayer.effect(Tracer.Tracer, Tracer.Tracer),
  GovernedReadLayer.succeed(References.MinimumLogLevel, 'Info'),
);
const runtimeObservabilityLive = makeTelemetryLive(ultramodernApiMarker.appId).pipe(
  GovernedReadLayer.provideMerge(localObservabilityLive),
);

const availabilityReadinessLayer = HttpApiBuilder.group(availabilityApi, 'foundation', (handlers) =>
  handlers.handle('readiness', () =>
    Effect.succeed({
      checks: {
        api: 'ready' as const,
        moduleFederation: 'ready' as const,
        ssr: 'ready' as const,
        translations: 'ready' as const,
      },
      marker: {
        appId: ultramodernApiMarker.appId,
        build: ultramodernApiMarker.build,
        buildMarker: ultramodernApiMarker.buildMarker,
        deployProfile: ultramodernApiMarker.deployProfile,
        packageName: ultramodernApiMarker.packageName,
        sourceRevision: ultramodernApiMarker.sourceRevision,
        surface: ultramodernApiMarker.surface,
        unitId: ultramodernApiMarker.unitId,
        version: ultramodernApiMarker.version,
      },
      status: 'ready' as const,
      versionSkew: 'none' as const,
    }).pipe(
      Effect.withSpan('ultramodern.api.availability.readiness', {
        attributes: operationAttributes(availabilityOperationContexts.readiness),
        kind: 'server',
      }),
    ),
  ),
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
const nativeCompositionSourceLive = ActiveApplicationCompositionSourceLive.pipe(
  Layer.provide(
    FetchHttpClient.layer.pipe(
      Layer.provide(Layer.succeed(FetchHttpClient.RequestInit, { cache: 'no-store', redirect: 'manual' })),
    ),
  ),
);
const activeApplicationCompositionLive = ActiveApplicationCompositionConfigLive.pipe(
  Layer.provide(nativeCompositionSourceLive),
);
/** The module route's fetch client: no cache, no redirect, so the delegated credential reaches only the named provider. */
const moduleCallHttpClientLive = FetchHttpClient.layer.pipe(
  Layer.provide(Layer.succeed(FetchHttpClient.RequestInit, { cache: 'no-store', redirect: 'manual' })),
);
const productionReadRuntimeLive = makeReadRuntimeLive(ultramodernDeliveryUnit, availabilityRegistration).pipe(
  Layer.provide(
    Layer.mergeAll(
      corePersistenceLive,
      ContextAccessLive,
      moduleEntrypointGatewayLive,
      operationalScopeResolverLive,
      accessEnforcementLive,
    ),
  ),
  Layer.provide(Layer.mergeAll(DatabaseConfigLive, nodeCryptoLayer)),
  Layer.provide(makeDatabaseIdentityEnrollmentLive(defineDatabaseIdentityEnrollment([]))),
  Layer.provide(activeApplicationCompositionLive),
  Layer.provide(ModuleCallRouteLive.pipe(Layer.provide(Layer.mergeAll(nodeCryptoLayer, moduleCallHttpClientLive)))),
);
const productionGatewayAssertionRedemptionLive = GovernedGatewayAssertionRedemptionLive.pipe(
  Layer.provide(GatewayAssertionRedemptionDatabaseLive),
  Layer.provide(PgClient.layerFrom(gatewayAssertionRedemptionPgClient)),
  Layer.provide(Layer.mergeAll(DatabaseConfigLive, Reactivity.layer)),
);

type AvailabilityApiRuntimeArguments = readonly [
  readRuntime: Layer.Layer<ReadRuntime, Layer.Error<typeof productionReadRuntimeLive>>,
  gatewayAssertionRedemption: Layer.Layer<
    GatewayAssertionRedemptionService,
    Layer.Error<typeof productionGatewayAssertionRedemptionLive>
  >,
];

export const makeAvailabilityApiRuntime = (
  ...args: AvailabilityApiRuntimeArguments
): EffectBffDefinition<typeof availabilityApi> & EffectBffRuntime<typeof availabilityApi> => {
  const [governedReadRuntimeLive, gatewayAssertionRedemption] = args;
  const apiHandlersLive = Layer.mergeAll(
    availabilityReadinessLayer,
    // <generated-governed-http-handler-layers>
    admitPurchaseCandidateReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    currentAvailabilityReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    publicationAvailabilityReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    currentAvailabilitySetReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    verifyCartAvailabilityEvidenceReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    // </generated-governed-http-handler-layers>
  ).pipe(Layer.provide(Layer.mergeAll(GovernedActionPrincipalVerifierLive, gatewayAssertionRedemption)));

  return assembleEffectBffRuntime({
    api: availabilityApi,
    handlers: apiHandlersLive.pipe(
      Layer.provide(Layer.mergeAll(RequestSchemaProblemLive, nativeCompositionSourceLive)),
      Layer.provide(runtimeObservabilityLive),
      Layer.orDie,
    ),
    transport: requestTelemetryMiddleware.pipe(GovernedReadLayer.provideMerge(runtimeObservabilityLive)),
  });
};

const apiRuntime = makeAvailabilityApiRuntime(productionReadRuntimeLive, productionGatewayAssertionRedemptionLive);

export default apiRuntime;
