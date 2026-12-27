import { requestTelemetryMiddleware } from '@app/core-runtime/observability/request-telemetry';
import { makeTelemetryLive } from '@app/core-runtime/observability/telemetry';
import {
  OwnerActionApprovalSchemaErrorLive,
  makeOwnerActionApproveHandler,
  makeOwnerActionInspectHandler,
} from '@app/core-runtime/access/approvals/owner-http';
import { makeOwnerActionApprovalsLive } from '@app/core-runtime/access/approvals/owner-runtime';
import { ModuleCallRouteLive } from '@app/shared-contracts/server/sdk-module-call-route';
import { projectsBackendRegistration } from '../vertical.runtime-declaration.ts';
import {
  CoreSearchProjectionStoreLive,
  CoreSearchQueryRuntimeLive,
  defineDatabaseIdentityEnrollment,
  makeDatabaseIdentityEnrollmentLive,
  makeActionRuntimeLive,
  ActionAuthorizationPreflightDatabaseLive,
  ContextAccessLive as GovernedContextAccessLive,
  CoreDatabasePool,
  DATABASE_POOLS,
  CorePersistenceLive as GovernedCorePersistenceLive,
  DatabaseConfigLive as GovernedDatabaseConfigLive,
  makeReadRuntimeLive as GovernedMakeReadRuntimeLive,
  TenantModuleStateServiceLive as GovernedTenantModuleStateServiceLive,
} from '@app/core-runtime';
import { ActiveApplicationCompositionConfigLive } from '@app/core-runtime/modules/active-application-composition';
import { layer as nodeCryptoLayer } from '@effect/platform-node/NodeCrypto';
import { RequestSchemaProblemLive } from '@app/shared-contracts/server/http-error-seam';
import {
  AccessDecisionLive,
  AccessEnforcementPortsLive,
  ActionPermissionLive,
  ActionRepositoryLive,
  ModuleEntrypointGatewayLive as GovernedModuleEntrypointGatewayLive,
  ModuleStateGateLive as GovernedModuleStateGateLive,
  OperationalScopeResolverLive as GovernedOperationalScopeResolverLive,
  TenantIntentLoaderLive,
} from '@app/core-runtime/actions/runtime-wiring';
import { ActiveApplicationCompositionSourceLive as GovernedApplicationCompositionSourceLive } from '@app/core-runtime/modules/active-application-composition-source';
import { Layer as GovernedReadLayer, Logger, References, Tracer } from 'effect';
import { FetchHttpClient as GovernedFetchHttpClient } from 'effect/http';
import { assembleEffectBffRuntime } from '@modern-js/bff-effect/assembly';
import { Effect, HttpApiBuilder, Layer, Schema } from '@modern-js/bff-effect/effect-edge';
import { projectsApi, projectsOperationContexts, projectsMarkerSchema } from '../shared/api.ts';
import type { OperationContext } from '../shared/api.ts';
import { ultramodernDeliveryUnit, ultramodernApiMarker } from '../shared/ultramodern-build.ts';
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
import { PgClient as GovernedPgClient } from '@effect/sql-pg';
import { Reactivity as GovernedReactivity } from 'effect/reactivity';
// </generated-governed-http-handler-support-imports>
import { projectDestinationAuthorityLive } from '../src/access/project-destination-authority.ts';
import { CoreSearchStaffWritersLive } from '@app/core-runtime/search/structured/persistence-write';
import { projectStaffIndexUnit } from '../src/search/project.staff-index.ts';
import { ProjectStaffFirstBuildLive } from '../src/services/project-staff-index.service.ts';
import { projectsStaffSearchDeployment } from '../src/staff-search.registrations.ts';

// <generated-governed-http-handler-imports>
import { archiveProjectActionApiLive } from './archive-project-action-server.ts';
import { createProjectActionApiLive } from './create-project-action-server.ts';
import { listProjectsReadApiLive } from './list-projects-read-server.ts';
import { moveProjectActionApiLive } from './move-project-action-server.ts';
import { projectOwnerCandidatesReadApiLive } from './project-owner-candidates-read-server.ts';
import { projectsReadApiLive } from './projects-search-server.ts';
import { readProjectReadApiLive } from './read-project-read-server.ts';
import { requestSearchRebuildActionApiLive } from './request-search-rebuild-action-server.ts';
import { unarchiveProjectActionApiLive } from './unarchive-project-action-server.ts';
import { updateProjectActionApiLive } from './update-project-action-server.ts';
// </generated-governed-http-handler-imports>

const databaseIdentitiesLive = makeDatabaseIdentityEnrollmentLive(defineDatabaseIdentityEnrollment([]));
/** This host's Core pool, stated once: every Core persistence layer of the host opens it. */
const governedCorePersistenceLive = GovernedCorePersistenceLive.pipe(
  GovernedReadLayer.provide(GovernedReadLayer.succeed(CoreDatabasePool, DATABASE_POOLS.ownerRequest)),
);

const governedTenantModuleStateServiceLive = GovernedTenantModuleStateServiceLive.pipe(
  GovernedReadLayer.provide(governedCorePersistenceLive),
);
const governedModuleStateGateLive = GovernedModuleStateGateLive.pipe(
  GovernedReadLayer.provide(governedTenantModuleStateServiceLive),
);
const accessEnforcementLive = AccessDecisionLive.pipe(
  GovernedReadLayer.provideMerge(AccessEnforcementPortsLive),
  GovernedReadLayer.provide(TenantIntentLoaderLive),
  GovernedReadLayer.provide(governedCorePersistenceLive),
  GovernedReadLayer.provide(GovernedDatabaseConfigLive),
  GovernedReadLayer.provide(nodeCryptoLayer),
);
const governedReadRuntimeDependenciesLive = GovernedReadLayer.mergeAll(
  governedCorePersistenceLive,
  GovernedContextAccessLive,
  GovernedModuleEntrypointGatewayLive.pipe(GovernedReadLayer.provide(governedModuleStateGateLive)),
  GovernedOperationalScopeResolverLive.pipe(
    GovernedReadLayer.provide(
      GovernedReadLayer.mergeAll(governedCorePersistenceLive, GovernedContextAccessLive, accessEnforcementLive),
    ),
  ),
  accessEnforcementLive,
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
const activeApplicationCompositionLive = ActiveApplicationCompositionConfigLive.pipe(
  GovernedReadLayer.provide(governedApplicationCompositionSourceLive),
);
/** The module route's fetch client: no cache, no redirect, so the delegated credential reaches only the named provider. */
const moduleCallHttpClientLive = GovernedFetchHttpClient.layer.pipe(
  GovernedReadLayer.provide(
    GovernedReadLayer.succeed(GovernedFetchHttpClient.RequestInit, { cache: 'no-store', redirect: 'manual' }),
  ),
);
const governedReadRuntimeLive = GovernedMakeReadRuntimeLive(ultramodernDeliveryUnit, projectsBackendRegistration).pipe(
  GovernedReadLayer.provide(governedReadRuntimeDependenciesLive),
  GovernedReadLayer.provide(activeApplicationCompositionLive),
  GovernedReadLayer.provide(
    ModuleCallRouteLive.pipe(
      GovernedReadLayer.provide(GovernedReadLayer.mergeAll(nodeCryptoLayer, moduleCallHttpClientLive)),
    ),
  ),
);

// O11 both ends: a hierarchy change also asks this gate about its destination parent, through the
// module's own owner rule, so the second question is the same authority and never a second system.
const governedOwnerAuthorizationLive = projectDestinationAuthorityLive.pipe(
  GovernedReadLayer.provide(accessEnforcementLive),
);
const ownerActionApprovalsLive = makeOwnerActionApprovalsLive(
  ultramodernDeliveryUnit,
  projectsBackendRegistration,
).pipe(
  GovernedReadLayer.provide(
    GovernedReadLayer.mergeAll(
      governedCorePersistenceLive,
      ActionRepositoryLive,
      ActionPermissionLive,
      GovernedContextAccessLive,
      governedModuleStateGateLive,
      GovernedModuleEntrypointGatewayLive.pipe(GovernedReadLayer.provide(governedModuleStateGateLive)),
      GovernedOperationalScopeResolverLive.pipe(
        GovernedReadLayer.provide(
          GovernedReadLayer.mergeAll(governedCorePersistenceLive, GovernedContextAccessLive, accessEnforcementLive),
        ),
      ),
      ActionAuthorizationPreflightDatabaseLive.pipe(GovernedReadLayer.provideMerge(governedCorePersistenceLive)),
      activeApplicationCompositionLive,
      accessEnforcementLive,
      governedOwnerAuthorizationLive,
    ),
  ),
  GovernedReadLayer.provide(GovernedDatabaseConfigLive),
  GovernedReadLayer.provide(databaseIdentitiesLive),
);

const governedActionRuntimeLive = makeActionRuntimeLive(ultramodernDeliveryUnit, projectsBackendRegistration).pipe(
  GovernedReadLayer.provideMerge(ownerActionApprovalsLive),
  GovernedReadLayer.provide(
    GovernedReadLayer.mergeAll(
      governedCorePersistenceLive,
      ActionRepositoryLive,
      ActionPermissionLive,
      GovernedContextAccessLive,
      governedModuleStateGateLive,
      GovernedModuleEntrypointGatewayLive.pipe(GovernedReadLayer.provide(governedModuleStateGateLive)),
      GovernedOperationalScopeResolverLive.pipe(
        GovernedReadLayer.provide(
          GovernedReadLayer.mergeAll(governedCorePersistenceLive, GovernedContextAccessLive, accessEnforcementLive),
        ),
      ),
      ActionAuthorizationPreflightDatabaseLive.pipe(GovernedReadLayer.provideMerge(governedCorePersistenceLive)),
      activeApplicationCompositionLive,
      accessEnforcementLive,
      governedOwnerAuthorizationLive,
    ),
  ),
  GovernedReadLayer.provide(GovernedDatabaseConfigLive),
  GovernedReadLayer.provide(databaseIdentitiesLive),
);

/**
 * Projects' OntOS Search staff writers: its Action handlers write the Project entries in their own transactions, and
 * the first build fills the unit Core provisioned, each as Projects' own writer only.
 */
const projectStaffWritersLive = CoreSearchStaffWritersLive({
  registrations: projectsStaffSearchDeployment,
  writerModuleKey: projectStaffIndexUnit.writerModuleKey,
});

/** The first build of the Project staff unit for every Tenant Core provisioned it in. */
const projectStaffFirstBuildLive = ProjectStaffFirstBuildLive.pipe(
  GovernedReadLayer.provide(GovernedReadLayer.mergeAll(governedCorePersistenceLive, projectStaffWritersLive)),
);

export const governedReadApiHandlersLive = GovernedReadLayer.mergeAll(
  HttpApiBuilder.group(projectsApi, 'ownerActionApprovals', (handlers) =>
    handlers
      .handle('approve', makeOwnerActionApproveHandler(authenticateOwnerApprovalPrincipal))
      .handle('inspect', makeOwnerActionInspectHandler(authenticateOwnerApprovalPrincipal)),
  ).pipe(
    GovernedReadLayer.provide(OwnerActionApprovalSchemaErrorLive),
    GovernedReadLayer.provide(governedActionRuntimeLive),
  ),
  // <generated-governed-http-handler-layers>
  archiveProjectActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  createProjectActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  listProjectsReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  moveProjectActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  projectOwnerCandidatesReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  projectsReadApiLive.pipe(
    GovernedReadLayer.provide(governedReadRuntimeLive),
    GovernedReadLayer.provide(
      CoreSearchQueryRuntimeLive.pipe(GovernedReadLayer.provide(CoreSearchProjectionStoreLive)),
    ),
  ),
  readProjectReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  requestSearchRebuildActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  unarchiveProjectActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  updateProjectActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  // </generated-governed-http-handler-layers>
).pipe(
  // <generated-governed-http-handler-support-layers>
  GovernedReadLayer.provide(
    GovernedReadLayer.mergeAll(
      GovernedActionPrincipalVerifierLive,
      GovernedGatewayAssertionRedemptionLive.pipe(
        GovernedReadLayer.provide(GatewayAssertionRedemptionDatabaseLive),
        GovernedReadLayer.provide(GovernedPgClient.layerFrom(gatewayAssertionRedemptionPgClient)),
        GovernedReadLayer.provide(GovernedReadLayer.mergeAll(GovernedDatabaseConfigLive, GovernedReactivity.layer)),
      ),
    ),
  ),
  GovernedReadLayer.provide(
    GovernedReadLayer.mergeAll(
      GovernedActionPrincipalVerifierLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
      GovernedGatewayAssertionRedemptionLive.pipe(
        GovernedReadLayer.provide(GatewayAssertionRedemptionDatabaseLive),
        GovernedReadLayer.provide(GovernedPgClient.layerFrom(gatewayAssertionRedemptionPgClient)),
        GovernedReadLayer.provide(GovernedReadLayer.mergeAll(GovernedDatabaseConfigLive, GovernedReactivity.layer)),
      ),
    ),
  ),
  // </generated-governed-http-handler-support-layers>
  GovernedReadLayer.provide(projectStaffWritersLive),
  // The first build of the staff unit runs for the lifetime of the handler layer; it serves no route.
  GovernedReadLayer.provide(projectStaffFirstBuildLive),
  GovernedReadLayer.provide(governedReadRuntimeDependenciesLive),
);

const operationAttributes = (operationContext: OperationContext) => {
  const attributes = {
    'modernjs.operation.id': operationContext.operationId,
    'modernjs.operation.method': operationContext.method,
    'modernjs.operation.route': operationContext.routePath,
    'modernjs.operation.source': operationContext.source,
  };
  if (operationContext.traceId !== undefined) {
    Object.assign(attributes, { 'modernjs.trace.id': operationContext.traceId });
  }
  return attributes;
};

const projectsReadinessLayer = HttpApiBuilder.group(projectsApi, 'foundation', (handlers) =>
  handlers.handle('readiness', () =>
    Schema.decodeEffect(projectsMarkerSchema)(ultramodernApiMarker).pipe(
      Effect.orDie,
      Effect.map((marker) => ({
        checks: {
          api: 'ready' as const,
          moduleFederation: 'ready' as const,
          ssr: 'ready' as const,
          translations: 'ready' as const,
        },
        marker,
        status: 'ready' as const,
        versionSkew: 'none' as const,
      })),
      Effect.withSpan('ultramodern.api.projects.readiness', {
        attributes: operationAttributes(projectsOperationContexts.readiness),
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

const projectsApiHandlersLive = Layer.mergeAll(projectsReadinessLayer, governedReadApiHandlersLive).pipe(
  Layer.provide(Layer.mergeAll(governedApplicationCompositionSourceLive, RequestSchemaProblemLive)),
  Layer.provide(Layer.mergeAll(GovernedDatabaseConfigLive, nodeCryptoLayer, databaseIdentitiesLive)),
  Layer.provide(runtimeObservabilityLive),
  Layer.orDie,
);

export default assembleEffectBffRuntime({
  api: projectsApi,
  handlers: projectsApiHandlersLive,
  transport: requestTelemetryMiddleware.pipe(Layer.provideMerge(runtimeObservabilityLive)),
});
