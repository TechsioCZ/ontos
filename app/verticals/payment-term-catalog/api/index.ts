import {
  OwnerActionApprovalSchemaErrorLive,
  makeOwnerActionApproveHandler,
  makeOwnerActionInspectHandler,
} from '@app/core-runtime/access/approvals/owner-http';
import type { OwnerActionApprovals } from '@app/core-runtime/access/approvals/owner-runtime';
import { makeOwnerActionApprovalsLive } from '@app/core-runtime/access/approvals/owner-runtime';
import { ModuleCallRouteLive } from '@app/shared-contracts/server/sdk-module-call-route';
import { paymentTermCatalogRegistration } from '../vertical.registration.ts';
import { RequestSchemaProblemLive } from '@app/shared-contracts/server/http-error-seam';
import { redactingRuntimeLoggers } from '@app/core-runtime/observability/runtime-loggers';
import {
  defineDatabaseIdentityEnrollment,
  makeDatabaseIdentityEnrollmentLive,
  makeActionRuntimeLive,
  ContextAccessLive,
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
import { Layer as GovernedReadLayer, References, Schema, Tracer, Logger } from 'effect';
import { FetchHttpClient } from 'effect/http';
// <generated-governed-http-handler-support-imports>
import {
  ActionPrincipalVerifierLive as GovernedActionPrincipalVerifierLive,
  authenticateOperationPrincipal as authenticateOwnerApprovalPrincipal,
} from './auth/action-principal.ts';
import {
  GatewayAssertionRedemptionLive as GovernedGatewayAssertionRedemptionLive,
  GatewayAssertionRedemptionDatabaseLive,
} from './auth/gateway-assertion-redemption.ts';
// </generated-governed-http-handler-support-imports>
import { unavailableCustomerContextGatewayCredentialLive } from './payment-term-catalog-production-layers.ts';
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
import { paymentTermHistoryReadApiLive } from './payment-term-history-read-server.ts';
import { paymentTermSourceRecordHistoryReadApiLive } from './payment-term-source-record-history-read-server.ts';
import { paymentTermSourceStatementReadApiLive } from './payment-term-source-statement-read-server.ts';
import { reconcilePaymentTermReferenceActionApiLive } from './reconcile-payment-term-reference-action-server.ts';
import { retirePaymentTermActionApiLive } from './retire-payment-term-action-server.ts';
// </generated-governed-http-handler-imports>

import { microVerticalOperationAttributes } from '@app/shared-contracts';
import { paymentTermCatalogApi, paymentTermCatalogOperationContexts } from '../shared/api.ts';
import { ultramodernApiMarker, ultramodernDeliveryUnit } from '../shared/ultramodern-build.ts';

const databaseIdentitiesLive = makeDatabaseIdentityEnrollmentLive(defineDatabaseIdentityEnrollment([]));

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

const runtimeObservabilityLayers = [
  Logger.layer(redactingRuntimeLoggers),
  Layer.succeed(Tracer.Tracer, Tracer.make({ span: (options) => new Tracer.NativeSpan(options) })),
  Layer.succeed(References.MinimumLogLevel, 'Info'),
] as const;
const runtimeObservabilityLive = Layer.mergeAll(...runtimeObservabilityLayers);
const compositionHttpClientLive = FetchHttpClient.layer.pipe(
  Layer.provide(Layer.succeed(FetchHttpClient.RequestInit, { cache: 'no-store', redirect: 'manual' })),
);
const compositionSourceLive = ActiveApplicationCompositionSourceLive.pipe(Layer.provide(compositionHttpClientLive));
const activeApplicationCompositionLive = ActiveApplicationCompositionConfigLive.pipe(
  Layer.provide(compositionSourceLive),
);

const tenantModuleStateServiceLive = TenantModuleStateServiceLive.pipe(Layer.provide(CorePersistenceLive));
const moduleStateGateLive = ModuleStateGateLive.pipe(Layer.provide(tenantModuleStateServiceLive));
const accessEnforcementLive = AccessDecisionLive.pipe(
  Layer.provideMerge(AccessEnforcementPortsLive),
  Layer.provide(TenantIntentLoaderLive),
  Layer.provide(CorePersistenceLive),
  Layer.provide(DatabaseConfigLive),
  Layer.provide(nodeCryptoLayer),
  Layer.provide(databaseIdentitiesLive),
);
const operationalScopeResolverLive = Layer.provide(
  OperationalScopeResolverLive,
  Layer.mergeAll(CorePersistenceLive, ContextAccessLive, accessEnforcementLive),
);
const moduleEntrypointGatewayLive = ModuleEntrypointGatewayLive.pipe(Layer.provide(moduleStateGateLive));
const productionReadRuntimeLive = makeReadRuntimeLive(ultramodernDeliveryUnit, paymentTermCatalogRegistration).pipe(
  Layer.provide(
    Layer.mergeAll(
      CorePersistenceLive,
      ContextAccessLive,
      moduleEntrypointGatewayLive,
      operationalScopeResolverLive,
      accessEnforcementLive,
    ),
  ),
  Layer.provide(Layer.mergeAll(DatabaseConfigLive, nodeCryptoLayer)),
  Layer.provide(activeApplicationCompositionLive),
  Layer.provide(databaseIdentitiesLive),
  Layer.provide(ModuleCallRouteLive.pipe(Layer.provide(Layer.mergeAll(nodeCryptoLayer, compositionHttpClientLive)))),
);

/** Deployment composition seam. Trusted Customer Context issuance remains a requirement. */
const ownerActionApprovalsLive = makeOwnerActionApprovalsLive(
  ultramodernDeliveryUnit,
  paymentTermCatalogRegistration,
).pipe(
  Layer.provide(
    Layer.mergeAll(
      activeApplicationCompositionLive,
      CorePersistenceLive,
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

const paymentTermCatalogActionRuntime = makeActionRuntimeLive(
  ultramodernDeliveryUnit,
  paymentTermCatalogRegistration,
).pipe(
  Layer.provideMerge(ownerActionApprovalsLive),
  Layer.provide(
    Layer.mergeAll(
      activeApplicationCompositionLive,
      CorePersistenceLive,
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
const productionActionRuntimeLive = paymentTermCatalogActionRuntime.pipe(
  Layer.provideMerge(unavailableCustomerContextGatewayCredentialLive),
);

const productionGatewayAssertionRedemptionLive = GovernedGatewayAssertionRedemptionLive.pipe(
  Layer.provide(GatewayAssertionRedemptionDatabaseLive),
  Layer.provide(DatabaseConfigLive),
);

type PaymentTermCatalogApiRuntimeArguments = readonly [
  readRuntime: Layer.Layer<ReadRuntime, Layer.Error<typeof productionReadRuntimeLive>>,
  actionRuntime: Layer.Layer<ActionRuntime | OwnerActionApprovals, Layer.Error<typeof productionActionRuntimeLive>>,
  gatewayAssertionRedemption: Layer.Layer<
    GatewayAssertionRedemptionService,
    Layer.Error<typeof productionGatewayAssertionRedemptionLive>
  >,
];

export const makePaymentTermCatalogApiRuntime = (
  ...args: PaymentTermCatalogApiRuntimeArguments
): EffectBffDefinition<typeof paymentTermCatalogApi> & EffectBffRuntime<typeof paymentTermCatalogApi> => {
  const [governedReadRuntimeLive, governedActionRuntimeLive, gatewayAssertionRedemption] = args;
  const actionPrincipalVerifierLive = GovernedActionPrincipalVerifierLive.pipe(
    Layer.provide(governedActionRuntimeLive),
  );
  const apiHandlersLive = Layer.mergeAll(
    paymentTermCatalogReadinessLayer,
    HttpApiBuilder.group(paymentTermCatalogApi, 'ownerActionApprovals', (handlers) =>
      handlers
        .handle('approve', makeOwnerActionApproveHandler(authenticateOwnerApprovalPrincipal))
        .handle('inspect', makeOwnerActionInspectHandler(authenticateOwnerApprovalPrincipal)),
    ).pipe(
      GovernedReadLayer.provide(OwnerActionApprovalSchemaErrorLive),
      GovernedReadLayer.provide(governedActionRuntimeLive),
    ),
    // <generated-governed-http-handler-layers>
    acceptPaymentTermSourceStatementActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    configurePaymentTermSourceAuthorityActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    correctPaymentTermActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    createPaymentTermActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    currentPaymentTermsReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    paymentTermHistoryReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    paymentTermSourceRecordHistoryReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    paymentTermSourceStatementReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    reconcilePaymentTermReferenceActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    retirePaymentTermActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    // </generated-governed-http-handler-layers>
  ).pipe(Layer.provide(Layer.mergeAll(actionPrincipalVerifierLive, gatewayAssertionRedemption)));
  const resolvedApiHandlersLive = apiHandlersLive.pipe(
    Layer.provide(
      Layer.mergeAll(runtimeObservabilityLive, RequestSchemaProblemLive, compositionSourceLive, databaseIdentitiesLive),
    ),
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
    transport: transportLive,
  });
};

const apiRuntime = makePaymentTermCatalogApiRuntime(
  productionReadRuntimeLive,
  productionActionRuntimeLive,
  productionGatewayAssertionRedemptionLive,
);

export default apiRuntime;

export { paymentTermCatalogActionRuntime };
