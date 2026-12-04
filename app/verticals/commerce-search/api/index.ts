import {
  ContextAccessLive,
  CorePersistenceLive,
  CoreSearchQueryRuntimeLive,
  DatabaseConfigLive,
  TenantModuleStateServiceLive,
  makeActionRuntimeLive,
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
import { ActiveApplicationCompositionConfigLive } from '@app/core-runtime/modules/active-application-composition';
import { ActiveApplicationCompositionSourceLive } from '@app/core-runtime/modules/active-application-composition-source';
import { RequestSchemaProblemLive } from '@app/shared-contracts/server/http-error-seam';
import { ModuleCallRouteLive } from '@app/shared-contracts/server/sdk-module-call-route';
import { layer as nodeCryptoLayer } from '@effect/platform-node/NodeCrypto';
import { FetchHttpClient } from 'effect/http';
import { Reactivity } from 'effect/reactivity';
import { assembleEffectBffRuntime } from '@modern-js/bff-effect/assembly';
import { Layer, Layer as GovernedReadLayer, Logger, References, Tracer } from 'effect';

import { commerceSearchApi } from '../shared/api.ts';
import { ultramodernDeliveryUnit } from '../shared/ultramodern-build.ts';
import { productTitleProjectionStoreLive } from '../src/projection/product-title-store.ts';
import { commerceSearchRegistration } from '../vertical.registration.ts';
import { commerceSearchReadinessLive } from './infrastructure-health.ts';
// <generated-governed-http-handler-support-imports>
import { ActionPrincipalVerifierLive as GovernedActionPrincipalVerifierLive } from './auth/action-principal.ts';
import {
  GatewayAssertionRedemptionDatabaseLive,
  GatewayAssertionRedemptionLive as GovernedGatewayAssertionRedemptionLive,
} from './auth/gateway-assertion-redemption.ts';
// </generated-governed-http-handler-support-imports>
// <generated-governed-http-handler-imports>
import { rebuildProductTitleProjectionActionApiLive } from './rebuild-product-title-projection-action-server.ts';
import { saveSearchConfigurationDraftActionApiLive } from './save-search-configuration-draft-action-server.ts';
import { saveSearchLexiconDraftActionApiLive } from './save-search-lexicon-draft-action-server.ts';
import { saveSearchMerchandisingDraftActionApiLive } from './save-search-merchandising-draft-action-server.ts';
import { storefrontProductSearchReadApiLive } from './storefront-product-search-read-server.ts';
import { storefrontSearchReadApiLive } from './storefront-search-read-server.ts';
// </generated-governed-http-handler-imports>

const runtimeObservabilityLive = Layer.mergeAll(
  Logger.layer([Logger.defaultLogger, Logger.tracerLogger]),
  Layer.succeed(Tracer.Tracer, Tracer.make({ span: (options) => new Tracer.NativeSpan(options) })),
  Layer.succeed(References.MinimumLogLevel, 'Info'),
);

const productTitleQueryLive = CoreSearchQueryRuntimeLive.pipe(Layer.provide(productTitleProjectionStoreLive));

const nativeHttpClientLive = FetchHttpClient.layer.pipe(
  Layer.provide(Layer.succeed(FetchHttpClient.RequestInit, { cache: 'no-store', redirect: 'manual' })),
);
const compositionSourceLive = ActiveApplicationCompositionSourceLive.pipe(Layer.provide(nativeHttpClientLive));
const compositionLive = ActiveApplicationCompositionConfigLive.pipe(Layer.provide(compositionSourceLive));
const accessEnforcementLive = AccessDecisionLive.pipe(
  Layer.provideMerge(AccessEnforcementPortsLive),
  Layer.provide(TenantIntentLoaderLive),
  Layer.provide(CorePersistenceLive),
);
const moduleStateGateLive = ModuleStateGateLive.pipe(
  Layer.provide(TenantModuleStateServiceLive.pipe(Layer.provide(CorePersistenceLive))),
);
const governedReadRuntimeDependenciesLive = Layer.mergeAll(
  CorePersistenceLive,
  ContextAccessLive,
  accessEnforcementLive,
  ModuleEntrypointGatewayLive.pipe(Layer.provide(moduleStateGateLive)),
  OperationalScopeResolverLive.pipe(
    Layer.provide(Layer.mergeAll(CorePersistenceLive, ContextAccessLive, accessEnforcementLive)),
  ),
);
const governedReadRuntimeLive = makeReadRuntimeLive(ultramodernDeliveryUnit, commerceSearchRegistration).pipe(
  GovernedReadLayer.provide(governedReadRuntimeDependenciesLive),
  Layer.provide(compositionLive),
  Layer.provide(ModuleCallRouteLive.pipe(Layer.provide(nativeHttpClientLive))),
  Layer.provideMerge(nodeCryptoLayer),
  Layer.provide(DatabaseConfigLive),
);

const governedActionRuntimeLive = makeActionRuntimeLive(ultramodernDeliveryUnit, commerceSearchRegistration).pipe(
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
);

export const governedReadApiHandlersLive = Layer.mergeAll(
  // <generated-governed-http-handler-layers>
  rebuildProductTitleProjectionActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  saveSearchConfigurationDraftActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  saveSearchLexiconDraftActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  saveSearchMerchandisingDraftActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  storefrontProductSearchReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  storefrontSearchReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  // </generated-governed-http-handler-layers>
).pipe(
  // <generated-governed-http-handler-support-layers>
  GovernedReadLayer.provide(
    GovernedReadLayer.mergeAll(GovernedActionPrincipalVerifierLive, GovernedGatewayAssertionRedemptionLive),
  ),
  // </generated-governed-http-handler-support-layers>
  Layer.provide(productTitleQueryLive),
  Layer.provide(CorePersistenceLive),
  Layer.provide(GatewayAssertionRedemptionDatabaseLive),
  Layer.provide(
    Layer.mergeAll(
      DatabaseConfigLive,
      Reactivity.layer,
      RequestSchemaProblemLive,
      compositionSourceLive,
      nodeCryptoLayer,
    ),
  ),
  Layer.orDie,
);

const apiHandlersLive = Layer.mergeAll(commerceSearchReadinessLive, governedReadApiHandlersLive);

export default assembleEffectBffRuntime({
  api: commerceSearchApi,
  handlers: apiHandlersLive,
  transport: runtimeObservabilityLive,
});
