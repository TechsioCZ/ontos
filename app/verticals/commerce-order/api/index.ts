import { requestTelemetryMiddleware } from '@app/core-runtime/observability/request-telemetry';
import { makeTelemetryLive } from '@app/core-runtime/observability/telemetry';
import {
  OwnerActionApprovalSchemaErrorLive,
  makeOwnerActionApproveHandler,
  makeOwnerActionInspectHandler,
} from '@app/core-runtime/access/approvals/owner-http';
import { makeOwnerActionApprovalsLive } from '@app/core-runtime/access/approvals/owner-runtime';
import { ModuleCallRouteLive } from '@app/shared-contracts/server/sdk-module-call-route';
import { orderAuthorizationOverlay } from '../src/services/order-authorization-overlay.ts';
import { commerceOrderRegistration } from '../vertical.registration.ts';
import { RequestSchemaProblemLive } from '@app/shared-contracts/server/http-error-seam';
import { assembleEffectBffRuntime } from '@modern-js/bff-effect/assembly';
import { Effect, HttpApiBuilder } from '@modern-js/bff-effect/effect-edge';
import type { EffectBffDefinition, EffectBffRuntime } from '@modern-js/bff-effect/effect-edge';

import { commerceOrderApi, commerceOrderOperationContexts } from '../shared/api.ts';
import type { OperationContext } from '../shared/api.ts';
import {
  ultramodernApiMarker,
  ultramodernDeliveryUnit as governedActionDeliveryUnit,
} from '../shared/ultramodern-build.ts';

import {
  ActionAuthorizationPreflightDatabaseLive,
  defineDatabaseIdentityEnrollment,
  makeDatabaseIdentityEnrollmentLive,
  OwnerAuthorizationOverlay,
  ContextAccessLive as GovernedContextAccessLive,
  CoreDatabasePool,
  DATABASE_POOLS,
  CorePersistenceLive as GovernedCorePersistenceLive,
  DatabaseConfigLive as GovernedDatabaseConfigLive,
  makeReadRuntimeLive as GovernedMakeReadRuntimeLive,
  makeActionRuntimeLive as GovernedMakeActionRuntimeLive,
  TenantModuleStateServiceLive as GovernedTenantModuleStateServiceLive,
} from '@app/core-runtime';
import {
  AccessDecisionLive,
  AccessEnforcementPortsLive,
  ActionPermissionLive as GovernedActionPermissionLive,
  ActionRepositoryLive as GovernedActionRepositoryLive,
  ModuleEntrypointGatewayLive as GovernedModuleEntrypointGatewayLive,
  ModuleStateGateLive as GovernedModuleStateGateLive,
  OperationalScopeResolverLive as GovernedOperationalScopeResolverLive,
  TenantIntentLoaderLive,
} from '@app/core-runtime/actions/runtime-wiring';
import { ActiveApplicationCompositionConfigLive as GovernedApplicationCompositionConfigLive } from '@app/core-runtime/modules/active-application-composition';
import { ActiveApplicationCompositionSourceLive as GovernedApplicationCompositionSourceLive } from '@app/core-runtime/modules/active-application-composition-source';
import { layer as nodeCryptoLayer } from '@effect/platform-node/NodeCrypto';
import { PgClient } from '@effect/sql-pg';
import { Reactivity } from 'effect/reactivity';
import { ApprovalOwnerGatewayLive } from '../src/services/approval-owner-gateway.ts';
import { OrderFinalSourceVerificationLive } from '../src/services/order-final-source-verification.service.ts';
import { OrderFinalizationPricingCartLive } from '../src/integrations/order-finalization-pricing-cart.ts';
import { FinalizationTaxPaymentTermsLive } from '../src/integrations/finalization-tax-payment-terms.ts';
import { Layer as GovernedReadLayer, Logger, References, Tracer } from 'effect';
import { FetchHttpClient as GovernedFetchHttpClient } from 'effect/http';
import { CoreSearchStaffWritersLive } from '@app/core-runtime/search/structured/persistence-write';
import { orderStaffIndexUnit } from '../src/search/order.staff-index.ts';
import { OrderStaffFirstBuildLive } from '../src/services/order-staff-index.service.ts';
import { commerceOrderStaffSearchDeployment } from '../src/staff-search.registrations.ts';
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

// <generated-governed-http-handler-imports>
import { acceptedOrdersReadApiLive } from './accepted-orders-read-server.ts';
import { buyerInvoicesReadApiLive } from './buyer-invoices-read-server.ts';
import { cancelOrderCommitmentActionApiLive } from './cancel-order-commitment-action-server.ts';
import { commitOrderActionApiLive } from './commit-order-action-server.ts';
import { committedOrderApprovalEvidenceReadApiLive } from './committed-order-approval-evidence-read-server.ts';
import { completeOrderApprovalConsumptionActionApiLive } from './complete-order-approval-consumption-action-server.ts';
import { completeOrderPreparationActionApiLive } from './complete-order-preparation-action-server.ts';
import { importOrderInvoicesActionApiLive } from './import-order-invoices-action-server.ts';
import { marketAffectedUseReadApiLive } from './market-affected-use-read-server.ts';
import { orderCommitmentStateReadApiLive } from './order-commitment-state-read-server.ts';
import { orderDetailReadApiLive } from './order-detail-read-server.ts';
import { orderFinalizationWorkReadApiLive } from './order-finalization-work-read-server.ts';
import { orderSummariesReadApiLive } from './order-summaries-read-server.ts';
import { preparedOrderApprovalBindingReadApiLive } from './prepared-order-approval-binding-read-server.ts';
import { preparedOrderPricingBindingReadApiLive } from './prepared-order-pricing-binding-read-server.ts';
import { prepareOrderCommitmentActionApiLive } from './prepare-order-commitment-action-server.ts';
import { receiveOrderSubmissionActionApiLive } from './receive-order-submission-action-server.ts';
import { reconcileOrderApprovalActionApiLive } from './reconcile-order-approval-action-server.ts';
import { recordOrderProofSetActionApiLive } from './record-order-proof-set-action-server.ts';
import { recordPrecommitFailureActionApiLive } from './record-precommit-failure-action-server.ts';
import { revalidateOrderCommitmentActionApiLive } from './revalidate-order-commitment-action-server.ts';
import { verifyOrderCommitmentBindingReadApiLive } from './verify-order-commitment-binding-read-server.ts';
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
const activeApplicationCompositionLive = GovernedApplicationCompositionConfigLive.pipe(
  GovernedReadLayer.provide(governedApplicationCompositionSourceLive),
);
/** The module route's fetch client: no cache, no redirect, so the delegated credential reaches only the named provider. */
const moduleCallHttpClientLive = GovernedFetchHttpClient.layer.pipe(
  GovernedReadLayer.provide(
    GovernedReadLayer.succeed(GovernedFetchHttpClient.RequestInit, { cache: 'no-store', redirect: 'manual' }),
  ),
);
const governedReadRuntimeLive = GovernedMakeReadRuntimeLive(governedActionDeliveryUnit, commerceOrderRegistration).pipe(
  GovernedReadLayer.provide(governedReadRuntimeDependenciesLive),
  GovernedReadLayer.provide(activeApplicationCompositionLive),
  GovernedReadLayer.provide(
    ModuleCallRouteLive.pipe(
      GovernedReadLayer.provide(GovernedReadLayer.mergeAll(nodeCryptoLayer, moduleCallHttpClientLive)),
    ),
  ),
);

const configuredGatewayAssertionRedemptionDatabaseLive = GatewayAssertionRedemptionDatabaseLive.pipe(
  GovernedReadLayer.provide(PgClient.layerFrom(gatewayAssertionRedemptionPgClient)),
  GovernedReadLayer.provide(Reactivity.layer),
  GovernedReadLayer.provide(GovernedDatabaseConfigLive),
);
const configuredApprovalOwnerGatewayLive = ApprovalOwnerGatewayLive.pipe(
  GovernedReadLayer.provide(activeApplicationCompositionLive),
  GovernedReadLayer.provide(governedApplicationCompositionSourceLive),
);

const configuredOrderFinalSourcesLive = OrderFinalSourceVerificationLive.pipe(
  GovernedReadLayer.provide(
    GovernedReadLayer.mergeAll(OrderFinalizationPricingCartLive, FinalizationTaxPaymentTermsLive),
  ),
  GovernedReadLayer.provide(activeApplicationCompositionLive),
  GovernedReadLayer.provide(governedApplicationCompositionSourceLive),
);

const ownerActionApprovalsLive = makeOwnerActionApprovalsLive(
  governedActionDeliveryUnit,
  commerceOrderRegistration,
).pipe(
  GovernedReadLayer.provide(
    GovernedReadLayer.mergeAll(
      governedReadRuntimeDependenciesLive,
      governedModuleStateGateLive,
      GovernedActionRepositoryLive,
      GovernedActionPermissionLive,
      ActionAuthorizationPreflightDatabaseLive.pipe(GovernedReadLayer.provideMerge(governedCorePersistenceLive)),
      activeApplicationCompositionLive,
      accessEnforcementLive,
    ),
  ),
);

const governedActionRuntimeLive = GovernedMakeActionRuntimeLive(
  governedActionDeliveryUnit,
  commerceOrderRegistration,
).pipe(
  GovernedReadLayer.provideMerge(ownerActionApprovalsLive),
  GovernedReadLayer.provide(
    GovernedReadLayer.mergeAll(
      governedReadRuntimeDependenciesLive,
      governedModuleStateGateLive,
      GovernedActionRepositoryLive,
      GovernedReadLayer.succeed(OwnerAuthorizationOverlay, orderAuthorizationOverlay),
      GovernedActionPermissionLive,
      ActionAuthorizationPreflightDatabaseLive.pipe(GovernedReadLayer.provideMerge(governedCorePersistenceLive)),
      activeApplicationCompositionLive,
      accessEnforcementLive,
    ),
  ),
);

/**
 * Commerce Order's OntOS Search staff writers: the commit and the approval consumption write the Order entry in their
 * own transactions, and the first build fills the unit Core provisioned, each as Commerce Order's own writer only.
 */
const commerceOrderStaffWritersLive = CoreSearchStaffWritersLive({
  registrations: commerceOrderStaffSearchDeployment,
  writerModuleKey: orderStaffIndexUnit.writerModuleKey,
});

/** The first build of the Order staff unit for every Tenant Core provisioned it in; it serves no route. */
const commerceOrderStaffFirstBuildLive = OrderStaffFirstBuildLive.pipe(
  GovernedReadLayer.provide(GovernedReadLayer.mergeAll(governedCorePersistenceLive, commerceOrderStaffWritersLive)),
  GovernedReadLayer.provide(GovernedDatabaseConfigLive),
);

export const governedReadApiHandlersLive = GovernedReadLayer.mergeAll(
  HttpApiBuilder.group(commerceOrderApi, 'ownerActionApprovals', (handlers) =>
    handlers
      .handle('approve', makeOwnerActionApproveHandler(authenticateOwnerApprovalPrincipal))
      .handle('inspect', makeOwnerActionInspectHandler(authenticateOwnerApprovalPrincipal)),
  ).pipe(
    GovernedReadLayer.provide(OwnerActionApprovalSchemaErrorLive),
    GovernedReadLayer.provide(governedActionRuntimeLive),
  ),
  // <generated-governed-http-handler-layers>
  acceptedOrdersReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  buyerInvoicesReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  cancelOrderCommitmentActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  commitOrderActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  committedOrderApprovalEvidenceReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  completeOrderApprovalConsumptionActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  completeOrderPreparationActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  importOrderInvoicesActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  marketAffectedUseReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  orderCommitmentStateReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  orderDetailReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  orderFinalizationWorkReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  orderSummariesReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  preparedOrderApprovalBindingReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  preparedOrderPricingBindingReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  prepareOrderCommitmentActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  receiveOrderSubmissionActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  reconcileOrderApprovalActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  recordOrderProofSetActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  recordPrecommitFailureActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  revalidateOrderCommitmentActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  verifyOrderCommitmentBindingReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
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
  GovernedReadLayer.provide(configuredGatewayAssertionRedemptionDatabaseLive),
  GovernedReadLayer.provide(configuredApprovalOwnerGatewayLive),
  GovernedReadLayer.provide(configuredOrderFinalSourcesLive),
  GovernedReadLayer.provide(commerceOrderStaffWritersLive),
  GovernedReadLayer.provide(commerceOrderStaffFirstBuildLive),
);

const operationAttributes = (operationContext: OperationContext) => {
  const attributes = {
    'modernjs.operation.id': operationContext.operationId,
    'modernjs.operation.method': operationContext.method,
    'modernjs.operation.route': operationContext.routePath,
    'modernjs.operation.source': operationContext.source,
  };
  if (operationContext.traceId === undefined) {
    return attributes;
  }
  return { ...attributes, 'modernjs.trace.id': operationContext.traceId };
};

const commerceOrderReadinessLayer = HttpApiBuilder.group(commerceOrderApi, 'foundation', (handlers) =>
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
      Effect.withSpan('ultramodern.api.commerceOrder.readiness', {
        attributes: operationAttributes(commerceOrderOperationContexts.readiness),
        kind: 'server',
      }),
    ),
  ),
);

const databaseIdentitiesLive = makeDatabaseIdentityEnrollmentLive(defineDatabaseIdentityEnrollment([]));

/** The native assembly installs handlers; the owner composes actual logging and span services here. */
const localObservabilityLive = GovernedReadLayer.mergeAll(
  Logger.layer([Logger.defaultLogger, Logger.tracerLogger]),
  GovernedReadLayer.effect(Tracer.Tracer, Tracer.Tracer),
  GovernedReadLayer.succeed(References.MinimumLogLevel, 'Info'),
);
const runtimeObservabilityLive = makeTelemetryLive(ultramodernApiMarker.appId).pipe(
  GovernedReadLayer.provideMerge(localObservabilityLive),
);

const apiHandlersLive = commerceOrderReadinessLayer;
export const makeCommerceOrderApiRuntime = (): EffectBffDefinition<typeof commerceOrderApi> &
  EffectBffRuntime<typeof commerceOrderApi> =>
  assembleEffectBffRuntime({
    api: commerceOrderApi,
    handlers: GovernedReadLayer.mergeAll(apiHandlersLive, governedReadApiHandlersLive).pipe(
      GovernedReadLayer.provide(governedApplicationCompositionSourceLive),
      GovernedReadLayer.provide(
        GovernedReadLayer.mergeAll(GovernedDatabaseConfigLive, databaseIdentitiesLive, nodeCryptoLayer),
      ),
      GovernedReadLayer.provide(RequestSchemaProblemLive),
      GovernedReadLayer.provide(runtimeObservabilityLive),
      GovernedReadLayer.orDie,
    ),
    transport: requestTelemetryMiddleware.pipe(GovernedReadLayer.provideMerge(runtimeObservabilityLive)),
  });
const apiRuntime: EffectBffDefinition<typeof commerceOrderApi> & EffectBffRuntime<typeof commerceOrderApi> =
  makeCommerceOrderApiRuntime();

export default apiRuntime;
