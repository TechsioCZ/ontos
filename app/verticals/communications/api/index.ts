import { requestTelemetryMiddleware } from '@app/core-runtime/observability/request-telemetry';
import { makeTelemetryLive } from '@app/core-runtime/observability/telemetry';
import {
  defineDatabaseIdentityEnrollment,
  makeDatabaseIdentityEnrollmentLive,
  ContextAccessLive as GovernedContextAccessLive,
  CoreDatabasePool,
  DATABASE_POOLS,
  CorePersistenceLive as GovernedCorePersistenceLive,
  DatabaseConfigLive as GovernedDatabaseConfigLive,
  makeReadRuntimeLive as GovernedMakeReadRuntimeLive,
  makeActionRuntimeLive as GovernedMakeActionRuntimeLive,
  TenantModuleStateServiceLive as GovernedTenantModuleStateServiceLive,
  SystemPrincipalContextResolverLive,
} from '@app/core-runtime';
import { ModuleCallRouteLive as GovernedModuleCallRouteLive } from '@app/shared-contracts/server/sdk-module-call-route';
import { communicationsRegistration as governedOwnerRegistration } from '../vertical.registration.ts';
import {
  ultramodernDeliveryUnit as governedActionDeliveryUnit,
  ultramodernApiMarker,
} from '../shared/ultramodern-build.ts';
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
import { Effect, HttpApiBuilder, Layer, defineEffectBff } from '@modern-js/bff-effect/effect-edge';
import type { EffectRuntimeLayer } from '@modern-js/bff-effect/effect-edge';
import { layer as nodeCryptoLayer } from '@effect/platform-node/NodeCrypto';
import { PgClient } from '@effect/sql-pg';
import { ConfigProvider, Layer as GovernedReadLayer, Logger, References, Tracer } from 'effect';
import { FetchHttpClient as GovernedFetchHttpClient } from 'effect/http';
import { Reactivity } from 'effect/reactivity';
import { communicationsApi, communicationsOperationContexts } from '../shared/api.ts';
import {
  communicationsHistoryReadPortsLive,
  communicationsProductionOwnerPortsLive,
} from '../src/composition/owner-ports.ts';
import type { OperationContext } from '../shared/api.ts';
import { providerWebhookApiLive } from './provider-webhook/handlers.ts';
import { leaveProviderWebhookBodyToRoute, providerWebhookUntracedLive } from './provider-webhook/ingress.ts';
import { ProviderEvidenceIngestLive } from '../src/integrations/resend/resend-evidence-ingest.ts';

// <generated-governed-http-handler-support-imports>
import { ActionPrincipalVerifierLive as GovernedActionPrincipalVerifierLive } from './auth/action-principal.ts';
import {
  GatewayAssertionRedemptionDatabaseLive,
  GatewayAssertionRedemptionLive as GovernedGatewayAssertionRedemptionLive,
  gatewayAssertionRedemptionPgClient,
} from './auth/gateway-assertion-redemption.ts';
// </generated-governed-http-handler-support-imports>

// <generated-governed-http-handler-imports>
import { activateTemplateRevisionActionApiLive } from './activate-template-revision-action-server.ts';
import { builtInTemplateDefaultsReadApiLive } from './built-in-template-defaults-read-server.ts';
import { communicationOutcomeFeedReadApiLive } from './communication-outcome-feed-read-server.ts';
import { deactivateTemplateRevisionActionApiLive } from './deactivate-template-revision-action-server.ts';
import { ingestProviderObservationActionApiLive } from './ingest-provider-observation-action-server.ts';
import { invalidateTemplateRevisionActionApiLive } from './invalidate-template-revision-action-server.ts';
import { languagePolicyReadApiLive } from './language-policy-read-server.ts';
import { messageHistoryDetailReadApiLive } from './message-history-detail-read-server.ts';
import { messageHistoryListReadApiLive } from './message-history-list-read-server.ts';
import { prepareTemplateRevisionActionApiLive } from './prepare-template-revision-action-server.ts';
import { privacyOwnerCoverageReadApiLive } from './privacy-owner-coverage-read-server.ts';
import { privacyOwnerExecutionOutcomeReadApiLive } from './privacy-owner-execution-outcome-read-server.ts';
import { recordOwnerExecutionEvidenceActionApiLive } from './record-owner-execution-evidence-action-server.ts';
import { relayMessageHandoffActionApiLive } from './relay-message-handoff-action-server.ts';
import { setLanguagePolicyActionApiLive } from './set-language-policy-action-server.ts';
import { submitCommunicationRequestActionApiLive } from './submit-communication-request-action-server.ts';
import { templateRevisionListReadApiLive } from './template-revision-list-read-server.ts';
// </generated-governed-http-handler-imports>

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

const communicationsReadinessLayer = HttpApiBuilder.group(communicationsApi, 'foundation', (handlers) =>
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
      Effect.withSpan('ultramodern.api.communications.readiness', {
        attributes: operationAttributes(communicationsOperationContexts.readiness),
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

/** The public provider webhook: its evidence goes in-process to the ingest Action under the enrolled workload. */
const providerWebhookLive = providerWebhookApiLive.pipe(
  GovernedReadLayer.provide(ProviderEvidenceIngestLive),
  GovernedReadLayer.provide(governedActionRuntimeLive),
  GovernedReadLayer.provide(
    SystemPrincipalContextResolverLive.pipe(GovernedReadLayer.provide(governedCorePersistenceLive)),
  ),
);

export const governedReadApiHandlersLive = GovernedReadLayer.mergeAll(
  communicationsReadinessLayer,
  providerWebhookLive,
  // <generated-governed-http-handler-layers>
  activateTemplateRevisionActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  builtInTemplateDefaultsReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  communicationOutcomeFeedReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  deactivateTemplateRevisionActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  ingestProviderObservationActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  invalidateTemplateRevisionActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  languagePolicyReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  messageHistoryDetailReadApiLive.pipe(
    GovernedReadLayer.provide(governedReadRuntimeLive),
    Layer.provide(communicationsHistoryReadPortsLive),
  ),
  messageHistoryListReadApiLive.pipe(
    GovernedReadLayer.provide(governedReadRuntimeLive),
    Layer.provide(communicationsHistoryReadPortsLive),
  ),
  prepareTemplateRevisionActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  privacyOwnerCoverageReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  privacyOwnerExecutionOutcomeReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  recordOwnerExecutionEvidenceActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  relayMessageHandoffActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  setLanguagePolicyActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  submitCommunicationRequestActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  templateRevisionListReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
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
 * configuration provider (database, SpiceDB, gateway keys, composition source), so it exercises exactly these production
 * layers, gateway verification, assertion redemption and access decision included.
 *
 * The public provider webhook needs the framework's request hook, which runs before the framework buffers a JSON body,
 * and no server span of its own (`provider-webhook/ingress.ts`); the route itself is mounted only when the deployment
 * flag is on.
 */
export const makeCommunicationsApiRuntime = (configuration?: ConfigProvider.ConfigProvider) => {
  // The handler environment is composed, and its build errors turned into defects, inside the one handler Layer the API is
  // provided with. The webhook's no-server-span Reference is merged into the output: a provided Reference is visible only
  // while a layer builds.
  const communicationsApiLayer = HttpApiBuilder.layer(communicationsApi).pipe(
    GovernedReadLayer.provide(
      governedReadApiHandlersLive.pipe(
        GovernedReadLayer.provide(
          GatewayAssertionRedemptionDatabaseLive.pipe(
            GovernedReadLayer.provide(PgClient.layerFrom(gatewayAssertionRedemptionPgClient)),
            GovernedReadLayer.provide(Reactivity.layer),
          ),
        ),
        // The owner ports the intake decision composes (catalog, source facts, Privacy scope, recipient and Privacy gates) are
        // services of the handler's own execution, so they are provided to the whole handler environment, not only to the
        // construction of the Action runtime (which made the first real source request fail with 'Service not found').
        GovernedReadLayer.provide(communicationsProductionOwnerPortsLive),
        GovernedReadLayer.provide(governedApplicationCompositionSourceLive),
        GovernedReadLayer.provide(GovernedReadLayer.mergeAll(GovernedDatabaseConfigLive, nodeCryptoLayer)),
        GovernedReadLayer.provide(configuration === undefined ? Layer.empty : ConfigProvider.layer(configuration)),
        GovernedReadLayer.provide(makeDatabaseIdentityEnrollmentLive(defineDatabaseIdentityEnrollment([]))),
        GovernedReadLayer.provide(runtimeObservabilityLive),
        GovernedReadLayer.orDie,
      ),
    ),
    GovernedReadLayer.merge(providerWebhookUntracedLive),
    GovernedReadLayer.merge(requestTelemetryMiddleware),
    GovernedReadLayer.provideMerge(runtimeObservabilityLive),
  ) satisfies EffectRuntimeLayer;
  return defineEffectBff({
    api: communicationsApi,
    interceptRequest: leaveProviderWebhookBodyToRoute,
    layer: communicationsApiLayer,
  });
};

const apiRuntime = makeCommunicationsApiRuntime();

export default apiRuntime;
