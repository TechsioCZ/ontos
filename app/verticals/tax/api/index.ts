import { requestTelemetryMiddleware } from '@app/core-runtime/observability/request-telemetry';
import { makeTelemetryLive } from '@app/core-runtime/observability/telemetry';
import { PgClient } from '@effect/sql-pg';
import { Reactivity } from 'effect/reactivity';
import {
  OwnerActionApprovalSchemaErrorLive,
  makeOwnerActionApproveHandler,
  makeOwnerActionInspectHandler,
} from '@app/core-runtime/access/approvals/owner-http';
import { makeOwnerActionApprovalsLive } from '@app/core-runtime/access/approvals/owner-runtime';
import { ModuleCallRouteLive } from '@app/shared-contracts/server/sdk-module-call-route';
import { taxRegistration } from '../vertical.registration.ts';
import { CoreSearchStaffWritersLive } from '@app/core-runtime/search/structured/persistence-write';
import { taxRuleStaffIndexUnit } from '../src/search/tax-rule.staff-index.ts';
import { TaxRuleStaffFirstBuildLive } from '../src/services/tax-rule-staff-index.service.ts';
import { taxStaffSearchDeployment } from '../src/staff-search.registrations.ts';
import { RequestSchemaProblemLive } from '@app/shared-contracts/server/http-error-seam';
import {
  defineDatabaseIdentityEnrollment,
  makeDatabaseIdentityEnrollmentLive,
  ContextAccessLive,
  CoreDatabasePool,
  DATABASE_POOLS,
  CorePersistenceLive,
  DatabaseConfigLive,
  makeReadRuntimeLive,
  TenantModuleStateServiceLive,
  makeActionRuntimeLive,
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
import { microVerticalOperationAttributes } from '@app/shared-contracts';
import { layer as nodeCryptoLayer } from '@effect/platform-node/NodeCrypto';
import { assembleEffectBffRuntime } from '@modern-js/bff-effect/assembly';
import { Effect, HttpApiBuilder, Layer } from '@modern-js/bff-effect/effect-edge';
import type { EffectBffDefinition, EffectBffRuntime } from '@modern-js/bff-effect/effect-edge';
import { Layer as GovernedReadLayer, Logger, References, Tracer } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { taxApi, taxOperationContexts } from '../shared/api.ts';
import { ultramodernApiMarker, ultramodernDeliveryUnit } from '../shared/ultramodern-build.ts';
// <generated-governed-http-handler-support-imports>
import {
  ActionPrincipalVerifierLive as GovernedActionPrincipalVerifierLive,
  authenticateOperationPrincipal as authenticateOwnerApprovalPrincipal,
} from './auth/action-principal.ts';
import {
  GatewayAssertionRedemptionLive as GovernedGatewayAssertionRedemptionLive,
  GatewayAssertionRedemptionDatabaseLive,
  gatewayAssertionRedemptionPgClient,
} from './auth/gateway-assertion-redemption.ts';
// </generated-governed-http-handler-support-imports>

// <generated-governed-http-handler-imports>
import { admitPurchaseCandidateReadApiLive } from './admit-purchase-candidate-read-server.ts';
import { applicableTaxRuleSetReadApiLive } from './applicable-tax-rule-set-read-server.ts';
import { correctTaxRuleRevisionActionApiLive } from './correct-tax-rule-revision-action-server.ts';
import { createTaxRuleActionApiLive } from './create-tax-rule-action-server.ts';
import { createTaxRuleRevisionActionApiLive } from './create-tax-rule-revision-action-server.ts';
import { declareBuyerVatStatusActionApiLive } from './declare-buyer-vat-status-action-server.ts';
import { declareSellerVatRegimeActionApiLive } from './declare-seller-vat-regime-action-server.ts';
import { endTaxRuleRevisionActionApiLive } from './end-tax-rule-revision-action-server.ts';
import { finalizeOrderTaxActionApiLive } from './finalize-order-tax-action-server.ts';
import { finalOrderTaxReadApiLive } from './final-order-tax-read-server.ts';
import { importBuyerVatStatusActionApiLive } from './import-buyer-vat-status-action-server.ts';
import { importSellerVatRegimeDeclarationsActionApiLive } from './import-seller-vat-regime-declarations-action-server.ts';
import { listTaxRulesReadApiLive } from './list-tax-rules-read-server.ts';
import { publicGrossPriceReadApiLive } from './public-gross-price-read-server.ts';
import { purchasePurposeGrossBasisReadApiLive } from './purchase-purpose-gross-basis-read-server.ts';
import { purchasePurposeGrossBasisVerificationReadApiLive } from './purchase-purpose-gross-basis-verification-read-server.ts';
import { purchasePurposeTaxReadApiLive } from './purchase-purpose-tax-read-server.ts';
import { purchasePurposeTaxVerificationReadApiLive } from './purchase-purpose-tax-verification-read-server.ts';
import { sellerVatRegimeAtInstantReadApiLive } from './seller-vat-regime-at-instant-read-server.ts';
import { sellerVatRegimeHistoryReadApiLive } from './seller-vat-regime-history-read-server.ts';
import { taxCorrectionPreviewReadApiLive } from './tax-correction-preview-read-server.ts';
import { taxEvaluationReadApiLive } from './tax-evaluation-read-server.ts';
import { taxMaterialityComparisonReadApiLive } from './tax-materiality-comparison-read-server.ts';
import { taxPrivacyOwnerCoverageReadApiLive } from './tax-privacy-owner-coverage-read-server.ts';
import { taxRuleHistoryReadApiLive } from './tax-rule-history-read-server.ts';
import { vatChangeRightsReadApiLive } from './vat-change-rights-read-server.ts';
// </generated-governed-http-handler-imports>

const databaseIdentitiesLive = makeDatabaseIdentityEnrollmentLive(defineDatabaseIdentityEnrollment([]));

/** This host's Core pool, stated once: every Core persistence layer of the host opens it. */
const corePersistenceLive = CorePersistenceLive.pipe(
  Layer.provide(Layer.succeed(CoreDatabasePool, DATABASE_POOLS.ownerRequest)),
);

const taxReadinessLayer = HttpApiBuilder.group(taxApi, 'foundation', (handlers) =>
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
      Effect.withSpan('ultramodern.api.tax.readiness', {
        attributes: microVerticalOperationAttributes(taxOperationContexts.readiness),
        kind: 'server',
      }),
    ),
  ),
);

const localObservabilityLive = Layer.mergeAll(
  Logger.layer([Logger.defaultLogger, Logger.tracerLogger]),
  Layer.effect(Tracer.Tracer, Tracer.Tracer),
  Layer.succeed(References.MinimumLogLevel, 'Info'),
);
const runtimeObservabilityLive = makeTelemetryLive(ultramodernApiMarker.appId).pipe(
  Layer.provideMerge(localObservabilityLive),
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
const readRuntimeDependenciesLive = Layer.mergeAll(
  corePersistenceLive,
  ContextAccessLive,
  moduleEntrypointGatewayLive,
  operationalScopeResolverLive,
  accessEnforcementLive,
);
const compositionHttpClientLive = FetchHttpClient.layer.pipe(
  Layer.provide(Layer.succeed(FetchHttpClient.RequestInit, { cache: 'no-store', redirect: 'manual' })),
);
const compositionSourceLive = ActiveApplicationCompositionSourceLive.pipe(Layer.provide(compositionHttpClientLive));
const activeApplicationCompositionLive = ActiveApplicationCompositionConfigLive.pipe(
  Layer.provide(compositionSourceLive),
);
const readRuntimeLive = makeReadRuntimeLive(ultramodernDeliveryUnit, taxRegistration).pipe(
  Layer.provide(readRuntimeDependenciesLive),
  Layer.provide(DatabaseConfigLive),
  Layer.provide(activeApplicationCompositionLive),
  Layer.provide(ModuleCallRouteLive.pipe(Layer.provide(Layer.mergeAll(nodeCryptoLayer, compositionHttpClientLive)))),
);

/** Read runtime bound by generated governed HTTP handlers mounted in the slot below. */
export const governedReadRuntimeLive = readRuntimeLive;
const ownerActionApprovalsLive = makeOwnerActionApprovalsLive(ultramodernDeliveryUnit, taxRegistration).pipe(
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
  Layer.provide(DatabaseConfigLive),
  Layer.provide(databaseIdentitiesLive),
);

const actionRuntimeLive = makeActionRuntimeLive(ultramodernDeliveryUnit, taxRegistration).pipe(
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
  Layer.provide(DatabaseConfigLive),
  Layer.provide(databaseIdentitiesLive),
);
/** Action runtime bound by generated governed Action HTTP handlers mounted in the slot below. */
export const governedActionRuntimeLive = actionRuntimeLive;

/** The database of the gateway assertion redemption ledger the generated support layer redeems on. */
const gatewayAssertionRedemptionDatabaseLive = GatewayAssertionRedemptionDatabaseLive.pipe(
  Layer.provide(PgClient.layerFrom(gatewayAssertionRedemptionPgClient)),
  Layer.provide(Layer.mergeAll(DatabaseConfigLive, Reactivity.layer)),
);

/**
 * Tax's OntOS Search staff writers: its Tax Rule Actions write the Tax Rule entries in their own transactions, and the
 * first build fills the unit Core provisioned, each as Tax's own writer only.
 */
const taxStaffWritersLive = CoreSearchStaffWritersLive({
  registrations: taxStaffSearchDeployment,
  writerModuleKey: taxRuleStaffIndexUnit.writerModuleKey,
});

/** The first build of the Tax Rule staff unit for every Tenant Core provisioned it in. */
const taxStaffFirstBuildLive = TaxRuleStaffFirstBuildLive.pipe(
  Layer.provide(Layer.mergeAll(corePersistenceLive, taxStaffWritersLive)),
  Layer.provide(DatabaseConfigLive),
);

export const governedReadApiHandlersLive = GovernedReadLayer.mergeAll(
  taxReadinessLayer,
  HttpApiBuilder.group(taxApi, 'ownerActionApprovals', (handlers) =>
    handlers
      .handle('approve', makeOwnerActionApproveHandler(authenticateOwnerApprovalPrincipal))
      .handle('inspect', makeOwnerActionInspectHandler(authenticateOwnerApprovalPrincipal)),
  ).pipe(
    GovernedReadLayer.provide(OwnerActionApprovalSchemaErrorLive),
    GovernedReadLayer.provide(governedActionRuntimeLive),
  ),
  // <generated-governed-http-handler-layers>
  admitPurchaseCandidateReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  applicableTaxRuleSetReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  correctTaxRuleRevisionActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  createTaxRuleActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  createTaxRuleRevisionActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  declareBuyerVatStatusActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  declareSellerVatRegimeActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  endTaxRuleRevisionActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  finalizeOrderTaxActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  finalOrderTaxReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  importBuyerVatStatusActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  importSellerVatRegimeDeclarationsActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
  listTaxRulesReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  publicGrossPriceReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  purchasePurposeGrossBasisReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  purchasePurposeGrossBasisVerificationReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  purchasePurposeTaxReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  purchasePurposeTaxVerificationReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  sellerVatRegimeAtInstantReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  sellerVatRegimeHistoryReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  taxCorrectionPreviewReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  taxEvaluationReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  taxMaterialityComparisonReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  taxPrivacyOwnerCoverageReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  taxRuleHistoryReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  vatChangeRightsReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
  // </generated-governed-http-handler-layers>
).pipe(
  // <generated-governed-http-handler-support-layers>
  GovernedReadLayer.provide(
    GovernedReadLayer.mergeAll(GovernedActionPrincipalVerifierLive, GovernedGatewayAssertionRedemptionLive),
  ),
  // </generated-governed-http-handler-support-layers>
  Layer.provide(gatewayAssertionRedemptionDatabaseLive),
  Layer.provide(taxStaffWritersLive),
  // The first build of the staff unit runs for the lifetime of the handler layer; it serves no route.
  Layer.provide(taxStaffFirstBuildLive),
  Layer.provide(compositionSourceLive),
  // ReadRuntime keeps its admission gate private: the VAT change rights read decides the reader's rights on Tax's own
  // Actions with the owner's gate (as Market administration answers `canAdminister`).
  Layer.provide(accessEnforcementLive),
  Layer.provide(Layer.mergeAll(RequestSchemaProblemLive, nodeCryptoLayer, databaseIdentitiesLive)),
);
const resolvedApiHandlersLive = governedReadApiHandlersLive.pipe(Layer.provide(runtimeObservabilityLive), Layer.orDie);

export const makeTaxApiRuntime = (): EffectBffDefinition<typeof taxApi> & EffectBffRuntime<typeof taxApi> =>
  assembleEffectBffRuntime({
    api: taxApi,
    handlers: resolvedApiHandlersLive,
    transport: requestTelemetryMiddleware.pipe(Layer.provideMerge(runtimeObservabilityLive)),
  });

const apiRuntime: EffectBffDefinition<typeof taxApi> & EffectBffRuntime<typeof taxApi> = makeTaxApiRuntime();

export default apiRuntime;
