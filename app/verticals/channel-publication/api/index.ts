import { requestTelemetryMiddleware } from '@app/core-runtime/observability/request-telemetry';
import { makeTelemetryLive } from '@app/core-runtime/observability/telemetry';
import { channelPublicationRegistration as governedOwnerRegistration } from '../vertical.registration.ts';
import {
  ultramodernDeliveryUnit as governedActionDeliveryUnit,
  ultramodernApiMarker,
} from '../shared/ultramodern-build.ts';
import {
  ContextAccessLive as GovernedContextAccessLive,
  defineDatabaseIdentityEnrollment,
  makeDatabaseIdentityEnrollmentLive,
  CoreDatabasePool,
  DATABASE_POOLS,
  OwnerDatabasePool,
  CorePersistenceLive as GovernedCorePersistenceLive,
  DatabaseConfigLive as GovernedDatabaseConfigLive,
  makeReadRuntimeLive as GovernedMakeReadRuntimeLive,
  makeActionRuntimeLive as GovernedMakeActionRuntimeLive,
  TenantModuleStateServiceLive as GovernedTenantModuleStateServiceLive,
  TenantServingStatusLive,
  TenantWorkloadBindingStatusLive,
  SystemPrincipalContextResolverLive,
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
import { Layer as GovernedReadLayer, Logger, References, Tracer } from 'effect';
import { FetchHttpClient as GovernedFetchHttpClient } from 'effect/http';
import { ModuleCallRouteLive as GovernedModuleCallRouteLive } from '@app/shared-contracts/server/sdk-module-call-route';
// <generated-governed-http-handler-support-imports>
import { ActionPrincipalVerifierLive as GovernedActionPrincipalVerifierLive } from './auth/action-principal.ts';
import {
  GatewayAssertionRedemptionDatabaseLive,
  GatewayAssertionRedemptionLive as GovernedGatewayAssertionRedemptionLive,
  gatewayAssertionRedemptionPgClient,
} from './auth/gateway-assertion-redemption.ts';
// </generated-governed-http-handler-support-imports>
import { PgClient as GovernedPgClient } from '@effect/sql-pg';
import { Mac as GovernedMac, SecureRandom as GovernedSecureRandom } from 'effect/crypto';
import { Reactivity as GovernedReactivity } from 'effect/reactivity';

// <generated-governed-http-handler-imports>
import { activateFeedActionApiLive } from './activate-feed-action-server.ts';
import { admitOwnerRefreshActionApiLive } from './admit-owner-refresh-action-server.ts';
import { admitScheduledRefreshActionApiLive } from './admit-scheduled-refresh-action-server.ts';
import { attestRegistrationReleaseActionApiLive } from './attest-registration-release-action-server.ts';
import { changeExclusionActionApiLive } from './change-exclusion-action-server.ts';
import { createTargetActionApiLive } from './create-target-action-server.ts';
import { currentSitemapTargetsReadApiLive } from './current-sitemap-targets-read-server.ts';
import { deactivateFeedActionApiLive } from './deactivate-feed-action-server.ts';
import { issueRevisionActionApiLive } from './issue-revision-action-server.ts';
import { itemExplanationReadApiLive } from './item-explanation-read-server.ts';
import { listTargetsReadApiLive } from './list-targets-read-server.ts';
import { operationOutcomeReadApiLive } from './operation-outcome-read-server.ts';
import { problemGroupsReadApiLive } from './problem-groups-read-server.ts';
import { recordInvalidationActionApiLive } from './record-invalidation-action-server.ts';
import { recoverTargetActionApiLive } from './recover-target-action-server.ts';
import { requestManualRefreshActionApiLive } from './request-manual-refresh-action-server.ts';
import { setCategoryMappingActionApiLive } from './set-category-mapping-action-server.ts';
import { setOfferOverrideActionApiLive } from './set-offer-override-action-server.ts';
import { setRefreshIntervalActionApiLive } from './set-refresh-interval-action-server.ts';
import { statusSummaryReadApiLive } from './status-summary-read-server.ts';
import { targetDetailReadApiLive } from './target-detail-read-server.ts';
import { updateConfigurationActionApiLive } from './update-configuration-action-server.ts';
import { withdrawTargetActionApiLive } from './withdraw-target-action-server.ts';
// </generated-governed-http-handler-imports>
import { assembleEffectBffRuntime } from '@modern-js/bff-effect/assembly';
import { Effect, HttpApiBuilder } from '@modern-js/bff-effect/effect-edge';

import { channelPublicationApi, channelPublicationOperationContexts } from '../shared/api.ts';
import type { OperationContext } from '../shared/api.ts';
import {
  publicDocumentsAnswersLive,
  publicDocumentsApiLive,
  publicDocumentsUntracedLive,
  publicServingConfigLive,
} from './public-documents-server.ts';
import { ChannelPublicationPgClientLive } from '../src/database/client.ts';
import { restoreHoldLive } from '../src/refresh/restore-hold.ts';
import { PublicDocumentsLive } from '../src/serving/public-documents.service.ts';
import { ChannelPublicationPortsLive } from '../src/owners/composition.ts';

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

const channelPublicationReadinessLayer = HttpApiBuilder.group(channelPublicationApi, 'foundation', (handlers) =>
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
      Effect.withSpan('ultramodern.api.channelPublication.readiness', {
        attributes: operationAttributes(channelPublicationOperationContexts.readiness),
        kind: 'server',
      }),
    ),
  ),
);

// This owner's own connections under the runtime login, shared by everything of the unit that reads its tables directly.
const ownerDatabasePoolLive = GovernedReadLayer.succeed(OwnerDatabasePool, DATABASE_POOLS.ownerPrivate);
const ownerPgClientLive = ChannelPublicationPgClientLive.pipe(
  GovernedReadLayer.provide(GovernedReadLayer.mergeAll(ownerDatabasePoolLive, GovernedReactivity.layer)),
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

// The public documents read this owner's own tables over its own connections, under the runtime login.
const publicDocumentsServiceLive = PublicDocumentsLive.pipe(
  GovernedReadLayer.provide(
    GovernedReadLayer.mergeAll(
      publicServingConfigLive.pipe(GovernedReadLayer.provide(ownerDatabasePoolLive)),
      restoreHoldLive,
      ownerPgClientLive,
      governedTenantModuleStateServiceLive,
      TenantServingStatusLive.pipe(GovernedReadLayer.provide(governedCorePersistenceLive)),
      TenantWorkloadBindingStatusLive.pipe(GovernedReadLayer.provide(governedCorePersistenceLive)),
    ),
  ),
);

// The public document keys are derived with HMAC (#1735).
const publicKeyMacLive = GovernedMac.layerWebCrypto.pipe(
  GovernedReadLayer.provide(GovernedSecureRandom.layerWebCrypto),
);

export const governedReadApiHandlersLive = GovernedReadLayer.mergeAll(
  channelPublicationReadinessLayer,
  // Anonymous by design (#1736): the public document boundary of this unit, under the runtime login and Core's module state.
  publicDocumentsApiLive.pipe(GovernedReadLayer.provide(publicDocumentsServiceLive)),
  // <generated-governed-http-handler-layers>
  activateFeedActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  admitOwnerRefreshActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  admitScheduledRefreshActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  attestRegistrationReleaseActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  changeExclusionActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  createTargetActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  currentSitemapTargetsReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  deactivateFeedActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  issueRevisionActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  itemExplanationReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  listTargetsReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  operationOutcomeReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  problemGroupsReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  recordInvalidationActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  recoverTargetActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  requestManualRefreshActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  setCategoryMappingActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  setOfferOverrideActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  setRefreshIntervalActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  statusSummaryReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  targetDetailReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  updateConfigurationActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  withdrawTargetActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  // </generated-governed-http-handler-layers>
).pipe(
  // <generated-governed-http-handler-support-layers>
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
  // The status Read asks which workload enrollments stand and what the restore hold says (#1741, #2244).
  GovernedReadLayer.provide(
    GovernedReadLayer.mergeAll(
      SystemPrincipalContextResolverLive.pipe(GovernedReadLayer.provide(governedCorePersistenceLive)),
      GovernedSecureRandom.layerWebCrypto,
      restoreHoldLive,
    ),
  ),
  // Every Read and Action handler of this owner runs in the Core-owned Read runtime composed above.
  GovernedReadLayer.provide(governedReadRuntimeLive),
  GovernedReadLayer.provide(governedAccessEnforcementLive),
);

const localObservabilityLive = GovernedReadLayer.mergeAll(
  Logger.layer([Logger.defaultLogger, Logger.tracerLogger]),
  GovernedReadLayer.effect(Tracer.Tracer, Tracer.Tracer),
  GovernedReadLayer.succeed(References.MinimumLogLevel, 'Info'),
);
const runtimeObservabilityLive = makeTelemetryLive(ultramodernApiMarker.appId).pipe(
  GovernedReadLayer.provideMerge(localObservabilityLive),
);

export const makeChannelPublicationApiRuntime = () =>
  assembleEffectBffRuntime({
    api: channelPublicationApi,
    handlers: governedReadApiHandlersLive.pipe(
      // Assertion redemption opens its own pool under this audience's login; business handlers receive only Core's scoped transaction.
      // Every owner input is a port that fails closed. No other binding is reachable from production.
      GovernedReadLayer.provide(ChannelPublicationPortsLive),
      GovernedReadLayer.provide(publicKeyMacLive),
      GovernedReadLayer.provide(governedApplicationCompositionSourceLive),
      GovernedReadLayer.provide(
        GovernedReadLayer.mergeAll(
          GovernedDatabaseConfigLive,
          nodeCryptoLayer,
          makeDatabaseIdentityEnrollmentLive(defineDatabaseIdentityEnrollment([])),
        ),
      ),
      GovernedReadLayer.provide(runtimeObservabilityLive),
      GovernedReadLayer.orDie,
    ),
    transport: GovernedReadLayer.mergeAll(
      publicDocumentsUntracedLive.pipe(GovernedReadLayer.provide(publicDocumentsAnswersLive)),
      requestTelemetryMiddleware,
    ).pipe(GovernedReadLayer.provideMerge(runtimeObservabilityLive)),
  });
const apiRuntime = makeChannelPublicationApiRuntime();

export default apiRuntime;
