import { ModuleCallRouteLive } from '@app/shared-contracts/server/sdk-module-call-route';
import { redactingRuntimeLoggers } from '@app/core-runtime/observability/runtime-loggers';
import { ActiveApplicationCompositionConfigLive } from '@app/core-runtime/modules/active-application-composition';
import { storefrontRegistryRegistration } from '../vertical.registration.ts';
import { RequestSchemaProblemLive } from '@app/shared-contracts/server/http-error-seam';
import { layer as nodeCryptoLayer } from '@effect/platform-node/NodeCrypto';
import {
  ContextAccessLive,
  CoreDatabasePool,
  DATABASE_POOLS,
  CorePersistenceLive,
  DatabaseConfigLive,
  makeActionRuntimeLive,
  makeReadRuntimeLive,
  ActionRuntime,
  ReadRuntime,
  GatewayAssertionRedemptionService,
  TenantModuleStateServiceLive,
} from '@app/core-runtime';
import { ActiveApplicationCompositionSourceLive } from '@app/core-runtime/modules/active-application-composition-source';
import { CoreSearchStaffWritersLive } from '@app/core-runtime/search/structured/persistence-write';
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
import { storefrontApplicationStaffIndexUnit } from '../src/search/storefront-application-staff-index.ts';
// <generated-governed-http-handler-support-imports>
import { ActionPrincipalVerifierLive as GovernedActionPrincipalVerifierLive } from './auth/action-principal.ts';
import {
  GatewayAssertionRedemptionDatabaseLive,
  GatewayAssertionRedemptionLive as GovernedGatewayAssertionRedemptionLive,
  gatewayAssertionRedemptionPgClient,
} from './auth/gateway-assertion-redemption.ts';
// </generated-governed-http-handler-support-imports>
// <generated-governed-http-handler-imports>
import { currentStorefrontApplicationReadApiLive } from './current-storefront-application-read-server.ts';
import { registerStorefrontClientBindingActionApiLive } from './register-storefront-client-binding-action-server.ts';
import { resolveStorefrontClientBindingReadApiLive } from './resolve-storefront-client-binding-read-server.ts';
import { revokeStorefrontClientBindingActionApiLive } from './revoke-storefront-client-binding-action-server.ts';
import { verifyCurrentStorefrontApplicationV1ReadApiLive } from './verify-current-storefront-application-v1-read-server.ts';
// </generated-governed-http-handler-imports>
import {
  resolveStorefrontRegistryShellOrigin,
  storefrontRegistryCorsAllowedHeaders,
  storefrontRegistryCorsAllowedMethods,
  storefrontRegistryCorsAllowedOrigins,
} from './runtime-support.ts';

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

const runtimeObservabilityLive = Layer.mergeAll(
  Logger.layer(redactingRuntimeLoggers),
  Layer.succeed(Tracer.Tracer, Tracer.make({ span: (options) => new Tracer.NativeSpan(options) })),
  Layer.succeed(References.MinimumLogLevel, 'Info'),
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
  Layer.provide(ModuleCallRouteLive.pipe(Layer.provide(Layer.mergeAll(nodeCryptoLayer, moduleCallHttpClientLive)))),
);

const productionActionRuntimeLive = makeActionRuntimeLive(ultramodernDeliveryUnit, storefrontRegistryRegistration).pipe(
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
  Layer.provide(Layer.mergeAll(DatabaseConfigLive, nodeCryptoLayer)),
);

/**
 * The OntOS Search staff writers of this deployment, bound once to its own writer module key: the
 * Storefront application Actions write their staff entry through the writer of their own business
 * transaction.
 */
const staffWritersLive = CoreSearchStaffWritersLive(storefrontApplicationStaffIndexUnit.writerModuleKey);

const productionGatewayAssertionRedemptionLive = GovernedGatewayAssertionRedemptionLive.pipe(
  Layer.provide(GatewayAssertionRedemptionDatabaseLive),
  Layer.provide(PgClient.layerFrom(gatewayAssertionRedemptionPgClient)),
  Layer.provide(Layer.mergeAll(DatabaseConfigLive, Reactivity.layer)),
);

type StorefrontRegistryApiRuntimeArguments = readonly [
  readRuntime: Layer.Layer<ReadRuntime, Layer.Error<typeof productionReadRuntimeLive>>,
  actionRuntime: Layer.Layer<ActionRuntime, Layer.Error<typeof productionActionRuntimeLive>>,
  gatewayAssertionRedemption: Layer.Layer<
    GatewayAssertionRedemptionService,
    Layer.Error<typeof productionGatewayAssertionRedemptionLive>
  >,
];

export const makeStorefrontRegistryApiRuntime = (
  ...args: StorefrontRegistryApiRuntimeArguments
): EffectBffDefinition<typeof storefrontRegistryApi> & EffectBffRuntime<typeof storefrontRegistryApi> => {
  const [governedReadRuntimeLive, governedActionRuntimeLive, gatewayAssertionRedemption] = args;
  const actionPrincipalVerifierLive = GovernedActionPrincipalVerifierLive.pipe(
    Layer.provide(governedActionRuntimeLive),
  );
  const apiHandlersLive = Layer.mergeAll(
    storefrontRegistryReadinessLayer,
    // <generated-governed-http-handler-layers>
    currentStorefrontApplicationReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    registerStorefrontClientBindingActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    resolveStorefrontClientBindingReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    revokeStorefrontClientBindingActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    verifyCurrentStorefrontApplicationV1ReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    // </generated-governed-http-handler-layers>
  ).pipe(Layer.provide(Layer.mergeAll(actionPrincipalVerifierLive, gatewayAssertionRedemption)));
  const resolvedApiHandlersLive = apiHandlersLive.pipe(
    Layer.provide(
      Layer.mergeAll(runtimeObservabilityLive, RequestSchemaProblemLive, nativeCompositionSourceLive, staffWritersLive),
    ),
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
    transport: transportLive,
  });
};

/** Explicit owner assembly from already verified caller-owned test/runtime services. */
export const storefrontRegistryApiRuntimeFromContext = Effect.gen(function* assembleStorefrontRegistryApiRuntime() {
  const readRuntime = yield* ReadRuntime;
  const actionRuntime = yield* ActionRuntime;
  const redemption = yield* GatewayAssertionRedemptionService;
  return makeStorefrontRegistryApiRuntime(
    Layer.succeed(ReadRuntime, readRuntime),
    Layer.succeed(ActionRuntime, actionRuntime),
    Layer.succeed(GatewayAssertionRedemptionService, redemption),
  );
});

const apiRuntime = makeStorefrontRegistryApiRuntime(
  productionReadRuntimeLive,
  productionActionRuntimeLive,
  productionGatewayAssertionRedemptionLive,
);

export default apiRuntime;
