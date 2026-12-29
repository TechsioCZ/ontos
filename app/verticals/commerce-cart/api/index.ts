import { requestTelemetryMiddleware } from '@app/core-runtime/observability/request-telemetry';
import { makeTelemetryLive } from '@app/core-runtime/observability/telemetry';
import {
  OwnerActionApprovalSchemaErrorLive,
  makeOwnerActionApproveHandler,
  makeOwnerActionInspectHandler,
} from '@app/core-runtime/access/approvals/owner-http';
import { makeOwnerActionApprovalsLive } from '@app/core-runtime/access/approvals/owner-runtime';
import { ModuleCallRouteLive } from '@app/shared-contracts/server/sdk-module-call-route';
import { commerceCartRegistration } from '../vertical.registration.ts';
import { RequestSchemaProblemLive } from '@app/shared-contracts/server/http-error-seam';
import { assembleEffectBffRuntime } from '@modern-js/bff-effect/assembly';
import { Effect, HttpApiBuilder } from '@modern-js/bff-effect/effect-edge';
import type { EffectBffDefinition, EffectBffRuntime } from '@modern-js/bff-effect/effect-edge';

import { commerceCartApi, commerceCartOperationContexts } from '../shared/api.ts';
import type { OperationContext } from '../shared/api.ts';
import {
  ultramodernApiMarker,
  ultramodernDeliveryUnit as governedActionDeliveryUnit,
} from '../shared/ultramodern-build.ts';

import {
  defineDatabaseIdentityEnrollment,
  makeDatabaseIdentityEnrollmentLive,
  ActionCommitLookupLive as GovernedActionCommitLookupLive,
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
import { CartOwnerAuthorizationOverlayLive } from '../src/policies/cart-owner-authorization-overlay-live.ts';

import { Layer as GovernedReadLayer, Logger, References, Tracer } from 'effect';
import { FetchHttpClient as GovernedFetchHttpClient } from 'effect/http';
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
import { addCartItemActionApiLive } from './add-cart-item-action-server.ts';
import { cartChangeCommitReadApiLive } from './cart-change-commit-read-server.ts';
import { cartDeliveryBasisReadApiLive } from './cart-delivery-basis-read-server.ts';
import { cartDiagnosticsReadApiLive } from './cart-diagnostics-read-server.ts';
import { changeCartChoiceActionApiLive } from './change-cart-choice-action-server.ts';
import { changeCartItemActionApiLive } from './change-cart-item-action-server.ts';
import { checkoutActionApiLive } from './checkout-action-server.ts';
import { checkoutEntryReadApiLive } from './checkout-entry-read-server.ts';
import { closeCartDraftActionApiLive } from './close-cart-draft-action-server.ts';
import { confirmCartPriceTermsActionApiLive } from './confirm-cart-price-terms-action-server.ts';
import { createCartDraftActionApiLive } from './create-cart-draft-action-server.ts';
import { currentCartReadApiLive } from './current-cart-read-server.ts';
import { deliveryOfferSourceReadApiLive } from './delivery-offer-source-read-server.ts';
import { directSubmissionReadApiLive } from './direct-submission-read-server.ts';
import { finalCandidateOutputReadApiLive } from './final-candidate-output-read-server.ts';
import { finalCartCandidateReadApiLive } from './final-cart-candidate-read-server.ts';
import { finalizeCartCandidateActionApiLive } from './finalize-cart-candidate-action-server.ts';
import { initializePopulationAuthorityActionApiLive } from './initialize-population-authority-action-server.ts';
import { marketAffectedUseReadApiLive } from './market-affected-use-read-server.ts';
import { openSelectionImpactBasisReadApiLive } from './open-selection-impact-basis-read-server.ts';
import { openSelectionPopulationReadApiLive } from './open-selection-population-read-server.ts';
import { openSelectionPopulationV2ReadApiLive } from './open-selection-population-v2-read-server.ts';
import { orderCommitmentContextReadApiLive } from './order-commitment-context-read-server.ts';
import { preapprovalCartObservationReadApiLive } from './preapproval-cart-observation-read-server.ts';
import { removeCartItemActionApiLive } from './remove-cart-item-action-server.ts';
import { repeatOrderIntoCartActionApiLive } from './repeat-order-into-cart-action-server.ts';
import { restoreCartReadApiLive } from './restore-cart-read-server.ts';
import { reviseCartDraftActionApiLive } from './revise-cart-draft-action-server.ts';
import { sweepInactiveCartsActionApiLive } from './sweep-inactive-carts-action-server.ts';
import { transferGuestCartActionApiLive } from './transfer-guest-cart-action-server.ts';
import { verifyPurchaseCandidateReadApiLive } from './verify-purchase-candidate-read-server.ts';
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
  CartOwnerAuthorizationOverlayLive,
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
/** Reads the caller's own invocation for the `cart-change-commit` Read (#1973); it needs persistence only. */
const governedActionCommitLookupLive = GovernedActionCommitLookupLive.pipe(
  GovernedReadLayer.provide(GovernedReadLayer.mergeAll(governedCorePersistenceLive, GovernedActionRepositoryLive)),
  GovernedReadLayer.provide(nodeCryptoLayer),
  GovernedReadLayer.provide(GovernedDatabaseConfigLive),
);
const governedReadRuntimeLive = GovernedMakeReadRuntimeLive(governedActionDeliveryUnit, commerceCartRegistration).pipe(
  GovernedReadLayer.provide(governedReadRuntimeDependenciesLive),
  GovernedReadLayer.provide(activeApplicationCompositionLive),
  GovernedReadLayer.provide(
    ModuleCallRouteLive.pipe(
      GovernedReadLayer.provide(GovernedReadLayer.mergeAll(nodeCryptoLayer, moduleCallHttpClientLive)),
    ),
  ),
  GovernedReadLayer.provideMerge(governedActionCommitLookupLive),
);

const ownerActionApprovalsLive = makeOwnerActionApprovalsLive(
  governedActionDeliveryUnit,
  commerceCartRegistration,
).pipe(
  GovernedReadLayer.provide(
    GovernedReadLayer.mergeAll(
      governedReadRuntimeDependenciesLive,
      governedModuleStateGateLive,
      GovernedActionRepositoryLive,
      GovernedActionPermissionLive,
      activeApplicationCompositionLive,
      accessEnforcementLive,
    ),
  ),
);

const governedActionRuntimeLive = GovernedMakeActionRuntimeLive(
  governedActionDeliveryUnit,
  commerceCartRegistration,
).pipe(
  GovernedReadLayer.provideMerge(ownerActionApprovalsLive),
  GovernedReadLayer.provide(
    GovernedReadLayer.mergeAll(
      governedReadRuntimeDependenciesLive,
      governedModuleStateGateLive,
      GovernedActionRepositoryLive,
      GovernedActionPermissionLive,
      activeApplicationCompositionLive,
      accessEnforcementLive,
    ),
  ),
);

const cartGatewayAssertionRedemptionDatabaseLive = GatewayAssertionRedemptionDatabaseLive.pipe(
  GovernedReadLayer.provide(PgClient.layerFrom(gatewayAssertionRedemptionPgClient)),
  GovernedReadLayer.provide(Reactivity.layer),
);

export const governedReadApiHandlersLive = GovernedReadLayer.mergeAll(
  HttpApiBuilder.group(commerceCartApi, 'ownerActionApprovals', (handlers) =>
    handlers
      .handle('approve', makeOwnerActionApproveHandler(authenticateOwnerApprovalPrincipal))
      .handle('inspect', makeOwnerActionInspectHandler(authenticateOwnerApprovalPrincipal)),
  ).pipe(
    GovernedReadLayer.provide(OwnerActionApprovalSchemaErrorLive),
    GovernedReadLayer.provide(governedActionRuntimeLive),
  ),
  // <generated-governed-http-handler-layers>
  addCartItemActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  cartChangeCommitReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  cartDeliveryBasisReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  cartDiagnosticsReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  changeCartChoiceActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  changeCartItemActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  checkoutActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  checkoutEntryReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  closeCartDraftActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  confirmCartPriceTermsActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  createCartDraftActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  currentCartReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  deliveryOfferSourceReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  directSubmissionReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  finalCandidateOutputReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  finalCartCandidateReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  finalizeCartCandidateActionApiLive.pipe(
    GovernedReadLayer.provide(governedActionRuntimeLive),
    GovernedReadLayer.provide(
      GovernedFetchHttpClient.layer.pipe(
        GovernedReadLayer.provide(
          GovernedReadLayer.succeed(GovernedFetchHttpClient.RequestInit, { cache: 'no-store', redirect: 'manual' }),
        ),
      ),
    ),
  ),
  initializePopulationAuthorityActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  marketAffectedUseReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  openSelectionImpactBasisReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  openSelectionPopulationReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  openSelectionPopulationV2ReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  orderCommitmentContextReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  preapprovalCartObservationReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  removeCartItemActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  repeatOrderIntoCartActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  restoreCartReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  reviseCartDraftActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  sweepInactiveCartsActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  transferGuestCartActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  verifyPurchaseCandidateReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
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
  GovernedReadLayer.provide(cartGatewayAssertionRedemptionDatabaseLive),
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

const commerceCartReadinessLayer = HttpApiBuilder.group(commerceCartApi, 'foundation', (handlers) =>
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
      Effect.withSpan('ultramodern.api.commerceCart.readiness', {
        attributes: operationAttributes(commerceCartOperationContexts.readiness),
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

const apiHandlersLive = commerceCartReadinessLayer;
export const makeCommerceCartApiRuntime = (): EffectBffDefinition<typeof commerceCartApi> &
  EffectBffRuntime<typeof commerceCartApi> =>
  assembleEffectBffRuntime({
    api: commerceCartApi,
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
const apiRuntime: EffectBffDefinition<typeof commerceCartApi> & EffectBffRuntime<typeof commerceCartApi> =
  makeCommerceCartApiRuntime();

export default apiRuntime;
