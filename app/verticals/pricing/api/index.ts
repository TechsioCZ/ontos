import { requestTelemetryMiddleware } from '@app/core-runtime/observability/request-telemetry';
import { makeTelemetryLive } from '@app/core-runtime/observability/telemetry';
import {
  OwnerActionApprovalSchemaErrorLive,
  makeOwnerActionApproveHandler,
  makeOwnerActionInspectHandler,
} from '@app/core-runtime/access/approvals/owner-http';
import { makeOwnerActionApprovalsLive } from '@app/core-runtime/access/approvals/owner-runtime';
import { ModuleCallRouteLive } from '@app/shared-contracts/server/sdk-module-call-route';
import { pricingRegistration } from '../vertical.registration.ts';
import { redactingRuntimeLoggers } from '@app/core-runtime/observability/runtime-loggers';
import { ActiveApplicationCompositionConfigLive } from '@app/core-runtime/modules/active-application-composition';
import { ActiveApplicationCompositionSourceLive } from '@app/core-runtime/modules/active-application-composition-source';
import { RequestSchemaProblemLive } from '@app/shared-contracts/server/http-error-seam';
import {
  ActionAuthorizationPreflightDatabaseLive,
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
import { layer as nodeCryptoLayer } from '@effect/platform-node/NodeCrypto';
import { assembleEffectBffRuntime } from '@modern-js/bff-effect/assembly';
import type { EffectBffRuntimeAssembly } from '@modern-js/bff-effect/assembly';
import { Effect, HttpApiBuilder, Layer } from '@modern-js/bff-effect/effect-edge';
import type { EffectBffDefinition, EffectBffRuntime, HttpRouter } from '@modern-js/bff-effect/effect-edge';
import { PgClient } from '@effect/sql-pg';
import { Layer as GovernedReadLayer, Logger, References, Tracer } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { SecureRandom } from 'effect/crypto';
import { FetchHttpClient } from 'effect/http';
import { pricingApi, pricingOperationContexts } from '../shared/api.ts';
import { ultramodernApiMarker, ultramodernDeliveryUnit } from '../shared/ultramodern-build.ts';
import { pricingCurrentDecisionOwnerFinalFenceGatewaysLive } from '../src/integrations/current-pricing-decision-owner-final-fence.ts';
import { pricingOrdinaryCurrentPublicationLive } from '../src/integrations/material-evidence-owner-final-fence.ts';
import {
  captureFreshCurrentAuthorityInstallation,
  manageQuotationFreshCurrentAuthorityLive,
} from '../src/actions/manage-quotation.action.ts';
import { currentPricingDecisionEvaluationFactoryLive } from '../src/services/current-pricing-decision-evaluation.service.ts';
import { ExternalPriceInputBoundaryFactoryLive } from '../src/services/external-price-input-boundary.service.ts';
import { PriceItemSavepointsLive } from '../src/services/price-item-savepoints.service.ts';
import { pricingCommitmentConfirmationVerificationFactoryLive } from '../src/services/commitment-confirmation-verification.service.ts';
import { pricingQuotationRevalidationFactoryLive } from '../src/services/quotation-revalidation.service.ts';
import { pricingQuotationBackedConfirmationIssuanceFactoryLive } from '../src/services/quotation-backed-confirmation-issuance.service.ts';
import { pricingCommitmentConfirmationRenewalFactoryLive } from '../src/services/commitment-confirmation-renewal.service.ts';
import {
  PricingCommitmentConfirmationCurrentAuthority,
  pricingCommitmentConfirmationProductionLive,
} from '../src/integrations/commitment-confirmation-production.ts';
import { PricingExternalOwnerEvidenceValidation } from '../src/services/external-owner-evidence-validation.service.ts';
import {
  commitmentCurrentResolverForScope,
  issueProductionCurrent,
} from '../src/integrations/commitment-confirmation-current-authority.ts';
import { pricingFinalizationCustomerContextGatewayIssuerLive } from '../src/integrations/order-finalization-owner-gateways.ts';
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
import { catalogPagePricesReadApiLive } from './catalog-page-prices-read-server.ts';
import { admitPurchaseCandidateReadApiLive } from './admit-purchase-candidate-read-server.ts';
import { commercialFeeDefinitionReadApiLive } from './commercial-fee-definition-read-server.ts';
import { commercialFeeResultLookupReadApiLive } from './commercial-fee-result-lookup-read-server.ts';
import { commercialFeeScheduleReadApiLive } from './commercial-fee-schedule-read-server.ts';
import { commitmentConfirmationVerificationReadApiLive } from './commitment-confirmation-verification-read-server.ts';
import { contractualDiscountResultLookupReadApiLive } from './contractual-discount-result-lookup-read-server.ts';
import { currencySupportResultLookupReadApiLive } from './currency-support-result-lookup-read-server.ts';
import { currentPricesByIdentityReadApiLive } from './current-prices-by-identity-read-server.ts';
import { currentPricingAlternativesReadApiLive } from './current-pricing-alternatives-read-server.ts';
import { currentPricingDecisionReadApiLive } from './current-pricing-decision-read-server.ts';
import { currentSupportedCurrenciesReadApiLive } from './current-supported-currencies-read-server.ts';
import { defineCommercialFeeActionApiLive } from './define-commercial-fee-action-server.ts';
import { definePriceActionApiLive } from './define-price-action-server.ts';
import { definePricesBulkActionApiLive } from './define-prices-bulk-action-server.ts';
import { exactPriceResolutionReadApiLive } from './exact-price-resolution-read-server.ts';
import { grantExternalPriceSourceAuthorityActionApiLive } from './grant-external-price-source-authority-action-server.ts';
import { manageCommitmentConfirmationActionApiLive } from './manage-commitment-confirmation-action-server.ts';
import { manageContractualDiscountActionApiLive } from './manage-contractual-discount-action-server.ts';
import { manageExternalPriceSourcePolicyActionApiLive } from './manage-external-price-source-policy-action-server.ts';
import { managePriceReductionActionApiLive } from './manage-price-reduction-action-server.ts';
import { manageProductCommercialFeesBulkActionApiLive } from './manage-product-commercial-fees-bulk-action-server.ts';
import { manageProductPricesBulkActionApiLive } from './manage-product-prices-bulk-action-server.ts';
import { manageQuantityTierActionApiLive } from './manage-quantity-tier-action-server.ts';
import { manageQuotationActionApiLive } from './manage-quotation-action-server.ts';
import { manageZeroFloorAuthorizationActionApiLive } from './manage-zero-floor-authorization-action-server.ts';
import { externalPriceSourceScopesReadApiLive } from './external-price-source-scopes-read-server.ts';
import { priceDefinitionReadApiLive } from './price-definition-read-server.ts';
import { priceGroupSourcePricesReadApiLive } from './price-group-source-prices-read-server.ts';
import { priceResultLookupReadApiLive } from './price-result-lookup-read-server.ts';
import { priceScheduleReadApiLive } from './price-schedule-read-server.ts';
import { priceSourceResultLookupReadApiLive } from './price-source-result-lookup-read-server.ts';
import { publicOfferPriceReadApiLive } from './public-offer-price-read-server.ts';
import { purchasePurposePricingReadApiLive } from './purchase-purpose-pricing-read-server.ts';
import { purchasePurposePricingVerificationReadApiLive } from './purchase-purpose-pricing-verification-read-server.ts';
import { quantityTierResultLookupReadApiLive } from './quantity-tier-result-lookup-read-server.ts';
import { quotationResultLookupReadApiLive } from './quotation-result-lookup-read-server.ts';
import { quotationVerificationReadApiLive } from './quotation-verification-read-server.ts';
import { reviseCommercialFeeActionApiLive } from './revise-commercial-fee-action-server.ts';
import { revisePriceActionApiLive } from './revise-price-action-server.ts';
import { setSupportedCurrenciesActionApiLive } from './set-supported-currencies-action-server.ts';
import { zeroFloorAuthorizationResultLookupReadApiLive } from './zero-floor-authorization-result-lookup-read-server.ts';
// </generated-governed-http-handler-imports>

const databaseIdentitiesLive = makeDatabaseIdentityEnrollmentLive(defineDatabaseIdentityEnrollment([]));
/** This host's Core pool, stated once: every Core persistence layer of the host opens it. */
const corePersistenceLive = CorePersistenceLive.pipe(
  Layer.provide(Layer.succeed(CoreDatabasePool, DATABASE_POOLS.ownerRequest)),
);

const pricingReadinessLayer = HttpApiBuilder.group(pricingApi, 'foundation', (handlers) =>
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
      Effect.withSpan('ultramodern.api.pricing.readiness', {
        attributes: microVerticalOperationAttributes(pricingOperationContexts.readiness),
        kind: 'server',
      }),
    ),
  ),
);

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
  Layer.provide(databaseIdentitiesLive),
  Layer.provide(nodeCryptoLayer),
);
const operationalScopeResolverLive = OperationalScopeResolverLive.pipe(
  Layer.provide(Layer.mergeAll(corePersistenceLive, ContextAccessLive, accessEnforcementLive)),
);
const moduleEntrypointGatewayLive = ModuleEntrypointGatewayLive.pipe(Layer.provide(moduleStateGateLive));
const ownerActionApprovalsLive = makeOwnerActionApprovalsLive(ultramodernDeliveryUnit, pricingRegistration).pipe(
  Layer.provide(
    Layer.mergeAll(
      corePersistenceLive,
      activeApplicationCompositionLive,
      ActionRepositoryLive,
      ActionPermissionLive,
      ContextAccessLive,
      moduleStateGateLive,
      moduleEntrypointGatewayLive,
      operationalScopeResolverLive,
      accessEnforcementLive,
    ),
  ),
  Layer.provide(DatabaseConfigLive),
  // Scoped owner factories execute after receiving; their Crypto requirement must stay visible in the runtime context.
  Layer.provideMerge(nodeCryptoLayer),
);

const pricingActionRuntimeLive = makeActionRuntimeLive(ultramodernDeliveryUnit, pricingRegistration).pipe(
  Layer.provideMerge(ownerActionApprovalsLive),
  Layer.provide(
    Layer.mergeAll(
      corePersistenceLive,
      activeApplicationCompositionLive,
      ActionRepositoryLive,
      ActionPermissionLive,
      ContextAccessLive,
      moduleStateGateLive,
      moduleEntrypointGatewayLive,
      operationalScopeResolverLive,
      accessEnforcementLive,
    ),
  ),
  Layer.provide(DatabaseConfigLive),
  // Scoped owner factories execute after receiving; their Crypto requirement must stay visible in the runtime context.
  Layer.provideMerge(nodeCryptoLayer),
);
const pricingCommitmentConfirmationCurrentAuthorityLive = Layer.effect(
  PricingCommitmentConfirmationCurrentAuthority,
  Effect.gen(function* currentAuthority() {
    const installation = yield* captureFreshCurrentAuthorityInstallation;
    const crypto = yield* SecureRandom.SecureRandom;
    const validation = yield* PricingExternalOwnerEvidenceValidation;
    return {
      forScope: (owners) =>
        commitmentCurrentResolverForScope(installation, owners).pipe(
          Effect.provideService(PricingExternalOwnerEvidenceValidation, validation),
          Effect.provideService(SecureRandom.SecureRandom, crypto),
        ),
      issue: (input, ports) => issueProductionCurrent(input).pipe(Effect.provide(ports)),
    };
  }),
);
/** The savepoints of a bulk Action's Prices, on the Core pool its Action runtime holds the transaction on. */
const priceItemSavepointsLive = PriceItemSavepointsLive.pipe(
  Layer.provide(ActionAuthorizationPreflightDatabaseLive),
  Layer.provide(corePersistenceLive),
  Layer.provide(databaseIdentitiesLive),
  Layer.provide(DatabaseConfigLive),
);
/** Production Action composition with server-owned owner-client credential issuers. */
export const productionActionRuntimeLive = pricingActionRuntimeLive.pipe(
  Layer.provideMerge(pricingCommitmentConfirmationProductionLive),
  Layer.provideMerge(
    Layer.mergeAll(
      pricingCommitmentConfirmationVerificationFactoryLive,
      pricingQuotationRevalidationFactoryLive,
      pricingQuotationBackedConfirmationIssuanceFactoryLive,
      pricingCommitmentConfirmationRenewalFactoryLive,
    ),
  ),
  Layer.provideMerge(pricingCommitmentConfirmationCurrentAuthorityLive.pipe(Layer.provide(nodeCryptoLayer))),
  Layer.provideMerge(ExternalPriceInputBoundaryFactoryLive),
  Layer.provideMerge(priceItemSavepointsLive),
  Layer.provideMerge(manageQuotationFreshCurrentAuthorityLive),
  Layer.provideMerge(pricingFinalizationCustomerContextGatewayIssuerLive),
  Layer.provideMerge(currentPricingDecisionEvaluationFactoryLive),
  Layer.provideMerge(pricingOrdinaryCurrentPublicationLive),
  Layer.provideMerge(pricingCurrentDecisionOwnerFinalFenceGatewaysLive),
  Layer.provide(databaseIdentitiesLive),
);
const governedActionRuntimeLive = productionActionRuntimeLive;
const actionPrincipalVerifierLive = GovernedActionPrincipalVerifierLive.pipe(Layer.provide(governedActionRuntimeLive));
const readRuntimeDependenciesLive = Layer.mergeAll(
  corePersistenceLive,
  ContextAccessLive,
  moduleEntrypointGatewayLive,
  operationalScopeResolverLive,
  accessEnforcementLive,
);
const readRuntimeLive = makeReadRuntimeLive(ultramodernDeliveryUnit, pricingRegistration).pipe(
  Layer.provide(readRuntimeDependenciesLive),
  Layer.provide(DatabaseConfigLive),
  Layer.provide(activeApplicationCompositionLive),
  Layer.provide(databaseIdentitiesLive),
  // Scoped owner factories execute after receiving; their Crypto requirement must stay visible in the runtime context.
  Layer.provideMerge(nodeCryptoLayer),
  Layer.provide(ModuleCallRouteLive.pipe(Layer.provide(Layer.mergeAll(nodeCryptoLayer, compositionHttpClientLive)))),
);

const governedReadRuntimeLive = readRuntimeLive;
const pricingGatewayAssertionRedemptionDatabaseLive = GatewayAssertionRedemptionDatabaseLive.pipe(
  Layer.provide(PgClient.layerFrom(gatewayAssertionRedemptionPgClient)),
  Layer.provide(Layer.mergeAll(DatabaseConfigLive, Reactivity.layer)),
);

// Without it the current decision Read cannot ask Customer Context about its subject and answers unavailable.
const currentPricingDecisionCustomerContextIssuerLive = pricingFinalizationCustomerContextGatewayIssuerLive.pipe(
  Layer.provide(nodeCryptoLayer),
);

export const governedReadApiHandlersLive = Layer.mergeAll(
  pricingReadinessLayer,
  HttpApiBuilder.group(pricingApi, 'ownerActionApprovals', (handlers) =>
    handlers
      .handle('approve', makeOwnerActionApproveHandler(authenticateOwnerApprovalPrincipal))
      .handle('inspect', makeOwnerActionInspectHandler(authenticateOwnerApprovalPrincipal)),
  ).pipe(
    GovernedReadLayer.provide(OwnerActionApprovalSchemaErrorLive),
    GovernedReadLayer.provide(governedActionRuntimeLive),
  ),
  // <generated-governed-http-handler-layers>
  catalogPagePricesReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  admitPurchaseCandidateReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  commercialFeeDefinitionReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  commercialFeeResultLookupReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  commercialFeeScheduleReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  commitmentConfirmationVerificationReadApiLive.pipe(
    GovernedReadLayer.provide(governedReadRuntimeLive),
    Layer.provide(pricingCommitmentConfirmationVerificationFactoryLive),
  ),
  contractualDiscountResultLookupReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  currencySupportResultLookupReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  currentPricesByIdentityReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  currentPricingAlternativesReadApiLive.pipe(
    GovernedReadLayer.provide(governedReadRuntimeLive),
    Layer.provide(currentPricingDecisionEvaluationFactoryLive),
    Layer.provide(pricingOrdinaryCurrentPublicationLive),
    Layer.provide(pricingCurrentDecisionOwnerFinalFenceGatewaysLive),
    Layer.provide(currentPricingDecisionCustomerContextIssuerLive),
  ),
  currentPricingDecisionReadApiLive.pipe(
    GovernedReadLayer.provide(governedReadRuntimeLive),
    Layer.provide(currentPricingDecisionEvaluationFactoryLive),
    Layer.provide(pricingOrdinaryCurrentPublicationLive),
    Layer.provide(pricingCurrentDecisionOwnerFinalFenceGatewaysLive),
    Layer.provide(currentPricingDecisionCustomerContextIssuerLive),
  ),
  currentSupportedCurrenciesReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  defineCommercialFeeActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  definePriceActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  definePricesBulkActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  exactPriceResolutionReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  grantExternalPriceSourceAuthorityActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  manageCommitmentConfirmationActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  manageContractualDiscountActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  manageExternalPriceSourcePolicyActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  managePriceReductionActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  manageProductCommercialFeesBulkActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  manageProductPricesBulkActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  manageQuantityTierActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  manageQuotationActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  manageZeroFloorAuthorizationActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  externalPriceSourceScopesReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  priceDefinitionReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  priceGroupSourcePricesReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  priceResultLookupReadApiLive.pipe(
    GovernedReadLayer.provide(governedReadRuntimeLive),
    Layer.provide(governedActionRuntimeLive),
  ),
  priceScheduleReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  priceSourceResultLookupReadApiLive.pipe(
    GovernedReadLayer.provide(governedReadRuntimeLive),
    Layer.provide(governedActionRuntimeLive),
  ),
  publicOfferPriceReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  purchasePurposePricingReadApiLive.pipe(
    GovernedReadLayer.provide(governedReadRuntimeLive),
    Layer.provide(currentPricingDecisionEvaluationFactoryLive),
    Layer.provide(pricingOrdinaryCurrentPublicationLive),
    Layer.provide(pricingCurrentDecisionOwnerFinalFenceGatewaysLive),
    Layer.provide(currentPricingDecisionCustomerContextIssuerLive),
  ),
  purchasePurposePricingVerificationReadApiLive.pipe(
    GovernedReadLayer.provide(governedReadRuntimeLive),
    Layer.provide(currentPricingDecisionEvaluationFactoryLive),
    Layer.provide(pricingOrdinaryCurrentPublicationLive),
    Layer.provide(pricingCurrentDecisionOwnerFinalFenceGatewaysLive),
    Layer.provide(currentPricingDecisionCustomerContextIssuerLive),
  ),
  quantityTierResultLookupReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  quotationResultLookupReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  quotationVerificationReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  reviseCommercialFeeActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  revisePriceActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  setSupportedCurrenciesActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  zeroFloorAuthorizationResultLookupReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  // </generated-governed-http-handler-layers>
).pipe(
  // <generated-governed-http-handler-support-layers>
  GovernedReadLayer.provide(
    GovernedReadLayer.mergeAll(actionPrincipalVerifierLive, GovernedGatewayAssertionRedemptionLive),
  ),
  GovernedReadLayer.provide(
    GovernedReadLayer.mergeAll(GovernedActionPrincipalVerifierLive, GovernedGatewayAssertionRedemptionLive),
  ),
  // </generated-governed-http-handler-support-layers>
  GovernedReadLayer.provide(pricingGatewayAssertionRedemptionDatabaseLive),
  GovernedReadLayer.provide(activeApplicationCompositionLive),
  Layer.provide(compositionSourceLive),
);
type PricingApiGroups = (typeof pricingApi.groups)[keyof typeof pricingApi.groups];
// Crypto is provided once, below, by nodeCryptoLayer; it is not a requirement of the handler runtime.
type PricingHandlerRequirements =
  | Exclude<
      typeof governedReadApiHandlersLive extends Layer.Layer<infer _Services, infer _Error, infer Requirements>
        ? Requirements
        : never,
      SecureRandom.SecureRandom
    >
  | HttpRouter.HttpRouter;
const resolvedApiHandlersLive: EffectBffRuntimeAssembly<
  'PricingApi',
  PricingApiGroups,
  PricingHandlerRequirements
>['handlers'] = governedReadApiHandlersLive.pipe(
  Layer.provide(Layer.mergeAll(RequestSchemaProblemLive, nodeCryptoLayer)),
  Layer.provide(runtimeObservabilityLive),
  Layer.orDie,
);

export const makePricingApiRuntime = (): EffectBffDefinition<typeof pricingApi> & EffectBffRuntime<typeof pricingApi> =>
  assembleEffectBffRuntime({
    api: pricingApi,
    handlers: resolvedApiHandlersLive,
    transport: requestTelemetryMiddleware.pipe(Layer.provideMerge(runtimeObservabilityLive)),
  });

const apiRuntime: EffectBffDefinition<typeof pricingApi> & EffectBffRuntime<typeof pricingApi> =
  makePricingApiRuntime();

export default apiRuntime;
