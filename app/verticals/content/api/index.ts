import { r2ImageHostLayer } from '@app/core-runtime/media/image-storage';
import { requestTelemetryMiddleware } from '@app/core-runtime/observability/request-telemetry';
import { makeTelemetryLive } from '@app/core-runtime/observability/telemetry';
import { contentBackendRegistration as governedOwnerRegistration } from '../vertical.runtime-declaration.ts';
import {
  ultramodernDeliveryUnit as governedActionDeliveryUnit,
  ultramodernApiMarker,
} from '../shared/ultramodern-build.ts';
import {
  ContextAccessLive as GovernedContextAccessLive,
  CoreDatabasePool,
  DATABASE_POOLS,
  CorePersistenceLive as GovernedCorePersistenceLive,
  DatabaseConfigLive as GovernedDatabaseConfigLive,
  defineDatabaseIdentityEnrollment,
  makeDatabaseIdentityEnrollmentLive,
  makeReadRuntimeLive as GovernedMakeReadRuntimeLive,
  makeActionRuntimeLive as GovernedMakeActionRuntimeLive,
  TenantModuleStateServiceLive as GovernedTenantModuleStateServiceLive,
} from '@app/core-runtime';
import {
  AccessDecisionLive as GovernedAccessDecisionLive,
  AccessEnforcementPortsLive as GovernedAccessEnforcementPortsLive,
  ActionPermissionLive as GovernedActionPermissionLive,
  ActionRepositoryLive as GovernedActionRepositoryLive,
  ModuleEntrypointGatewayLive as GovernedModuleEntrypointGatewayLive,
  ModuleStateGateLive as GovernedModuleStateGateLive,
  OperationalScopeResolverLive as GovernedOperationalScopeResolverLive,
  TenantIntentLoaderLive as GovernedTenantIntentLoaderLive,
} from '@app/core-runtime/actions/runtime-wiring';
import { ActiveApplicationCompositionConfigLive as GovernedApplicationCompositionConfigLive } from '@app/core-runtime/modules/active-application-composition';
import { ActiveApplicationCompositionSourceLive as GovernedApplicationCompositionSourceLive } from '@app/core-runtime/modules/active-application-composition-source';
import { layer as nodeCryptoLayer } from '@effect/platform-node/NodeCrypto';
import { PgClient } from '@effect/sql-pg';
import { ConfigProvider, Layer as GovernedReadLayer, Logger, References, Tracer } from 'effect';
import { FetchHttpClient as GovernedFetchHttpClient } from 'effect/http';
import { ModuleCallRouteLive as GovernedModuleCallRouteLive } from '@app/shared-contracts/server/sdk-module-call-route';
import { CoreSearchStaffWritersLive } from '@app/core-runtime/search/structured/persistence-write';
// <generated-governed-http-handler-support-imports>
import { ActionPrincipalVerifierLive as GovernedActionPrincipalVerifierLive } from './auth/action-principal.ts';
import {
  GatewayAssertionRedemptionDatabaseLive,
  GatewayAssertionRedemptionLive as GovernedGatewayAssertionRedemptionLive,
  gatewayAssertionRedemptionPgClient,
} from './auth/gateway-assertion-redemption.ts';
// </generated-governed-http-handler-support-imports>

// <generated-governed-http-handler-imports>
import { changeExternalDomainActionApiLive } from './change-external-domain-action-server.ts';
import { changeSelectionActionApiLive } from './change-selection-action-server.ts';
import { contentChangesReadApiLive } from './content-changes-read-server.ts';
import { contentExternalDomainsReadApiLive } from './content-external-domains-read-server.ts';
import { contentHistoryReadApiLive } from './content-history-read-server.ts';
import { contentManagementDetailReadApiLive } from './content-management-detail-read-server.ts';
import { contentManagementListReadApiLive } from './content-management-list-read-server.ts';
import { contentMediaCurrentReadApiLive } from './content-media-current-read-server.ts';
import { contentRevisionPreviewReadApiLive } from './content-revision-preview-read-server.ts';
import { contentSelectionListReadApiLive } from './content-selection-list-read-server.ts';
import { createContentActionApiLive } from './create-content-action-server.ts';
import { createVariantActionApiLive } from './create-variant-action-server.ts';
import { articleImageReadApiLive } from './article-image-read-server.ts';
import { publishedContentReadApiLive } from './published-content-read-server.ts';
import { publishedContentSetReadApiLive } from './published-content-set-read-server.ts';
import { publishedWordingReadApiLive } from './published-wording-read-server.ts';
import { publishRevisionActionApiLive } from './publish-revision-action-server.ts';
import { renameContentActionApiLive } from './rename-content-action-server.ts';
import { saveRevisionActionApiLive } from './save-revision-action-server.ts';
import { withdrawPublicationActionApiLive } from './withdraw-publication-action-server.ts';
// </generated-governed-http-handler-imports>
import { assembleEffectBffRuntime } from '@modern-js/bff-effect/assembly';
import { Effect, HttpApiBuilder, Layer } from '@modern-js/bff-effect/effect-edge';
import { Reactivity } from 'effect/reactivity';

import { contentApi, contentOperationContexts } from '../shared/api.ts';
import type { OperationContext } from '../shared/api.ts';
import { StorefrontContextVerifierLive } from '../src/integrations/storefront-context-verifier.ts';
import { contentStaffIndexUnit } from '../src/search/content.staff-index.ts';
import { ContentStaffFirstBuildLive } from '../src/services/content-staff-first-build.ts';
import { ContentRevisionStaffFirstBuildLive } from '../src/services/content-revision-staff-index.service.ts';
import { contentStaffSearchDeployment } from '../src/staff-search.registrations.ts';

/** This host's Core pool, stated once: every Core persistence layer of the host opens it. */
const governedCorePersistenceLive = GovernedCorePersistenceLive.pipe(
  GovernedReadLayer.provide(GovernedReadLayer.succeed(CoreDatabasePool, DATABASE_POOLS.ownerRequest)),
);

// Content serves from the shared runtime database identity and enrolls no owner-specific one.
const databaseIdentitiesLive = makeDatabaseIdentityEnrollmentLive(defineDatabaseIdentityEnrollment([]));

const governedTenantModuleStateServiceLive = GovernedTenantModuleStateServiceLive.pipe(
  GovernedReadLayer.provide(governedCorePersistenceLive),
);
const governedModuleStateGateLive = GovernedModuleStateGateLive.pipe(
  GovernedReadLayer.provide(governedTenantModuleStateServiceLive),
);
const governedReadRuntimeDependenciesLive = GovernedReadLayer.mergeAll(
  governedCorePersistenceLive,
  GovernedContextAccessLive,
  GovernedModuleEntrypointGatewayLive.pipe(GovernedReadLayer.provide(governedModuleStateGateLive)),
  GovernedOperationalScopeResolverLive.pipe(
    GovernedReadLayer.provide(GovernedReadLayer.mergeAll(governedCorePersistenceLive, GovernedContextAccessLive)),
  ),
);
const governedAccessEnforcementLive = GovernedAccessDecisionLive.pipe(
  GovernedReadLayer.provideMerge(GovernedAccessEnforcementPortsLive),
  GovernedReadLayer.provide(GovernedTenantIntentLoaderLive),
  GovernedReadLayer.provide(governedCorePersistenceLive),
  GovernedReadLayer.provide(GovernedDatabaseConfigLive),
  GovernedReadLayer.provide(nodeCryptoLayer),
);
const governedApplicationCompositionSourceLive = GovernedApplicationCompositionSourceLive.pipe(
  GovernedReadLayer.provide(
    GovernedFetchHttpClient.layer.pipe(
      GovernedReadLayer.provide(
        GovernedReadLayer.succeed(GovernedFetchHttpClient.RequestInit, { cache: 'no-store', redirect: 'manual' }),
      ),
    ),
  ),
);

const governedActiveApplicationCompositionLive = GovernedApplicationCompositionConfigLive.pipe(
  GovernedReadLayer.provide(governedApplicationCompositionSourceLive),
);
// The module route's fetch client: no cache, no redirect, so the delegated credential reaches only the named provider.
const governedModuleCallHttpClientLive = GovernedFetchHttpClient.layer.pipe(
  GovernedReadLayer.provide(
    GovernedReadLayer.succeed(GovernedFetchHttpClient.RequestInit, { cache: 'no-store', redirect: 'manual' }),
  ),
);
const governedReadRuntimeLive = GovernedMakeReadRuntimeLive(governedActionDeliveryUnit, governedOwnerRegistration).pipe(
  GovernedReadLayer.provide(governedReadRuntimeDependenciesLive),
  GovernedReadLayer.provide(governedActiveApplicationCompositionLive),
  GovernedReadLayer.provide(
    GovernedModuleCallRouteLive.pipe(
      GovernedReadLayer.provide(GovernedReadLayer.mergeAll(nodeCryptoLayer, governedModuleCallHttpClientLive)),
    ),
  ),
);

const operationAttributes = (operationContext: OperationContext) => {
  const base = {
    'modernjs.operation.id': operationContext.operationId,
    'modernjs.operation.method': operationContext.method,
    'modernjs.operation.route': operationContext.routePath,
    'modernjs.operation.source': operationContext.source,
  };
  return operationContext.traceId === undefined ? base : { ...base, 'modernjs.trace.id': operationContext.traceId };
};

const contentReadinessLayer = HttpApiBuilder.group(contentApi, 'foundation', (handlers) =>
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
      Effect.withSpan('ultramodern.api.content.readiness', {
        attributes: operationAttributes(contentOperationContexts.readiness),
        kind: 'server',
      }),
    ),
  ),
);

const governedActionRuntimeLive = GovernedMakeActionRuntimeLive(
  governedActionDeliveryUnit,
  governedOwnerRegistration,
).pipe(
  GovernedReadLayer.provide(
    GovernedReadLayer.mergeAll(
      governedReadRuntimeDependenciesLive,
      governedModuleStateGateLive,
      GovernedActionRepositoryLive,
      GovernedActionPermissionLive,
      governedActiveApplicationCompositionLive,
    ),
  ),
);

/**
 * Content's OntOS Search staff writers: its Action handlers write their entries in their own transactions,
 * and the first build fills the unit Core provisioned, each as Content's own writer only.
 */
const contentStaffWritersLive = CoreSearchStaffWritersLive({
  registrations: contentStaffSearchDeployment,
  writerModuleKey: contentStaffIndexUnit.writerModuleKey,
});

/** The first build of Content's OntOS Search staff unit for every Tenant Core provisioned it in. */
const contentStaffFirstBuildLive = Layer.mergeAll(ContentStaffFirstBuildLive, ContentRevisionStaffFirstBuildLive).pipe(
  GovernedReadLayer.provide(GovernedReadLayer.mergeAll(governedCorePersistenceLive, contentStaffWritersLive)),
);

export const governedReadApiHandlersLive = GovernedReadLayer.mergeAll(
  contentReadinessLayer,
  // <generated-governed-http-handler-layers>
  changeExternalDomainActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  changeSelectionActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  contentChangesReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  contentExternalDomainsReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  contentHistoryReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  contentManagementDetailReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  contentManagementListReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  contentMediaCurrentReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  contentRevisionPreviewReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  contentSelectionListReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  createContentActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  createVariantActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  articleImageReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  publishedContentReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  publishedContentSetReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  publishedWordingReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  publishRevisionActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  renameContentActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  saveRevisionActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  withdrawPublicationActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  // </generated-governed-http-handler-layers>
).pipe(
  // <generated-governed-http-handler-support-layers>
  GovernedReadLayer.provide(
    GovernedReadLayer.mergeAll(
      GovernedActionPrincipalVerifierLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
      GovernedGatewayAssertionRedemptionLive,
    ),
  ),
  // </generated-governed-http-handler-support-layers>
  // Storefront contexts and targets are confirmed by Storefront Registry's published Current read, or not at all.
  GovernedReadLayer.provide(StorefrontContextVerifierLive),
  GovernedReadLayer.provide(contentStaffWritersLive),
  // The first build of the staff unit runs for the lifetime of the handler layer; it serves no route.
  GovernedReadLayer.provide(contentStaffFirstBuildLive),
  // Every Read and Action handler of this owner runs in the Core-owned Read runtime composed above.
  GovernedReadLayer.provide(governedReadRuntimeLive),
  GovernedReadLayer.provide(governedAccessEnforcementLive),
);

const localObservabilityLive = Layer.mergeAll(
  Logger.layer([Logger.defaultLogger, Logger.tracerLogger]),
  Layer.effect(Tracer.Tracer, Tracer.Tracer),
  Layer.succeed(References.MinimumLogLevel, 'Info'),
);
const runtimeObservabilityLive = makeTelemetryLive(ultramodernApiMarker.appId).pipe(
  Layer.provideMerge(localObservabilityLive),
);

/**
 * The production HTTP assembly. Production reads the process configuration; a native acceptance test passes its own
 * configuration provider, so it exercises exactly these production layers.
 */
export const makeContentApiRuntime = (
  configuration?: ConfigProvider.ConfigProvider,
  imageHttpClient = governedModuleCallHttpClientLive,
) =>
  assembleEffectBffRuntime({
    api: contentApi,
    handlers: governedReadApiHandlersLive.pipe(
      // Assertion redemption opens its own pool under this audience's login; business handlers receive only Core's scoped transaction.
      GovernedReadLayer.provide(
        GatewayAssertionRedemptionDatabaseLive.pipe(
          GovernedReadLayer.provide(PgClient.layerFrom(gatewayAssertionRedemptionPgClient)),
          GovernedReadLayer.provide(Reactivity.layer),
        ),
      ),
      GovernedReadLayer.provide(r2ImageHostLayer('content').pipe(GovernedReadLayer.provide(imageHttpClient))),
      GovernedReadLayer.provide(governedApplicationCompositionSourceLive),
      GovernedReadLayer.provide(
        GovernedReadLayer.mergeAll(GovernedDatabaseConfigLive, nodeCryptoLayer, databaseIdentitiesLive),
      ),
      GovernedReadLayer.provide(configuration === undefined ? Layer.empty : ConfigProvider.layer(configuration)),
      GovernedReadLayer.provide(runtimeObservabilityLive),
      GovernedReadLayer.orDie,
    ),
    transport: requestTelemetryMiddleware.pipe(Layer.provideMerge(runtimeObservabilityLive)),
  });

const apiRuntime = makeContentApiRuntime();

export default apiRuntime;
