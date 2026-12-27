import { requestTelemetryMiddleware } from '@app/core-runtime/observability/request-telemetry';
import { makeTelemetryLive } from '@app/core-runtime/observability/telemetry';
import {
  OwnerActionApprovalSchemaErrorLive,
  makeOwnerActionApproveHandler,
  makeOwnerActionInspectHandler,
} from '@app/core-runtime/access/approvals/owner-http';
import type { OwnerActionApprovals } from '@app/core-runtime/access/approvals/owner-runtime';
import { makeOwnerActionApprovalsLive } from '@app/core-runtime/access/approvals/owner-runtime';
import { ModuleCallRouteLive } from '@app/shared-contracts/server/sdk-module-call-route';
import { CoreSearchStaffWritersLive } from '@app/core-runtime/search/structured/persistence-write';
import { PaymentStaffFirstBuildLive } from '../src/persistence/payment-staff-entry.ts';
import { paymentStaffIndexUnit } from '../src/search/payment.staff-index.ts';
import { paymentStaffSearchDeployment } from '../src/staff-search.registrations.ts';
import { paymentRegistration } from '../vertical.registration.ts';
import { RequestSchemaProblemLive } from '@app/shared-contracts/server/http-error-seam';
import {
  defineDatabaseIdentityEnrollment,
  makeDatabaseIdentityEnrollmentLive,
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
import { PgClient } from '@effect/sql-pg';
import { assembleEffectBffRuntime } from '@modern-js/bff-effect/assembly';
import { Effect, HttpApiBuilder, HttpRouter, Layer } from '@modern-js/bff-effect/effect-edge';
import type { EffectBffDefinition, EffectBffRuntime } from '@modern-js/bff-effect/effect-edge';
import { Layer as GovernedReadLayer, Logger, References, Schema, Tracer } from 'effect';
import { FetchHttpClient, HttpClient } from 'effect/http';
import { Reactivity } from 'effect/reactivity';
// <generated-governed-http-handler-support-imports>
import {
  ActionPrincipalVerifierLive as GovernedActionPrincipalVerifierLive,
  authenticateOperationPrincipal as authenticateOwnerApprovalPrincipal,
} from './auth/action-principal.ts';
import {
  GatewayAssertionRedemptionDatabaseLive,
  gatewayAssertionRedemptionPgClient,
  GatewayAssertionRedemptionLive as GovernedGatewayAssertionRedemptionLive,
} from './auth/gateway-assertion-redemption.ts';
// </generated-governed-http-handler-support-imports>
import { GopayOAuthTokenLive } from '../src/integrations/gopay/gopay-oauth-token.ts';
import { ProviderCredentialStoreLive } from '../src/integrations/psp/credentials-live.ts';
import {
  GatewayProviderAdaptersLive,
  GatewayProviderServicesLive,
} from '../src/integrations/psp/gateway-adapters-live.ts';
import { ProviderHttpLive } from '../src/integrations/psp/provider-http-live.ts';
import { paymentProductionOwnerPortsLive } from './payment-production-layers.ts';
import {
  paymentCorsAllowedHeaders,
  paymentCorsAllowedMethods,
  paymentCorsAllowedOrigins,
  resolvePaymentShellOrigin,
} from './runtime-support.ts';

// <generated-governed-http-handler-imports>
import { acceptPaymentObservationActionApiLive } from './accept-payment-observation-action-server.ts';
import { captureProviderNotificationActionApiLive } from './capture-provider-notification-action-server.ts';
import { configureGatewayEnablementActionApiLive } from './configure-gateway-enablement-action-server.ts';
import { configurePaymentMethodEnablementActionApiLive } from './configure-payment-method-enablement-action-server.ts';
import { configurePaymentSourceAuthorityActionApiLive } from './configure-payment-source-authority-action-server.ts';
import { configureProviderAccountBindingActionApiLive } from './configure-provider-account-binding-action-server.ts';
import { createPaymentActionApiLive } from './create-payment-action-server.ts';
import { currentPaymentReadApiLive } from './current-payment-read-server.ts';
import { gatewayConfigurationReadApiLive } from './gateway-configuration-read-server.ts';
import { gatewayCustomerActionReadApiLive } from './gateway-customer-action-read-server.ts';
import { gatewayReconciliationDebtReadApiLive } from './gateway-reconciliation-debt-read-server.ts';
import { gatewayReturnStatusReadApiLive } from './gateway-return-status-read-server.ts';
import { issuePaymentAuthorizationActionApiLive } from './issue-payment-authorization-action-server.ts';
import { paymentAuthorizationValidationReadApiLive } from './payment-authorization-validation-read-server.ts';
import { paymentHistoryReadApiLive } from './payment-history-read-server.ts';
import { paymentMethodApplicabilityReadApiLive } from './payment-method-applicability-read-server.ts';
import { paymentReconciliationDebtReadApiLive } from './payment-reconciliation-debt-read-server.ts';
import { providerBindingRouteReadApiLive } from './provider-binding-route-read-server.ts';
import { recordPaymentLocalEvidenceActionApiLive } from './record-payment-local-evidence-action-server.ts';
import { recordPaymentReconciliationDecisionActionApiLive } from './record-payment-reconciliation-decision-action-server.ts';
import { requestPaymentCancellationActionApiLive } from './request-payment-cancellation-action-server.ts';
import { requestPaymentOperationRecoveryActionApiLive } from './request-payment-operation-recovery-action-server.ts';
import { requestPaymentRefundActionApiLive } from './request-payment-refund-action-server.ts';
import { rotateProviderCredentialActionApiLive } from './rotate-provider-credential-action-server.ts';
import { startPaymentCollectionActionApiLive } from './start-payment-collection-action-server.ts';
// </generated-governed-http-handler-imports>

import { microVerticalOperationAttributes } from '@app/shared-contracts';
import { paymentApi, paymentOperationContexts } from '../shared/api.ts';
import { ultramodernApiMarker, ultramodernDeliveryUnit } from '../shared/ultramodern-build.ts';

const databaseIdentitiesLive = makeDatabaseIdentityEnrollmentLive(defineDatabaseIdentityEnrollment([]));
/** This host's Core pool, stated once: every Core persistence layer of the host opens it. */
const corePersistenceLive = CorePersistenceLive.pipe(
  Layer.provide(Layer.succeed(CoreDatabasePool, DATABASE_POOLS.ownerRequest)),
);

const paymentReadinessLayer = HttpApiBuilder.group(paymentApi, 'foundation', (handlers) =>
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
      Effect.withSpan('ultramodern.api.payment.readiness', {
        attributes: microVerticalOperationAttributes(paymentOperationContexts.readiness),
        kind: 'server',
      }),
    ),
  ),
);

declare const ULTRAMODERN_SHELL_ORIGIN: unknown;

const readShellOrigin = () => {
  try {
    return resolvePaymentShellOrigin(
      Schema.is(Schema.String)(ULTRAMODERN_SHELL_ORIGIN) ? ULTRAMODERN_SHELL_ORIGIN : undefined,
    );
  } catch {
    return resolvePaymentShellOrigin();
  }
};

const localObservabilityLive = Layer.mergeAll(
  Logger.layer([Logger.defaultLogger, Logger.tracerLogger]),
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
  Layer.provide(databaseIdentitiesLive),
);
const operationalScopeResolverLive = Layer.provide(
  OperationalScopeResolverLive,
  Layer.mergeAll(corePersistenceLive, ContextAccessLive, accessEnforcementLive),
);
const moduleEntrypointGatewayLive = ModuleEntrypointGatewayLive.pipe(Layer.provide(moduleStateGateLive));
/**
 * Payment's OntOS Search staff writers: the create-payment Action writes the Payment entry in its own transaction, and
 * the first build fills the unit Core provisioned, as Payment's own writer only.
 */
const paymentStaffWritersLive = CoreSearchStaffWritersLive({
  registrations: paymentStaffSearchDeployment,
  writerModuleKey: paymentStaffIndexUnit.writerModuleKey,
});
const paymentStaffFirstBuildLive = PaymentStaffFirstBuildLive.pipe(
  Layer.provide(Layer.mergeAll(corePersistenceLive, paymentStaffWritersLive, databaseIdentitiesLive)),
  Layer.provide(DatabaseConfigLive),
);
const paymentReadRuntime = makeReadRuntimeLive(ultramodernDeliveryUnit, paymentRegistration).pipe(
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
  Layer.provide(ModuleCallRouteLive.pipe(Layer.provide(Layer.mergeAll(nodeCryptoLayer, compositionHttpClientLive)))),
);
/** Provider calls carry no client span or trace headers, follow no redirect and are never retried here. */
const providerHttpClientLive = Layer.effect(
  HttpClient.HttpClient,
  Effect.gen(function* makeProviderHttpClient() {
    const client = yield* HttpClient.HttpClient;
    return client.pipe(
      HttpClient.transform((effect) => Effect.updateService(effect, HttpClient.TracerDisabledWhen, () => () => true)),
    );
  }),
).pipe(Layer.provide(compositionHttpClientLive));
/** The capture Action verifies notifications through the live adapters; one GoPay token cache per process. */
const gatewayProviderAdaptersLive = GatewayProviderAdaptersLive.pipe(
  Layer.provide(GatewayProviderServicesLive),
  Layer.provide(GopayOAuthTokenLive),
  Layer.provide(
    Layer.mergeAll(ProviderHttpLive, ProviderCredentialStoreLive).pipe(Layer.provide(providerHttpClientLive)),
  ),
);
const paymentOwnerEvidenceLive = Layer.mergeAll(paymentProductionOwnerPortsLive, gatewayProviderAdaptersLive).pipe(
  Layer.provide(nodeCryptoLayer),
);
const productionReadRuntimeLive = paymentReadRuntime.pipe(Layer.provideMerge(paymentOwnerEvidenceLive));

const ownerActionApprovalsLive = makeOwnerActionApprovalsLive(ultramodernDeliveryUnit, paymentRegistration).pipe(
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
  Layer.provide(databaseIdentitiesLive),
);

const paymentActionRuntime = makeActionRuntimeLive(ultramodernDeliveryUnit, paymentRegistration).pipe(
  Layer.provideMerge(ownerActionApprovalsLive),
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
  Layer.provide(databaseIdentitiesLive),
);
const productionActionRuntimeLive = paymentActionRuntime.pipe(Layer.provideMerge(paymentOwnerEvidenceLive));

const productionGatewayAssertionRedemptionLive = GovernedGatewayAssertionRedemptionLive.pipe(
  Layer.provide(GatewayAssertionRedemptionDatabaseLive),
  Layer.provide(PgClient.layerFrom(gatewayAssertionRedemptionPgClient)),
  Layer.provide(Reactivity.layer),
  Layer.provide(DatabaseConfigLive),
);

type PaymentApiRuntimeArguments = readonly [
  readRuntime: Layer.Layer<ReadRuntime, Layer.Error<typeof productionReadRuntimeLive>>,
  actionRuntime: Layer.Layer<ActionRuntime | OwnerActionApprovals, Layer.Error<typeof productionActionRuntimeLive>>,
  gatewayAssertionRedemption: Layer.Layer<
    GatewayAssertionRedemptionService,
    Layer.Error<typeof productionGatewayAssertionRedemptionLive>
  >,
  /** The first build of the Payment staff unit; production runs it, a test of the HTTP assembly need not. */
  staffFirstBuild?: Layer.Layer<never, Layer.Error<typeof paymentStaffFirstBuildLive>>,
];

export const makePaymentApiRuntime = (
  ...args: PaymentApiRuntimeArguments
): EffectBffDefinition<typeof paymentApi> & EffectBffRuntime<typeof paymentApi> => {
  const [governedReadRuntimeLive, governedActionRuntimeLive, gatewayAssertionRedemption, staffFirstBuild] = args;
  const actionPrincipalVerifierLive = GovernedActionPrincipalVerifierLive.pipe(
    Layer.provide(governedActionRuntimeLive),
  );
  const apiHandlersLive = Layer.mergeAll(
    paymentReadinessLayer,
    HttpApiBuilder.group(paymentApi, 'ownerActionApprovals', (handlers) =>
      handlers
        .handle('approve', makeOwnerActionApproveHandler(authenticateOwnerApprovalPrincipal))
        .handle('inspect', makeOwnerActionInspectHandler(authenticateOwnerApprovalPrincipal)),
    ).pipe(
      GovernedReadLayer.provide(OwnerActionApprovalSchemaErrorLive),
      GovernedReadLayer.provide(governedActionRuntimeLive),
    ),
    // <generated-governed-http-handler-layers>
    acceptPaymentObservationActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    captureProviderNotificationActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    configureGatewayEnablementActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    configurePaymentMethodEnablementActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    configurePaymentSourceAuthorityActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    configureProviderAccountBindingActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    createPaymentActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    currentPaymentReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    gatewayConfigurationReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    gatewayCustomerActionReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    gatewayReconciliationDebtReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    gatewayReturnStatusReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    issuePaymentAuthorizationActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    paymentAuthorizationValidationReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    paymentHistoryReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    paymentMethodApplicabilityReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    paymentReconciliationDebtReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    providerBindingRouteReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    recordPaymentLocalEvidenceActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    recordPaymentReconciliationDecisionActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    requestPaymentCancellationActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    requestPaymentOperationRecoveryActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    requestPaymentRefundActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    rotateProviderCredentialActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    startPaymentCollectionActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    // </generated-governed-http-handler-layers>
  ).pipe(
    Layer.provide(Layer.mergeAll(actionPrincipalVerifierLive, gatewayAssertionRedemption)),
    Layer.provide(paymentStaffWritersLive),
    // The first build of the staff unit runs for the lifetime of the handler layer; it serves no route.
    Layer.provide(staffFirstBuild ?? Layer.empty),
  );
  const resolvedApiHandlersLive = apiHandlersLive.pipe(
    Layer.provide(Layer.mergeAll(RequestSchemaProblemLive, compositionSourceLive, databaseIdentitiesLive)),
    Layer.provide(runtimeObservabilityLive),
    Layer.orDie,
  );
  const transportLive = HttpRouter.cors({
    allowedHeaders: [...paymentCorsAllowedHeaders],
    allowedMethods: [...paymentCorsAllowedMethods],
    allowedOrigins: paymentCorsAllowedOrigins(readShellOrigin()),
    maxAge: 600,
  });

  return assembleEffectBffRuntime({
    api: paymentApi,
    handlers: resolvedApiHandlersLive,
    transport: Layer.mergeAll(transportLive, requestTelemetryMiddleware).pipe(
      Layer.provideMerge(runtimeObservabilityLive),
    ),
  });
};

const apiRuntime = makePaymentApiRuntime(
  productionReadRuntimeLive,
  productionActionRuntimeLive,
  productionGatewayAssertionRedemptionLive,
  paymentStaffFirstBuildLive,
);

export default apiRuntime;

export { paymentActionRuntime, paymentReadRuntime };
