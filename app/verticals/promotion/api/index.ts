import { requestTelemetryMiddleware } from '@app/core-runtime/observability/request-telemetry';
import { makeTelemetryLive } from '@app/core-runtime/observability/telemetry';
import {
  OwnerActionApprovalSchemaErrorLive,
  makeOwnerActionApproveHandler,
  makeOwnerActionInspectHandler,
} from '@app/core-runtime/access/approvals/owner-http';
import { makeOwnerActionApprovalsLive } from '@app/core-runtime/access/approvals/owner-runtime';
import { ModuleCallRouteLive } from '@app/shared-contracts/server/sdk-module-call-route';
import { promotionRegistration as governedOwnerRegistration } from '../vertical.registration.ts';
import {
  ultramodernDeliveryUnit as governedActionDeliveryUnit,
  ultramodernApiMarker,
} from '../shared/ultramodern-build.ts';
import {
  ContextAccessLive as GovernedContextAccessLive,
  CoreDatabasePool,
  DATABASE_POOLS,
  CorePersistenceLive as GovernedCorePersistenceLive,
  DatabaseConfigLive as GovernedDatabaseConfigLive,
  makeReadRuntimeLive as GovernedMakeReadRuntimeLive,
  makeActionRuntimeLive as GovernedMakeActionRuntimeLive,
  TenantModuleStateServiceLive as GovernedTenantModuleStateServiceLive,
  defineDatabaseIdentityEnrollment,
  makeDatabaseIdentityEnrollmentLive,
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
import { CoreSearchStaffWritersLive } from '@app/core-runtime/search/structured/persistence-write';
import { promotionStaffIndexUnit } from '../src/search/promotion.staff-index.ts';
import { PromotionStaffFirstBuildLive } from '../src/services/promotion-staff-first-build.ts';
import { promotionStaffSearchDeployment } from '../src/staff-search.registrations.ts';
import {
  PromotionBasisPartyFactSource,
  PromotionExternalFactSourceLive,
  unownedBasisPartyFacts,
} from '../src/services/external-facts.service.ts';
import type { PromotionBasisPartyFactPort } from '../src/services/external-facts.service.ts';
import { Reactivity } from 'effect/reactivity';
import { layer as nodeCryptoLayer } from '@effect/platform-node/NodeCrypto';
import { PgClient } from '@effect/sql-pg';
import { ConfigProvider, Layer as GovernedReadLayer, Logger, References, Tracer } from 'effect';
import { FetchHttpClient as GovernedFetchHttpClient } from 'effect/http';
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
// </generated-governed-http-handler-support-imports>

// <generated-governed-http-handler-imports>
import { admitPurchaseCandidateReadApiLive } from './admit-purchase-candidate-read-server.ts';
import { confirmVoucherChoicesReadApiLive } from './confirm-voucher-choices-read-server.ts';
import { createPromotionDraftActionApiLive } from './create-promotion-draft-action-server.ts';
import { createPromotionSuccessorActionApiLive } from './create-promotion-successor-action-server.ts';
import { disablePromotionActionApiLive } from './disable-promotion-action-server.ts';
import { disableVoucherActionApiLive } from './disable-voucher-action-server.ts';
import { editPromotionDraftActionApiLive } from './edit-promotion-draft-action-server.ts';
import { endPromotionActionApiLive } from './end-promotion-action-server.ts';
import { issuePromotionProofActionApiLive } from './issue-promotion-proof-action-server.ts';
import { previewPromotionsReadApiLive } from './preview-promotions-read-server.ts';
import { promotionDetailReadApiLive } from './promotion-detail-read-server.ts';
import { provisionVoucherActionApiLive } from './provision-voucher-action-server.ts';
import { publishPromotionActionApiLive } from './publish-promotion-action-server.ts';
import { readPromotionPoliciesReadApiLive } from './read-promotion-policies-read-server.ts';
import { readPromotionsReadApiLive } from './read-promotions-read-server.ts';
import { readVouchersReadApiLive } from './read-vouchers-read-server.ts';
import { resolveVoucherCodeReadApiLive } from './resolve-voucher-code-read-server.ts';
import { retirePromotionActionApiLive } from './retire-promotion-action-server.ts';
import { setBasisPolicyActionApiLive } from './set-basis-policy-action-server.ts';
import { setCartRankingActionApiLive } from './set-cart-ranking-action-server.ts';
import { setShippingRankingActionApiLive } from './set-shipping-ranking-action-server.ts';
import { verifyPromotionProofReadApiLive } from './verify-promotion-proof-read-server.ts';
import { voucherDetailReadApiLive } from './voucher-detail-read-server.ts';
// </generated-governed-http-handler-imports>

import { assembleEffectBffRuntime } from '@modern-js/bff-effect/assembly';
import { Effect, HttpApiBuilder, Layer } from '@modern-js/bff-effect/effect-edge';
import { promotionApi, promotionOperationContexts } from '../shared/api.ts';
import type { OperationContext } from '../shared/api.ts';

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
/** The module route's fetch client: no cache, no redirect, so the delegated credential reaches only the named provider. */
const moduleCallHttpClientLive = GovernedFetchHttpClient.layer.pipe(
  GovernedReadLayer.provide(
    GovernedReadLayer.succeed(GovernedFetchHttpClient.RequestInit, { cache: 'no-store', redirect: 'manual' }),
  ),
);
const governedReadRuntimeLive = GovernedMakeReadRuntimeLive(governedActionDeliveryUnit, governedOwnerRegistration).pipe(
  GovernedReadLayer.provide(governedReadRuntimeDependenciesLive),
  GovernedReadLayer.provide(governedActiveApplicationCompositionLive),
  GovernedReadLayer.provide(
    ModuleCallRouteLive.pipe(
      GovernedReadLayer.provide(GovernedReadLayer.mergeAll(nodeCryptoLayer, moduleCallHttpClientLive)),
    ),
  ),
);

const governedActionRuntimeDependenciesLive = GovernedReadLayer.mergeAll(
  governedReadRuntimeDependenciesLive,
  governedModuleStateGateLive,
  GovernedActionRepositoryLive,
  GovernedActionPermissionLive,
  governedActiveApplicationCompositionLive,
);

const ownerActionApprovalsLive = makeOwnerActionApprovalsLive(
  governedActionDeliveryUnit,
  governedOwnerRegistration,
).pipe(GovernedReadLayer.provide(governedActionRuntimeDependenciesLive));

const governedActionRuntimeLive = GovernedMakeActionRuntimeLive(
  governedActionDeliveryUnit,
  governedOwnerRegistration,
).pipe(
  GovernedReadLayer.provideMerge(ownerActionApprovalsLive),
  GovernedReadLayer.provide(governedActionRuntimeDependenciesLive),
);

/**
 * Promotion's OntOS Search staff writers: its Actions write the Promotion and Voucher entries in their own
 * transactions, and the first build fills the units Core provisioned, each as Promotion's own writer only.
 */
const promotionStaffWritersLive = CoreSearchStaffWritersLive({
  registrations: promotionStaffSearchDeployment,
  writerModuleKey: promotionStaffIndexUnit.writerModuleKey,
});
const promotionStaffFirstBuildLive = PromotionStaffFirstBuildLive.pipe(
  GovernedReadLayer.provide(GovernedReadLayer.mergeAll(governedCorePersistenceLive, promotionStaffWritersLive)),
  GovernedReadLayer.provide(GovernedDatabaseConfigLive),
);

export const governedReadApiHandlersLive = GovernedReadLayer.mergeAll(
  HttpApiBuilder.group(promotionApi, 'ownerActionApprovals', (handlers) =>
    handlers
      .handle('approve', makeOwnerActionApproveHandler(authenticateOwnerApprovalPrincipal))
      .handle('inspect', makeOwnerActionInspectHandler(authenticateOwnerApprovalPrincipal)),
  ).pipe(
    GovernedReadLayer.provide(OwnerActionApprovalSchemaErrorLive),
    GovernedReadLayer.provide(governedActionRuntimeLive),
  ),
  // <generated-governed-http-handler-layers>
  admitPurchaseCandidateReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  confirmVoucherChoicesReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  createPromotionDraftActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  createPromotionSuccessorActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  disablePromotionActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  disableVoucherActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  editPromotionDraftActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  endPromotionActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  issuePromotionProofActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  previewPromotionsReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  promotionDetailReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  provisionVoucherActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  publishPromotionActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  readPromotionPoliciesReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  readPromotionsReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  readVouchersReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  resolveVoucherCodeReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  retirePromotionActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  setBasisPolicyActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  setCartRankingActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  setShippingRankingActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  verifyPromotionProofReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  voucherDetailReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  // </generated-governed-http-handler-layers>
).pipe(
  // <generated-governed-http-handler-support-layers>
  GovernedReadLayer.provide(
    GovernedReadLayer.mergeAll(GovernedActionPrincipalVerifierLive, GovernedGatewayAssertionRedemptionLive),
  ),
  GovernedReadLayer.provide(
    GovernedReadLayer.mergeAll(
      GovernedActionPrincipalVerifierLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
      GovernedGatewayAssertionRedemptionLive,
    ),
  ),
  // </generated-governed-http-handler-support-layers>
  GovernedReadLayer.provide(governedAccessEnforcementLive),
  GovernedReadLayer.provide(promotionStaffWritersLive),
  // The first build of the staff units runs for the lifetime of the handler layer; it serves no route.
  GovernedReadLayer.provide(promotionStaffFirstBuildLive),
);

const localObservabilityLive = Layer.mergeAll(
  Logger.layer([Logger.defaultLogger, Logger.tracerLogger]),
  Layer.effect(Tracer.Tracer, Tracer.Tracer),
  Layer.succeed(References.MinimumLogLevel, 'Info'),
);
const runtimeObservabilityLive = makeTelemetryLive(ultramodernApiMarker.appId).pipe(
  Layer.provideMerge(localObservabilityLive),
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

const promotionReadinessLayer = HttpApiBuilder.group(promotionApi, 'foundation', (handlers) =>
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
      Effect.withSpan('ultramodern.api.promotion.readiness', {
        attributes: operationAttributes(promotionOperationContexts.readiness),
        kind: 'server',
      }),
    ),
  ),
);

const databaseIdentitiesLive = makeDatabaseIdentityEnrollmentLive(defineDatabaseIdentityEnrollment([]));

const apiHandlersLive = Layer.mergeAll(promotionReadinessLayer);
/**
 * The production assembly. Native acceptance passes its own environment `configuration`, and, only for the
 * B2B facts that no owner publishes yet, its own source; the default export keeps that source unavailable.
 */
export const makePromotionApiRuntime = (
  configuration?: ConfigProvider.ConfigProvider,
  basisPartyFacts: PromotionBasisPartyFactPort = unownedBasisPartyFacts,
) =>
  assembleEffectBffRuntime({
    api: promotionApi,
    handlers: GovernedReadLayer.mergeAll(apiHandlersLive, governedReadApiHandlersLive).pipe(
      GovernedReadLayer.provide(
        GatewayAssertionRedemptionDatabaseLive.pipe(
          GovernedReadLayer.provide(PgClient.layerFrom(gatewayAssertionRedemptionPgClient)),
          GovernedReadLayer.provide(Reactivity.layer),
        ),
      ),
      GovernedReadLayer.provide(
        PromotionExternalFactSourceLive.pipe(
          Layer.provide(Layer.succeed(PromotionBasisPartyFactSource, basisPartyFacts)),
        ),
      ),
      GovernedReadLayer.provide(governedApplicationCompositionSourceLive),
      GovernedReadLayer.provide(
        GovernedReadLayer.mergeAll(GovernedDatabaseConfigLive, databaseIdentitiesLive, nodeCryptoLayer),
      ),
      GovernedReadLayer.provide(configuration === undefined ? Layer.empty : ConfigProvider.layer(configuration)),
      GovernedReadLayer.provide(runtimeObservabilityLive),
      GovernedReadLayer.orDie,
    ),
    transport: requestTelemetryMiddleware.pipe(Layer.provideMerge(runtimeObservabilityLive)),
  });

const apiRuntime = makePromotionApiRuntime();

export default apiRuntime;
