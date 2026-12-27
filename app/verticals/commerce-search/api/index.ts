import { requestTelemetryMiddleware } from '@app/core-runtime/observability/request-telemetry';
import { makeTelemetryLive } from '@app/core-runtime/observability/telemetry';
import type { ActionRuntime, ReadRuntime } from '@app/core-runtime';
import { PgClient } from '@effect/sql-pg';
import {
  ContextAccessLive,
  CoreDatabasePool,
  DATABASE_POOLS,
  CorePersistenceLive,
  CoreSearchProjectionStore,
  DatabaseConfigLive,
  TenantModuleStateServiceLive,
  defineDatabaseIdentityEnrollment,
  makeActionRuntimeLive,
  makeDatabaseIdentityEnrollmentLive,
  makeReadRuntimeLive,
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
import { AuthenticationNamespaceRegistry } from '@app/core-runtime/auth/external-identity-admission';
import { GatewayAssertionRedemptionService } from '@app/core-runtime/auth/gateway-assertion-redemption';
import {
  ActiveApplicationCompositionConfigLive,
  ActiveApplicationCompositionService,
} from '@app/core-runtime/modules/active-application-composition';
import { ActiveApplicationCompositionSourceLive } from '@app/core-runtime/modules/active-application-composition-source';
import { redactingRuntimeLoggers } from '@app/core-runtime/observability/runtime-loggers';
import { CzechMorphologyDictionaryLive } from '@app/core-runtime/search/lexical/morphology/live';
import { GatewayPrincipalVerifierConfiguration } from '@app/gateway-principal-verifier/server';
import { GatewaySearchCursorKeys, GatewaySearchCursorKeysLive } from '@app/shared-contracts/gateway-context-server';
import { RequestSchemaProblemLive } from '@app/shared-contracts/server/http-error-seam';
import { ModuleCallRouteLive } from '@app/shared-contracts/server/sdk-module-call-route';
import { layer as nodeCryptoLayer } from '@effect/platform-node/NodeCrypto';
import { FetchHttpClient, HttpRouter } from 'effect/http';
import { HttpApiError } from 'effect/http-api';
import { Reactivity } from 'effect/reactivity';
import { assembleEffectBffRuntime } from '@modern-js/bff-effect/assembly';
import { Context, Effect, Layer, Layer as GovernedReadLayer, Logger, Option, References, Tracer } from 'effect';

import {
  CommerceSearchCapabilities,
  CommerceSearchCapabilitiesLive,
  commerceSearchRequestContext,
} from '../src/capabilities/registry.ts';
import { EffectiveConfigurationCache, EffectiveConfigurationCacheLive } from '../src/query/configuration.ts';
import { StorefrontFastPathMemo, StorefrontFastPathMemoLive } from '../src/query/fast-path.ts';
import { commerceSearchApi } from '../shared/api.ts';
import {
  DiscoveryGenerationRegistrationsLive,
  DiscoveryGenerationStoreLive,
  DiscoveryReadStores,
  DiscoveryReadStoresLive,
} from '../src/query/lane-store.ts';
import { ultramodernApiMarker, ultramodernDeliveryUnit } from '../shared/ultramodern-build.ts';
import { commerceSearchRegistration } from '../vertical.registration.ts';
import { previewCapabilitiesLayer, previewKeysLayer } from './preview-keys.ts';
import { commerceSearchReadinessLive } from './infrastructure-health.ts';
// <generated-governed-http-handler-support-imports>
import { ActionPrincipalVerifierLive as GovernedActionPrincipalVerifierLive } from './auth/action-principal.ts';
import {
  GatewayAssertionRedemptionDatabaseLive,
  GatewayAssertionRedemptionLive as GovernedGatewayAssertionRedemptionLive,
  gatewayAssertionRedemptionPgClient,
} from './auth/gateway-assertion-redemption.ts';
// </generated-governed-http-handler-support-imports>
// <generated-governed-http-handler-imports>
import { activateStorefrontSearchConfigurationActionApiLive } from './activate-storefront-search-configuration-action-server.ts';
import { activateTenantSearchConfigurationActionApiLive } from './activate-tenant-search-configuration-action-server.ts';
import { guestPreviewReadApiLive } from './guest-preview-read-server.ts';
import { publishStorefrontSearchActionApiLive } from './publish-storefront-search-action-server.ts';
import { requestSearchProjectionWorkActionApiLive } from './request-search-projection-work-action-server.ts';
import { saveStorefrontSearchConfigurationDraftActionApiLive } from './save-storefront-search-configuration-draft-action-server.ts';
import { saveStorefrontSearchLexiconDraftActionApiLive } from './save-storefront-search-lexicon-draft-action-server.ts';
import { saveStorefrontSearchMerchandisingDraftActionApiLive } from './save-storefront-search-merchandising-draft-action-server.ts';
import { saveTenantSearchConfigurationDraftActionApiLive } from './save-tenant-search-configuration-draft-action-server.ts';
import { saveTenantSearchLexiconDraftActionApiLive } from './save-tenant-search-lexicon-draft-action-server.ts';
import { saveTenantSearchMerchandisingDraftActionApiLive } from './save-tenant-search-merchandising-draft-action-server.ts';
import { searchConfigurationActivationStatusReadApiLive } from './search-configuration-activation-status-read-server.ts';
import { searchConfigurationCapabilitiesReadApiLive } from './search-configuration-capabilities-read-server.ts';
import { searchConfigurationCurrentReadApiLive } from './search-configuration-current-read-server.ts';
import { searchConfigurationReadinessReadApiLive } from './search-configuration-readiness-read-server.ts';
import { searchConfigurationRevisionsReadApiLive } from './search-configuration-revisions-read-server.ts';
import { searchProjectionStatusReadApiLive } from './search-projection-status-read-server.ts';
import { staffPreviewAuthorizeReadApiLive } from './staff-preview-authorize-read-server.ts';
import { storefrontProductSearchReadApiLive } from './storefront-product-search-read-server.ts';
import { storefrontSearchReadApiLive } from './storefront-search-read-server.ts';
import { storefrontSearchSuggestionsReadApiLive } from './storefront-search-suggestions-read-server.ts';
import { validateStorefrontSearchConfigurationActionApiLive } from './validate-storefront-search-configuration-action-server.ts';
import { validateTenantSearchConfigurationActionApiLive } from './validate-tenant-search-configuration-action-server.ts';
// </generated-governed-http-handler-imports>
import { storefrontAddressConsumer } from '../src/integrations/storefront-addresses/consumer-configuration.ts';
import { StorefrontLinkLookupDiagnosticLive } from '../src/integrations/storefront-addresses/link-lookup-diagnostic.ts';
import {
  StorefrontAddressesLookupService,
  StorefrontAddressesLookupServiceLive,
} from '../src/integrations/storefront-addresses/storefront-addresses-lookup.service.ts';

/** This host's Core pool, stated once: every Core persistence layer of the host opens it. */
/** Commerce Search runs on the shared runtime login; it enrolls no owner identity of its own. */
const databaseIdentitiesLive = makeDatabaseIdentityEnrollmentLive(defineDatabaseIdentityEnrollment([]));

const corePersistenceLive = CorePersistenceLive.pipe(
  Layer.provide(Layer.succeed(CoreDatabasePool, DATABASE_POOLS.searchRequest)),
);

const localObservabilityLive = Layer.mergeAll(
  Logger.layer(redactingRuntimeLoggers),
  Layer.effect(Tracer.Tracer, Tracer.Tracer),
  Layer.succeed(References.MinimumLogLevel, 'Info'),
);
const runtimeObservabilityLive = makeTelemetryLive(ultramodernApiMarker.appId).pipe(
  Layer.provideMerge(localObservabilityLive),
);

const nativeHttpClientLive = FetchHttpClient.layer.pipe(
  Layer.provide(Layer.succeed(FetchHttpClient.RequestInit, { cache: 'no-store', redirect: 'manual' })),
);
/**
 * Search's address lookup, installed only when the deployment gives it an identity and the Shell to ask; otherwise it
 * only says so, and the storefront reads serve their pages with every link "temporarily unavailable".
 */
export const storefrontAddressLookupLayer = Layer.unwrap(
  storefrontAddressConsumer.pipe(
    Effect.map(
      Option.match({
        onNone: () => StorefrontLinkLookupDiagnosticLive,
        onSome: (credential) => StorefrontAddressesLookupServiceLive.pipe(Layer.provide(credential)),
      }),
    ),
  ),
);
const storefrontAddressLookupLive = storefrontAddressLookupLayer.pipe(Layer.provide(nativeHttpClientLive));
const compositionSourceLive = ActiveApplicationCompositionSourceLive.pipe(Layer.provide(nativeHttpClientLive));
const compositionLive = ActiveApplicationCompositionConfigLive.pipe(Layer.provide(compositionSourceLive));
const accessEnforcementLive = AccessDecisionLive.pipe(
  Layer.provideMerge(AccessEnforcementPortsLive),
  Layer.provide(TenantIntentLoaderLive),
  Layer.provide(corePersistenceLive),
);
const moduleStateGateLive = ModuleStateGateLive.pipe(
  Layer.provide(TenantModuleStateServiceLive.pipe(Layer.provide(corePersistenceLive))),
);
const governedReadRuntimeDependenciesLive = Layer.mergeAll(
  corePersistenceLive,
  ContextAccessLive,
  accessEnforcementLive,
  ModuleEntrypointGatewayLive.pipe(Layer.provide(moduleStateGateLive)),
  OperationalScopeResolverLive.pipe(
    Layer.provide(Layer.mergeAll(corePersistenceLive, ContextAccessLive, accessEnforcementLive)),
  ),
);
const productionReadRuntimeLive = makeReadRuntimeLive(ultramodernDeliveryUnit, commerceSearchRegistration).pipe(
  GovernedReadLayer.provide(governedReadRuntimeDependenciesLive),
  Layer.provide(compositionLive),
  Layer.provide(ModuleCallRouteLive.pipe(Layer.provide(nativeHttpClientLive))),
  Layer.provideMerge(nodeCryptoLayer),
  Layer.provide(DatabaseConfigLive),
  Layer.provide(databaseIdentitiesLive),
);

const productionActionRuntimeLive = makeActionRuntimeLive(ultramodernDeliveryUnit, commerceSearchRegistration).pipe(
  Layer.provide(
    Layer.mergeAll(
      governedReadRuntimeDependenciesLive,
      moduleStateGateLive,
      ActionPermissionLive,
      ActionRepositoryLive,
    ),
  ),
  Layer.provide(compositionLive),
  Layer.provideMerge(nodeCryptoLayer),
  Layer.provide(DatabaseConfigLive),
  Layer.provide(databaseIdentitiesLive),
);

/*
 * Group layers produce route values; the shared router supplies the services when executing them. The storefront
 * reads share one effective configuration cache for the host's lifetime. The cursor keyring of the host's provisioned
 * module credential reaches the storefront reads only when the host has one, the same installation
 * `CommerceSearchCapabilities` reports. The storefront address lookup reaches them only when the deployment gives Search
 * its consumer identity.
 */
const commerceSearchHttpCapabilities = HttpRouter.middleware<{ provides: CommerceSearchCapabilities }>()(
  Effect.all(
    [
      CommerceSearchCapabilities,
      GatewaySearchCursorKeys,
      EffectiveConfigurationCache,
      StorefrontFastPathMemo,
      DiscoveryReadStores,
      CoreSearchProjectionStore,
      Effect.serviceOption(StorefrontAddressesLookupService),
    ],
    { concurrency: 7 },
  ).pipe(
    Effect.map(
      ([service, cursorKeys, configurationCache, fastPathMemo, readStores, generations, addresses]) =>
        (request) =>
          commerceSearchRequestContext.pipe(
            Effect.provideService(CommerceSearchCapabilities, service),
            Effect.provideService(GatewaySearchCursorKeys, cursorKeys),
            // Fail closed with the framework's empty 503: this middleware only adds request context.
            Effect.catchTag('CursorKeyringUnavailable', () => Effect.die(new HttpApiError.ServiceUnavailable())),
            Effect.flatMap((context) =>
              request.pipe(
                Effect.provideContext(
                  Option.isSome(addresses)
                    ? Context.add(context, StorefrontAddressesLookupService, addresses.value)
                    : context,
                ),
                Effect.provideService(EffectiveConfigurationCache, configurationCache),
                Effect.provideService(StorefrontFastPathMemo, fastPathMemo),
                Effect.provideService(DiscoveryReadStores, readStores),
                Effect.provideService(CoreSearchProjectionStore, generations),
              ),
            ),
          ),
    ),
  ),
  { global: true },
);

const httpInfrastructureLive = Layer.mergeAll(
  DatabaseConfigLive,
  databaseIdentitiesLive,
  Reactivity.layer,
  RequestSchemaProblemLive,
  compositionSourceLive,
  nodeCryptoLayer,
);

type AuthSupport = Layer.Success<
  typeof GovernedActionPrincipalVerifierLive | typeof GovernedGatewayAssertionRedemptionLive
>;

const governedReadApiHandlersLive = Layer.effectContext(
  Effect.context<AuthSupport>().pipe(
    Effect.map(
      Context.pick(
        GatewayPrincipalVerifierConfiguration,
        ActiveApplicationCompositionService,
        AuthenticationNamespaceRegistry,
        GatewayAssertionRedemptionService,
      ),
    ),
  ),
).pipe(
  // <generated-governed-http-handler-support-layers>
  GovernedReadLayer.provide(
    GovernedReadLayer.mergeAll(GovernedActionPrincipalVerifierLive, GovernedGatewayAssertionRedemptionLive),
  ),
  // </generated-governed-http-handler-support-layers>
);

/** The audience's own redemption pool under its runtime login, sized by Core's host pool budget. */
const redemptionPoolLive = PgClient.layerFrom(gatewayAssertionRedemptionPgClient);

type CommerceSearchApiRuntimeArguments = readonly [
  readRuntime: Layer.Layer<ReadRuntime, Layer.Error<typeof productionReadRuntimeLive>>,
  actionRuntime: Layer.Layer<ActionRuntime, Layer.Error<typeof productionActionRuntimeLive>>,
  redemptionPool: Layer.Layer<
    PgClient.PgClient,
    Layer.Error<typeof redemptionPoolLive>,
    Layer.Services<typeof redemptionPoolLive>
  >,
  capabilities: typeof CommerceSearchCapabilitiesLive,
  infrastructure: typeof httpInfrastructureLive,
  persistence: typeof corePersistenceLive,
];

export const makeCommerceSearchApiRuntime = (...args: CommerceSearchApiRuntimeArguments) => {
  const [
    governedReadRuntimeLive,
    governedActionRuntimeLive,
    redemptionPool,
    capabilities,
    infrastructure,
    persistence,
  ] = args;
  const configurationHandlersLive = Layer.mergeAll(
    // <generated-governed-http-handler-layers>
    activateStorefrontSearchConfigurationActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    activateTenantSearchConfigurationActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    guestPreviewReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    publishStorefrontSearchActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    requestSearchProjectionWorkActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    saveStorefrontSearchConfigurationDraftActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    saveStorefrontSearchLexiconDraftActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    saveStorefrontSearchMerchandisingDraftActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    saveTenantSearchConfigurationDraftActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    saveTenantSearchLexiconDraftActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    saveTenantSearchMerchandisingDraftActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    searchConfigurationActivationStatusReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    searchConfigurationCapabilitiesReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    searchConfigurationCurrentReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    searchConfigurationReadinessReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    searchConfigurationRevisionsReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    searchProjectionStatusReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    staffPreviewAuthorizeReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    storefrontProductSearchReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    storefrontSearchReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    storefrontSearchSuggestionsReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    validateStorefrontSearchConfigurationActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    validateTenantSearchConfigurationActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    // </generated-governed-http-handler-layers>
  ).pipe(
    Layer.provide(governedReadApiHandlersLive),
    Layer.provide(previewKeysLayer),
    Layer.provide(
      commerceSearchHttpCapabilities.pipe(
        Layer.provide(
          Layer.mergeAll(
            previewCapabilitiesLayer.pipe(Layer.provide(capabilities)),
            GatewaySearchCursorKeysLive,
            EffectiveConfigurationCacheLive,
            // The storefront fast path's per-process memo of Guest admissions and serving lanes.
            StorefrontFastPathMemoLive,
            // Storefront reads page Czech lanes with the installed morphology lexicons the worker indexed them with.
            DiscoveryReadStoresLive.pipe(Layer.provide(CzechMorphologyDictionaryLive)),
            // Each storefront read checks the published generation of the lane it pages.
            DiscoveryGenerationStoreLive.pipe(Layer.provide(DiscoveryGenerationRegistrationsLive)),
            storefrontAddressLookupLive,
          ),
        ),
      ),
    ),
    Layer.provide(persistence),
    Layer.provide(GatewayAssertionRedemptionDatabaseLive.pipe(Layer.provide(redemptionPool))),
    Layer.provide(infrastructure),
    Layer.orDie,
  );

  type CapabilitiesRequest = HttpRouter.Request<'Requires', CommerceSearchCapabilities>;
  type GovernedHandlerRequirements = Layer.Services<typeof configurationHandlersLive>;
  type ClosedApiHandlers = [Extract<GovernedHandlerRequirements, CapabilitiesRequest>] extends [never]
    ? ReturnType<typeof Layer.mergeAll<[typeof commerceSearchReadinessLive, typeof configurationHandlersLive]>>
    : never;

  const apiHandlersLive: ClosedApiHandlers = Layer.mergeAll(commerceSearchReadinessLive, configurationHandlersLive);

  return assembleEffectBffRuntime({
    api: commerceSearchApi,
    handlers: apiHandlersLive.pipe(Layer.provide(runtimeObservabilityLive)),
    transport: requestTelemetryMiddleware.pipe(Layer.provideMerge(runtimeObservabilityLive)),
  });
};

const apiRuntime = makeCommerceSearchApiRuntime(
  productionReadRuntimeLive,
  productionActionRuntimeLive,
  redemptionPoolLive,
  CommerceSearchCapabilitiesLive,
  httpInfrastructureLive,
  corePersistenceLive,
);

export default apiRuntime;
