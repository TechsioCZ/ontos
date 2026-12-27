import { requestTelemetryMiddleware } from '@app/core-runtime/observability/request-telemetry';
import { makeTelemetryLive } from '@app/core-runtime/observability/telemetry';
import { ModuleCallRouteLive } from '@app/shared-contracts/server/sdk-module-call-route';
import { paymentTermCatalogRegistration } from '../vertical.registration.ts';
import { CoreSearchStaffWritersLive } from '@app/core-runtime/search/structured/persistence-write';
import { paymentTermStaffIndexUnit } from '../src/search/payment-term.staff-index.ts';
import { PaymentTermStaffFirstBuildLive } from '../src/services/payment-term-staff-index.service.ts';
import { paymentTermCatalogStaffSearchDeployment } from '../src/staff-search.registrations.ts';
import { RequestSchemaProblemLive } from '@app/shared-contracts/server/http-error-seam';
import { redactingRuntimeLoggers } from '@app/core-runtime/observability/runtime-loggers';
import {
  ActionAuthorizationPreflightDatabaseLive,
  makeActionRuntimeLive,
  ContextAccessLive,
  CoreDatabasePool,
  DATABASE_POOLS,
  CorePersistenceLive,
  DatabaseConfigLive,
  makeReadRuntimeLive,
  TenantModuleStateServiceLive,
} from '@app/core-runtime';
import type { ReadRuntime, GatewayAssertionRedemptionService, ActionRuntime } from '@app/core-runtime';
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
import { layer as nodeCryptoLayer } from '@effect/platform-node/NodeCrypto';
import { assembleEffectBffRuntime } from '@modern-js/bff-effect/assembly';
import { Effect, HttpApiBuilder, HttpRouter, Layer } from '@modern-js/bff-effect/effect-edge';
import type { EffectBffDefinition, EffectBffRuntime } from '@modern-js/bff-effect/effect-edge';
import { PgClient } from '@effect/sql-pg';
import { Layer as GovernedReadLayer, References, Schema, Tracer, Logger } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { FetchHttpClient } from 'effect/http';
// <generated-governed-http-handler-support-imports>
import { ActionPrincipalVerifierLive as GovernedActionPrincipalVerifierLive } from './auth/action-principal.ts';
import {
  GatewayAssertionRedemptionDatabaseLive,
  GatewayAssertionRedemptionLive as GovernedGatewayAssertionRedemptionLive,
  gatewayAssertionRedemptionPgClient,
} from './auth/gateway-assertion-redemption.ts';
// </generated-governed-http-handler-support-imports>
import { PaymentTermRetirementAttemptsLive } from '../src/integrations/customer-payment-term-retirement-settlement.ts';
import { PaymentTermRetirementPreflightLive } from '../src/integrations/payment-term-retirement-preflight.ts';
import { CustomerContextGatewayCredentialLive } from './payment-term-catalog-production-layers.ts';
import {
  paymentTermCatalogCorsAllowedHeaders,
  paymentTermCatalogCorsAllowedMethods,
  paymentTermCatalogCorsAllowedOrigins,
  resolvePaymentTermCatalogShellOrigin,
} from './runtime-support.ts';

// <generated-governed-http-handler-imports>
import { acceptPaymentTermSourceStatementActionApiLive } from './accept-payment-term-source-statement-action-server.ts';
import { configurePaymentTermSourceAuthorityActionApiLive } from './configure-payment-term-source-authority-action-server.ts';
import { correctPaymentTermActionApiLive } from './correct-payment-term-action-server.ts';
import { createPaymentTermActionApiLive } from './create-payment-term-action-server.ts';
import { currentPaymentTermsReadApiLive } from './current-payment-terms-read-server.ts';
import { listPaymentTermsReadApiLive } from './list-payment-terms-read-server.ts';
import { paymentTermHistoryReadApiLive } from './payment-term-history-read-server.ts';
import { paymentTermSourceRecordHistoryReadApiLive } from './payment-term-source-record-history-read-server.ts';
import { paymentTermSourceStatementReadApiLive } from './payment-term-source-statement-read-server.ts';
import { reconcilePaymentTermReferenceActionApiLive } from './reconcile-payment-term-reference-action-server.ts';
import { retirePaymentTermActionApiLive } from './retire-payment-term-action-server.ts';
// </generated-governed-http-handler-imports>

import { microVerticalOperationAttributes } from '@app/shared-contracts';
import { paymentTermCatalogApi, paymentTermCatalogOperationContexts } from '../shared/api.ts';
import { ultramodernApiMarker, ultramodernDeliveryUnit } from '../shared/ultramodern-build.ts';

/** This host's Core pool, stated once: every Core persistence layer of the host opens it. */
const corePersistenceLive = CorePersistenceLive.pipe(
  Layer.provide(Layer.succeed(CoreDatabasePool, DATABASE_POOLS.ownerRequest)),
);

const paymentTermCatalogReadinessLayer = HttpApiBuilder.group(paymentTermCatalogApi, 'foundation', (handlers) =>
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
      Effect.withSpan('ultramodern.api.paymentTermCatalog.readiness', {
        attributes: microVerticalOperationAttributes(paymentTermCatalogOperationContexts.readiness),
        kind: 'server',
      }),
    ),
  ),
);

declare const ULTRAMODERN_SHELL_ORIGIN: unknown;

const readShellOrigin = () => {
  try {
    return resolvePaymentTermCatalogShellOrigin(
      Schema.is(Schema.String)(ULTRAMODERN_SHELL_ORIGIN) ? ULTRAMODERN_SHELL_ORIGIN : undefined,
    );
  } catch {
    return resolvePaymentTermCatalogShellOrigin();
  }
};

const localObservabilityLive = Layer.mergeAll(
  Logger.layer(redactingRuntimeLoggers),
  Layer.effect(Tracer.Tracer, Tracer.Tracer),
  Layer.succeed(References.MinimumLogLevel, 'Info'),
);
const runtimeObservabilityLive = makeTelemetryLive(ultramodernApiMarker.appId).pipe(
  Layer.provideMerge(localObservabilityLive),
);
const compositionHttpClientLive = FetchHttpClient.layer.pipe(
  Layer.provide(Layer.succeed(FetchHttpClient.RequestInit, { cache: 'no-store', redirect: 'manual' })),
);
const compositionSourceLive = ActiveApplicationCompositionSourceLive.pipe(Layer.provide(compositionHttpClientLive));
const activeApplicationCompositionLive = ActiveApplicationCompositionConfigLive.pipe(
  Layer.provide(compositionSourceLive),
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
const operationalScopeResolverLive = Layer.provide(
  OperationalScopeResolverLive,
  Layer.mergeAll(corePersistenceLive, ContextAccessLive, accessEnforcementLive),
);
const moduleEntrypointGatewayLive = ModuleEntrypointGatewayLive.pipe(Layer.provide(moduleStateGateLive));
const productionReadRuntimeLive = makeReadRuntimeLive(ultramodernDeliveryUnit, paymentTermCatalogRegistration).pipe(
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
  Layer.provide(ModuleCallRouteLive.pipe(Layer.provide(Layer.mergeAll(nodeCryptoLayer, compositionHttpClientLive)))),
);

/** The retirement reservation is taken before the Action transaction, by Core's authorization preflight. */
const paymentTermRetirementPreflightLive = PaymentTermRetirementPreflightLive;

/** What each attempt reserved, and the short Catalog transactions its preflight and settlement run before and after. */
const paymentTermRetirementAttemptsLive = PaymentTermRetirementAttemptsLive.pipe(
  Layer.provide(ActionAuthorizationPreflightDatabaseLive.pipe(Layer.provide(corePersistenceLive))),
  Layer.provide(DatabaseConfigLive),
);

/** Deployment composition seam: the Customer Context credential is issued per request by the Shell. */
const paymentTermCatalogActionRuntime = makeActionRuntimeLive(
  ultramodernDeliveryUnit,
  paymentTermCatalogRegistration,
).pipe(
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
      paymentTermRetirementPreflightLive,
    ),
  ),
  Layer.provide(Layer.mergeAll(DatabaseConfigLive, nodeCryptoLayer)),
);
const productionActionRuntimeLive = paymentTermCatalogActionRuntime.pipe(
  Layer.provideMerge(CustomerContextGatewayCredentialLive.pipe(Layer.provide(nodeCryptoLayer))),
  // What each attempt reserved, read by its handler and settlement.
  Layer.provideMerge(paymentTermRetirementAttemptsLive),
  // Reservation keys are generated per attempt on the server, never taken from the caller.
  Layer.provideMerge(nodeCryptoLayer),
);

const productionGatewayAssertionRedemptionLive = GovernedGatewayAssertionRedemptionLive.pipe(
  Layer.provide(GatewayAssertionRedemptionDatabaseLive),
  Layer.provide(PgClient.layerFrom(gatewayAssertionRedemptionPgClient)),
  Layer.provide(Layer.mergeAll(DatabaseConfigLive, Reactivity.layer)),
);

/**
 * Payment Term Catalog's OntOS Search staff writers: its Actions write the Payment Term entries in their own
 * transactions, and the first build fills the unit Core provisioned, each as Payment Term Catalog's own writer only.
 */
const paymentTermStaffWritersLive = CoreSearchStaffWritersLive({
  registrations: paymentTermCatalogStaffSearchDeployment,
  writerModuleKey: paymentTermStaffIndexUnit.writerModuleKey,
});

/** The first build of the Payment Term staff unit for every Tenant Core provisioned it in. */
const paymentTermStaffFirstBuildLive = PaymentTermStaffFirstBuildLive.pipe(
  Layer.provide(Layer.mergeAll(corePersistenceLive, paymentTermStaffWritersLive)),
  Layer.provide(DatabaseConfigLive),
);

type PaymentTermCatalogApiRuntimeArguments = readonly [
  readRuntime: Layer.Layer<ReadRuntime, Layer.Error<typeof productionReadRuntimeLive>>,
  actionRuntime: Layer.Layer<ActionRuntime, Layer.Error<typeof productionActionRuntimeLive>>,
  gatewayAssertionRedemption: Layer.Layer<
    GatewayAssertionRedemptionService,
    Layer.Error<typeof productionGatewayAssertionRedemptionLive>
  >,
  /** The first build of the Payment Term staff unit; production runs it, a test of the HTTP assembly need not. */
  staffFirstBuild?: Layer.Layer<never, Layer.Error<typeof paymentTermStaffFirstBuildLive>>,
];

export const makePaymentTermCatalogApiRuntime = (
  ...args: PaymentTermCatalogApiRuntimeArguments
): EffectBffDefinition<typeof paymentTermCatalogApi> & EffectBffRuntime<typeof paymentTermCatalogApi> => {
  const [governedReadRuntimeLive, governedActionRuntimeLive, gatewayAssertionRedemption, staffFirstBuild] = args;
  const actionPrincipalVerifierLive = GovernedActionPrincipalVerifierLive.pipe(
    Layer.provide(governedActionRuntimeLive),
  );
  const apiHandlersLive = Layer.mergeAll(
    paymentTermCatalogReadinessLayer,
    // <generated-governed-http-handler-layers>
    acceptPaymentTermSourceStatementActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    configurePaymentTermSourceAuthorityActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    correctPaymentTermActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    createPaymentTermActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    currentPaymentTermsReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    listPaymentTermsReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    paymentTermHistoryReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    paymentTermSourceRecordHistoryReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    paymentTermSourceStatementReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    reconcilePaymentTermReferenceActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    retirePaymentTermActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    // </generated-governed-http-handler-layers>
  ).pipe(
    Layer.provide(paymentTermStaffWritersLive),
    // The first build of the staff unit runs for the lifetime of the handler layer; it serves no route.
    Layer.provide(staffFirstBuild ?? Layer.empty),
    Layer.provide(Layer.mergeAll(actionPrincipalVerifierLive, gatewayAssertionRedemption)),
  );
  const resolvedApiHandlersLive = apiHandlersLive.pipe(
    Layer.provide(Layer.mergeAll(RequestSchemaProblemLive, compositionSourceLive)),
    Layer.provide(runtimeObservabilityLive),
    Layer.orDie,
  );
  const transportLive = HttpRouter.cors({
    allowedHeaders: [...paymentTermCatalogCorsAllowedHeaders],
    allowedMethods: [...paymentTermCatalogCorsAllowedMethods],
    allowedOrigins: paymentTermCatalogCorsAllowedOrigins(readShellOrigin()),
    maxAge: 600,
  });

  return assembleEffectBffRuntime({
    api: paymentTermCatalogApi,
    handlers: resolvedApiHandlersLive,
    transport: Layer.mergeAll(transportLive, requestTelemetryMiddleware).pipe(
      Layer.provideMerge(runtimeObservabilityLive),
    ),
  });
};

const apiRuntime = makePaymentTermCatalogApiRuntime(
  productionReadRuntimeLive,
  productionActionRuntimeLive,
  productionGatewayAssertionRedemptionLive,
  paymentTermStaffFirstBuildLive,
);

export default apiRuntime;

export { paymentTermCatalogActionRuntime };
