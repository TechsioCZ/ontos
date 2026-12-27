import { requestTelemetryMiddleware } from '@app/core-runtime/observability/request-telemetry';
import { makeTelemetryLive } from '@app/core-runtime/observability/telemetry';
import {
  OwnerActionApprovalSchemaErrorLive,
  makeOwnerActionApproveHandler,
  makeOwnerActionInspectHandler,
} from '@app/core-runtime/access/approvals/owner-http';
import { OwnerActionApprovals, makeOwnerActionApprovalsLive } from '@app/core-runtime/access/approvals/owner-runtime';
import { ModuleCallRouteLive } from '@app/shared-contracts/server/sdk-module-call-route';
import { CoreSearchStaffWriters } from '@app/core-runtime/search/foundation/contracts';
import { CoreSearchStaffWritersLive } from '@app/core-runtime/search/structured/persistence-write';
import { storefrontApplicationStaffIndexUnit } from '../src/search/storefront-application.staff-index.ts';
import { StorefrontApplicationStaffFirstBuildLive } from '../src/services/storefront-application-staff-index.service.ts';
import { storefrontRegistryStaffSearchDeployment } from '../src/staff-search.registrations.ts';
import { redactingRuntimeLoggers } from '@app/core-runtime/observability/runtime-loggers';
import { ActiveApplicationCompositionConfigLive } from '@app/core-runtime/modules/active-application-composition';
import { storefrontRegistryRegistration } from '../vertical.registration.ts';
import { RequestSchemaProblemLive } from '@app/shared-contracts/server/http-error-seam';
import { layer as nodeCryptoLayer } from '@effect/platform-node/NodeCrypto';
import {
  defineDatabaseIdentityEnrollment,
  makeDatabaseIdentityEnrollmentLive,
  makeActionRuntimeLive,
  ActionRuntime,
  ContextAccessLive,
  CoreDatabasePool,
  DATABASE_POOLS,
  CorePersistenceLive,
  DatabaseConfigLive,
  makeReadRuntimeLive,
  ReadRuntime,
  GatewayAssertionRedemptionService,
  TenantModuleStateServiceLive,
} from '@app/core-runtime';
import { ActiveApplicationCompositionSourceLive } from '@app/core-runtime/modules/active-application-composition-source';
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
import { microVerticalOperationAttributes } from '@app/shared-contracts';
import { assembleEffectBffRuntime } from '@modern-js/bff-effect/assembly';
import { Effect, HttpApiBuilder, HttpRouter, Layer } from '@modern-js/bff-effect/effect-edge';
import type { EffectBffDefinition, EffectBffRuntime } from '@modern-js/bff-effect/effect-edge';
import { PgClient } from '@effect/sql-pg';
import { Layer as GovernedReadLayer, References, Schema, Tracer, Logger } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { FetchHttpClient } from 'effect/http';

import { storefrontRegistryApi, storefrontRegistryOperationContexts } from '../shared/api.ts';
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
import { changeStorefrontAddressActionApiLive } from './change-storefront-address-action-server.ts';
import { changeStorefrontLanguageActionApiLive } from './change-storefront-language-action-server.ts';
import { claimStorefrontHostActionApiLive } from './claim-storefront-host-action-server.ts';
import { currentStorefrontApplicationReadApiLive } from './current-storefront-application-read-server.ts';
import { listStorefrontApplicationsReadApiLive } from './list-storefront-applications-read-server.ts';
import { manageStorefrontReaderActionApiLive } from './manage-storefront-reader-action-server.ts';
import { registerStorefrontApplicationActionApiLive } from './register-storefront-application-action-server.ts';
import { registerStorefrontClientBindingActionApiLive } from './register-storefront-client-binding-action-server.ts';
import { releaseStorefrontHostActionApiLive } from './release-storefront-host-action-server.ts';
import { resolveStorefrontClientBindingReadApiLive } from './resolve-storefront-client-binding-read-server.ts';
import { reviseStorefrontApplicationActionApiLive } from './revise-storefront-application-action-server.ts';
import { revokeStorefrontClientBindingActionApiLive } from './revoke-storefront-client-binding-action-server.ts';
import { storefrontAddressesReadApiLive } from './storefront-addresses-read-server.ts';
import { storefrontApplicationHostsReadApiLive } from './storefront-application-hosts-read-server.ts';
import { storefrontApplicationsReadApiLive } from './storefront-applications-read-server.ts';
import { transferStorefrontHostActionApiLive } from './transfer-storefront-host-action-server.ts';
import { setStorefrontDispatchTimeActionApiLive } from './set-storefront-dispatch-time-action-server.ts';
import { storefrontDispatchTimeReadApiLive } from './storefront-dispatch-time-read-server.ts';
import { verifyCurrentStorefrontApplicationV1ReadApiLive } from './verify-current-storefront-application-v1-read-server.ts';
// </generated-governed-http-handler-imports>
import {
  resolveStorefrontRegistryShellOrigin,
  storefrontRegistryCorsAllowedHeaders,
  storefrontRegistryCorsAllowedMethods,
  storefrontRegistryCorsAllowedOrigins,
} from './runtime-support.ts';

const databaseIdentitiesLive = makeDatabaseIdentityEnrollmentLive(defineDatabaseIdentityEnrollment([]));
/** This host's Core pool, stated once: every Core persistence layer of the host opens it. */
const corePersistenceLive = CorePersistenceLive.pipe(
  Layer.provide(Layer.succeed(CoreDatabasePool, DATABASE_POOLS.ownerRequest)),
);

const storefrontRegistryReadinessLayer = HttpApiBuilder.group(storefrontRegistryApi, 'foundation', (handlers) =>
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
      Effect.withSpan('ultramodern.api.storefrontRegistry.readiness', {
        attributes: microVerticalOperationAttributes(storefrontRegistryOperationContexts.readiness),
        kind: 'server',
      }),
    ),
  ),
);

declare const ULTRAMODERN_SHELL_ORIGIN: unknown;

const readShellOrigin = () => {
  const configuredShellOrigin = (() => {
    try {
      return ULTRAMODERN_SHELL_ORIGIN;
    } catch {
      return null;
    }
  })();
  return resolveStorefrontRegistryShellOrigin(
    Schema.is(Schema.String)(configuredShellOrigin) ? configuredShellOrigin : undefined,
  );
};

const localObservabilityLive = Layer.mergeAll(
  Logger.layer(redactingRuntimeLoggers),
  Layer.effect(Tracer.Tracer, Tracer.Tracer),
  Layer.succeed(References.MinimumLogLevel, 'Info'),
);
const runtimeObservabilityLive = makeTelemetryLive(ultramodernApiMarker.appId).pipe(
  Layer.provideMerge(localObservabilityLive),
);
const compositionSourceLive = ActiveApplicationCompositionSourceLive.pipe(
  Layer.provide(
    FetchHttpClient.layer.pipe(
      Layer.provide(Layer.succeed(FetchHttpClient.RequestInit, { cache: 'no-store', redirect: 'manual' })),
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
  Layer.provide(databaseIdentitiesLive),
);
const operationalScopeResolverLive = OperationalScopeResolverLive.pipe(
  Layer.provide(Layer.mergeAll(corePersistenceLive, ContextAccessLive, accessEnforcementLive)),
);
const moduleEntrypointGatewayLive = ModuleEntrypointGatewayLive.pipe(Layer.provide(moduleStateGateLive));
const ownerActionApprovalsLive = makeOwnerActionApprovalsLive(
  ultramodernDeliveryUnit,
  storefrontRegistryRegistration,
).pipe(
  Layer.provide(
    Layer.mergeAll(
      ActiveApplicationCompositionConfigLive.pipe(Layer.provide(compositionSourceLive)),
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
  Layer.provide(Layer.mergeAll(DatabaseConfigLive, nodeCryptoLayer)),
  Layer.provide(databaseIdentitiesLive),
);

const productionActionRuntimeLive = makeActionRuntimeLive(ultramodernDeliveryUnit, storefrontRegistryRegistration).pipe(
  Layer.provideMerge(ownerActionApprovalsLive),
  Layer.provide(
    Layer.mergeAll(
      ActiveApplicationCompositionConfigLive.pipe(Layer.provide(compositionSourceLive)),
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
  Layer.provide(Layer.mergeAll(DatabaseConfigLive, nodeCryptoLayer)),
  Layer.provide(databaseIdentitiesLive),
);
const activeApplicationCompositionLive = ActiveApplicationCompositionConfigLive.pipe(
  Layer.provide(compositionSourceLive),
);
/** The module route's fetch client: no cache, no redirect, so the delegated credential reaches only the named provider. */
const moduleCallHttpClientLive = FetchHttpClient.layer.pipe(
  Layer.provide(Layer.succeed(FetchHttpClient.RequestInit, { cache: 'no-store', redirect: 'manual' })),
);
const productionReadRuntimeLive = makeReadRuntimeLive(ultramodernDeliveryUnit, storefrontRegistryRegistration).pipe(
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
  Layer.provide(activeApplicationCompositionLive),
  Layer.provide(databaseIdentitiesLive),
  Layer.provide(ModuleCallRouteLive.pipe(Layer.provide(Layer.mergeAll(nodeCryptoLayer, moduleCallHttpClientLive)))),
);

const productionGatewayAssertionRedemptionLive = GovernedGatewayAssertionRedemptionLive.pipe(
  Layer.provide(GatewayAssertionRedemptionDatabaseLive),
  Layer.provide(PgClient.layerFrom(gatewayAssertionRedemptionPgClient)),
  Layer.provide(Layer.mergeAll(DatabaseConfigLive, Reactivity.layer)),
);

/**
 * Storefront Registry's OntOS Search staff writers: its application Actions write the application entries in their own
 * transactions, and the first build fills the unit Core provisioned, each as Storefront Registry's own writer only.
 */
const storefrontApplicationStaffWritersLive = CoreSearchStaffWritersLive({
  registrations: storefrontRegistryStaffSearchDeployment,
  writerModuleKey: storefrontApplicationStaffIndexUnit.writerModuleKey,
});

/** The first build of the Storefront application staff unit for every Tenant Core provisioned it in. */
const storefrontApplicationStaffFirstBuildLive = StorefrontApplicationStaffFirstBuildLive.pipe(
  Layer.provide(Layer.mergeAll(corePersistenceLive, storefrontApplicationStaffWritersLive, databaseIdentitiesLive)),
  Layer.provide(DatabaseConfigLive),
);

type StorefrontRegistryApiRuntimeArguments = readonly [
  readRuntime: Layer.Layer<ReadRuntime, Layer.Error<typeof productionReadRuntimeLive>>,
  actionRuntime: Layer.Layer<ActionRuntime | OwnerActionApprovals, Layer.Error<typeof productionActionRuntimeLive>>,
  gatewayAssertionRedemption: Layer.Layer<
    GatewayAssertionRedemptionService,
    Layer.Error<typeof productionGatewayAssertionRedemptionLive>
  >,
  /** The OntOS Search staff writers the Actions write their entries with. */
  staffWriters: Layer.Layer<CoreSearchStaffWriters>,
  /** The first build of the application staff unit; production runs it, a test of the HTTP assembly need not. */
  staffFirstBuild?: Layer.Layer<never, Layer.Error<typeof storefrontApplicationStaffFirstBuildLive>>,
];

export const makeStorefrontRegistryApiRuntime = (
  ...args: StorefrontRegistryApiRuntimeArguments
): EffectBffDefinition<typeof storefrontRegistryApi> & EffectBffRuntime<typeof storefrontRegistryApi> => {
  const [
    governedReadRuntimeLive,
    governedActionRuntimeLive,
    gatewayAssertionRedemption,
    staffWriters,
    staffFirstBuild,
  ] = args;
  const actionPrincipalVerifierLive = GovernedActionPrincipalVerifierLive.pipe(
    Layer.provide(governedActionRuntimeLive),
  );
  const apiHandlersLive = Layer.mergeAll(
    storefrontRegistryReadinessLayer,
    HttpApiBuilder.group(storefrontRegistryApi, 'ownerActionApprovals', (handlers) =>
      handlers
        .handle('approve', makeOwnerActionApproveHandler(authenticateOwnerApprovalPrincipal))
        .handle('inspect', makeOwnerActionInspectHandler(authenticateOwnerApprovalPrincipal)),
    ).pipe(
      GovernedReadLayer.provide(OwnerActionApprovalSchemaErrorLive),
      GovernedReadLayer.provide(governedActionRuntimeLive),
    ),
    // <generated-governed-http-handler-layers>
    changeStorefrontAddressActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    changeStorefrontLanguageActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    claimStorefrontHostActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    currentStorefrontApplicationReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    listStorefrontApplicationsReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    manageStorefrontReaderActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    registerStorefrontApplicationActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    registerStorefrontClientBindingActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    releaseStorefrontHostActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    resolveStorefrontClientBindingReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    reviseStorefrontApplicationActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    revokeStorefrontClientBindingActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    storefrontAddressesReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    storefrontApplicationHostsReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    storefrontApplicationsReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    transferStorefrontHostActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    setStorefrontDispatchTimeActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    storefrontDispatchTimeReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    verifyCurrentStorefrontApplicationV1ReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    // </generated-governed-http-handler-layers>
  ).pipe(
    Layer.provide(staffWriters),
    // The first build of the staff unit runs for the lifetime of the handler layer; it serves no route.
    Layer.provide(staffFirstBuild ?? Layer.empty),
    Layer.provide(Layer.mergeAll(actionPrincipalVerifierLive, gatewayAssertionRedemption)),
  );
  const resolvedApiHandlersLive = apiHandlersLive.pipe(
    Layer.provide(Layer.mergeAll(RequestSchemaProblemLive, databaseIdentitiesLive, compositionSourceLive)),
    Layer.provide(runtimeObservabilityLive),
    Layer.orDie,
  );
  const transportLive = HttpRouter.cors({
    allowedHeaders: [...storefrontRegistryCorsAllowedHeaders],
    allowedMethods: [...storefrontRegistryCorsAllowedMethods],
    allowedOrigins: storefrontRegistryCorsAllowedOrigins(readShellOrigin()),
    maxAge: 600,
  });

  return assembleEffectBffRuntime({
    api: storefrontRegistryApi,
    handlers: resolvedApiHandlersLive,
    transport: Layer.mergeAll(transportLive, requestTelemetryMiddleware).pipe(
      Layer.provideMerge(runtimeObservabilityLive),
    ),
  });
};

/** Explicit owner assembly from already verified caller-owned test/runtime services. */
export const storefrontRegistryApiRuntimeFromContext = Effect.gen(function* assembleStorefrontRegistryApiRuntime() {
  const readRuntime = yield* ReadRuntime;
  const actionRuntime = yield* ActionRuntime;
  const ownerApprovals = yield* OwnerActionApprovals;
  const redemption = yield* GatewayAssertionRedemptionService;
  return makeStorefrontRegistryApiRuntime(
    Layer.succeed(ReadRuntime, readRuntime),
    Layer.merge(Layer.succeed(ActionRuntime, actionRuntime), Layer.succeed(OwnerActionApprovals, ownerApprovals)),
    Layer.succeed(GatewayAssertionRedemptionService, redemption),
    Layer.succeed(CoreSearchStaffWriters, yield* CoreSearchStaffWriters),
  );
});

const apiRuntime = makeStorefrontRegistryApiRuntime(
  productionReadRuntimeLive,
  productionActionRuntimeLive,
  productionGatewayAssertionRedemptionLive,
  storefrontApplicationStaffWritersLive,
  storefrontApplicationStaffFirstBuildLive,
);

export default apiRuntime;
