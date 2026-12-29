import { requestTelemetryMiddleware } from '@app/core-runtime/observability/request-telemetry';
import { makeTelemetryLive } from '@app/core-runtime/observability/telemetry';
import { PgClient } from '@effect/sql-pg';
import type { OwnerActionApprovals } from '@app/core-runtime/access/approvals/owner-runtime';
import { makeOwnerActionApprovalsLive } from '@app/core-runtime/access/approvals/owner-runtime';
import {
  OwnerActionApprovalSchemaErrorLive,
  makeOwnerActionApproveHandler,
  makeOwnerActionInspectHandler,
} from '@app/core-runtime/access/approvals/owner-http';
import { ModuleCallRouteLive } from '@app/shared-contracts/server/sdk-module-call-route';
import { assortmentRegistration } from '../vertical.registration.ts';
import { RequestSchemaProblemLive } from '@app/shared-contracts/server/http-error-seam';
import { redactingRuntimeLoggers } from '@app/core-runtime/observability/runtime-loggers';
import {
  defineDatabaseIdentityEnrollment,
  makeDatabaseIdentityEnrollmentLive,
  ActionAuthorizationPreflightDatabaseLive,
  makeActionRuntimeLive,
  ContextAccessLive,
  CoreDatabasePool,
  DATABASE_POOLS,
  CorePersistenceLive,
  ASSORTMENT_REQUEST_IDENTITY,
  makeDatabaseConfigLive,
  makeReadRuntimeLive,
  TenantModuleStateServiceLive,
} from '@app/core-runtime';
import type { ActionRuntime, GatewayAssertionRedemptionService, ReadRuntime } from '@app/core-runtime';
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
import { Effect, HttpApiBuilder, Layer } from '@modern-js/bff-effect/effect-edge';
import type { EffectBffDefinition, EffectBffRuntime } from '@modern-js/bff-effect/effect-edge';
import { Layer as GovernedReadLayer, References, Result, Schema, Tracer, Logger } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { FetchHttpClient, HttpClient } from 'effect/http';
import { Reactivity } from 'effect/reactivity';

import { assortmentApi, assortmentMarkerSchema, assortmentOperationContexts } from '../shared/api.ts';
import type { OperationContext } from '../shared/api.ts';
import { ultramodernApiMarker, ultramodernDeliveryUnit } from '../shared/ultramodern-build.ts';
import {
  proveProposedProductCurrent,
  proveProposedBindingScope,
  proveProposedCounterpartyCurrent,
} from '../src/adapters/assortment-proposed-owner-currentness.ts';
import { checkAssortmentFixtureOwnerCurrentness } from '../src/adapters/assortment-fixture-owner-currentness.ts';
import {
  AssortmentFixtureOwnerCurrentness,
  assortmentOwnerAuthorizationOverlayLive,
} from '../src/services/assortment-currentness.ts';
import { AssortmentProposedOwnerCurrentness } from '../src/services/assortment-proposed-owner-currentness.ts';
import { CoreSearchStaffWritersLive } from '@app/core-runtime/search/structured/persistence-write';
import { stableRuleStaffIndexUnit } from '../src/search/stable-rule.staff-index.ts';
import { assortmentStaffSearchDeployment } from '../src/staff-search.registrations.ts';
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
import { applicabilityBindingDetailReadApiLive } from './applicability-binding-detail-read-server.ts';
import { closedAssortmentBoundaryDetailReadApiLive } from './closed-assortment-boundary-detail-read-server.ts';
import { admitPurchaseCandidateReadApiLive } from './admit-purchase-candidate-read-server.ts';
import { configurationReadApiLive } from './configuration-read-server.ts';
import { createApplicabilityBindingActionApiLive } from './create-applicability-binding-action-server.ts';
import { createClosedAssortmentBoundaryActionApiLive } from './create-closed-assortment-boundary-action-server.ts';
import { createRuleActionApiLive } from './create-rule-action-server.ts';
import { createRuleRevisionActionApiLive } from './create-rule-revision-action-server.ts';
import { decideGuestDiscoveryNowReadApiLive } from './decide-guest-discovery-now-read-server.ts';
import { decisionExplanationReadApiLive } from './decision-explanation-read-server.ts';
import { discoveryDisclosureReadApiLive } from './discovery-disclosure-read-server.ts';
import { endApplicabilityBindingActionApiLive } from './end-applicability-binding-action-server.ts';
import { endClosedAssortmentBoundaryActionApiLive } from './end-closed-assortment-boundary-action-server.ts';
import { importSymmyRuleActionApiLive } from './import-symmy-rule-action-server.ts';
import { issueAssortmentCommitmentConfirmationActionApiLive } from './issue-assortment-commitment-confirmation-action-server.ts';
import { issuePurchaseEligibilityReadApiLive } from './issue-purchase-eligibility-read-server.ts';
import { publicationDisclosureReadApiLive } from './publication-disclosure-read-server.ts';
import { purchaseReadApiLive } from './purchase-read-server.ts';
import { replaceApplicabilityBindingActionApiLive } from './replace-applicability-binding-action-server.ts';
import { replaceClosedAssortmentBoundaryActionApiLive } from './replace-closed-assortment-boundary-action-server.ts';
import { retireRuleActionApiLive } from './retire-rule-action-server.ts';
import { ruleRevisionDetailReadApiLive } from './rule-revision-detail-read-server.ts';
import { sealCounterpartyDiscoveryCoverageReadApiLive } from './seal-counterparty-discovery-coverage-read-server.ts';
import { sealGuestDiscoveryCoverageReadApiLive } from './seal-guest-discovery-coverage-read-server.ts';
import { stableRuleDetailReadApiLive } from './stable-rule-detail-read-server.ts';
import { storefrontDefaultsReadApiLive } from './storefront-defaults-read-server.ts';
import { setSourceProductVisibilityActionApiLive } from './set-source-product-visibility-action-server.ts';
import { storefrontProductListingReadApiLive } from './storefront-product-listing-read-server.ts';
import { storefrontProductVisibilityReadApiLive } from './storefront-product-visibility-read-server.ts';
import { storefrontPurchaseEligibilityReadApiLive } from './storefront-purchase-eligibility-read-server.ts';
import { verifyCounterpartyDiscoveryCoverageReadApiLive } from './verify-counterparty-discovery-coverage-read-server.ts';
import { verifyGuestDiscoveryCoverageReadApiLive } from './verify-guest-discovery-coverage-read-server.ts';
import { verifyPurchaseEvidenceReadApiLive } from './verify-purchase-evidence-read-server.ts';
import { visibilityReadApiLive } from './visibility-read-server.ts';
// </generated-governed-http-handler-imports>

const databaseIdentitiesLive = makeDatabaseIdentityEnrollmentLive(defineDatabaseIdentityEnrollment([]));
/** This host's Core pool, stated once: every Core persistence layer of the host opens it. */
const corePersistenceLive = CorePersistenceLive.pipe(
  Layer.provide(Layer.succeed(CoreDatabasePool, DATABASE_POOLS.ownerRequest)),
);

const operationAttributes = (operationContext: OperationContext) => {
  const attributes = {
    'modernjs.operation.id': operationContext.operationId,
    'modernjs.operation.method': operationContext.method,
    'modernjs.operation.route': operationContext.routePath,
    'modernjs.operation.source': operationContext.source,
  };
  return operationContext.traceId === undefined
    ? attributes
    : { ...attributes, 'modernjs.trace.id': operationContext.traceId };
};

const assortmentApiMarker = Result.getOrThrow(Schema.decodeResult(assortmentMarkerSchema)(ultramodernApiMarker));

const assortmentReadinessLayer = HttpApiBuilder.group(assortmentApi, 'foundation', (handlers) =>
  handlers.handle('readiness', () =>
    Effect.succeed({
      checks: {
        api: 'ready' as const,
        moduleFederation: 'ready' as const,
        ssr: 'ready' as const,
        translations: 'ready' as const,
      },
      marker: assortmentApiMarker,
      status: 'ready' as const,
      versionSkew: 'none' as const,
    }).pipe(
      Effect.withSpan('ultramodern.api.assortment.readiness', {
        attributes: operationAttributes(assortmentOperationContexts.readiness),
        kind: 'server',
      }),
    ),
  ),
);

const assortmentDatabaseConfigLive = makeDatabaseConfigLive(ASSORTMENT_REQUEST_IDENTITY);

/**
 * Assortment's OntOS Search staff writers: every Action that writes a Rule, Rule Revision, Binding or Boundary writes
 * its entry in its own transaction, as Assortment's own writer only (the Assortment request identity).
 */
const assortmentStaffWritersLive = CoreSearchStaffWritersLive({
  registrations: assortmentStaffSearchDeployment,
  writerModuleKey: stableRuleStaffIndexUnit.writerModuleKey,
});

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
  Layer.provide(assortmentDatabaseConfigLive),
  Layer.provide(nodeCryptoLayer),
  Layer.provide(databaseIdentitiesLive),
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

const assortmentFixtureOwnerCurrentnessLive = Layer.effect(
  AssortmentFixtureOwnerCurrentness,
  Effect.gen(function* assortmentOwnerOverlay() {
    const crypto = yield* SecureRandom.SecureRandom;
    const client = yield* HttpClient.HttpClient;
    return {
      check: (scope, at, fingerprint) =>
        checkAssortmentFixtureOwnerCurrentness(crypto, scope, at, fingerprint).pipe(
          Effect.provideService(HttpClient.HttpClient, client),
        ),
    };
  }),
);

const assortmentProposedOwnerCurrentnessLive = Layer.effect(
  AssortmentProposedOwnerCurrentness,
  Effect.gen(function* assortmentProposedOwnerOverlay() {
    const crypto = yield* SecureRandom.SecureRandom;
    const client = yield* HttpClient.HttpClient;
    return {
      bindingScope: (scope, at, binding) =>
        proveProposedBindingScope({ at, binding, crypto, scope }).pipe(
          Effect.provideService(HttpClient.HttpClient, client),
        ),
      counterparty: (scope, counterpartyRef) =>
        proveProposedCounterpartyCurrent({ counterpartyRef, crypto, scope }).pipe(
          Effect.provideService(HttpClient.HttpClient, client),
        ),
      product: (scope, at, product) =>
        proveProposedProductCurrent({ at, crypto, product, scope }).pipe(
          Effect.provideService(HttpClient.HttpClient, client),
        ),
    };
  }),
);

/** Installs owner Current checks without replacing Core's separate exact Permission checks. */
export const withAssortmentOwnerAuthorizationOverlay = Layer.provide(
  assortmentOwnerAuthorizationOverlayLive.pipe(
    Layer.provide(Layer.merge(assortmentFixtureOwnerCurrentnessLive, assortmentProposedOwnerCurrentnessLive)),
    Layer.provide(Layer.merge(compositionHttpClientLive, nodeCryptoLayer)),
  ),
);
const productionReadRuntimeLive = withAssortmentOwnerAuthorizationOverlay(
  makeReadRuntimeLive(ultramodernDeliveryUnit, assortmentRegistration),
).pipe(
  Layer.provide(readRuntimeDependenciesLive),
  Layer.provide(Layer.mergeAll(assortmentDatabaseConfigLive, nodeCryptoLayer)),
  Layer.provide(activeApplicationCompositionLive),
  Layer.provide(databaseIdentitiesLive),
  Layer.provide(ModuleCallRouteLive.pipe(Layer.provide(Layer.mergeAll(nodeCryptoLayer, compositionHttpClientLive)))),
);

const actionAuthorizationPreflightDatabaseLive = ActionAuthorizationPreflightDatabaseLive.pipe(
  Layer.provideMerge(corePersistenceLive),
);
const actionRuntimeDependenciesLive = Layer.mergeAll(
  corePersistenceLive,
  ActionRepositoryLive,
  ActionPermissionLive,
  ContextAccessLive,
  moduleStateGateLive,
  moduleEntrypointGatewayLive,
  operationalScopeResolverLive,
);
const ownerActionApprovalsLive = withAssortmentOwnerAuthorizationOverlay(
  makeOwnerActionApprovalsLive(ultramodernDeliveryUnit, assortmentRegistration),
).pipe(
  Layer.provide(
    Layer.mergeAll(
      actionAuthorizationPreflightDatabaseLive,
      actionRuntimeDependenciesLive,
      activeApplicationCompositionLive,
      accessEnforcementLive,
    ),
  ),
);

const actionRuntimeCoreLive = withAssortmentOwnerAuthorizationOverlay(
  makeActionRuntimeLive(ultramodernDeliveryUnit, assortmentRegistration),
).pipe(
  Layer.provideMerge(ownerActionApprovalsLive),
  Layer.provide(
    Layer.mergeAll(
      actionAuthorizationPreflightDatabaseLive,
      actionRuntimeDependenciesLive,
      activeApplicationCompositionLive,
      accessEnforcementLive,
    ),
  ),
);
const productionActionRuntimeLive = actionRuntimeCoreLive.pipe(
  Layer.provide(Layer.mergeAll(assortmentDatabaseConfigLive, nodeCryptoLayer)),
  Layer.provide(databaseIdentitiesLive),
);
const productionGatewayAssertionRedemptionLive = GovernedGatewayAssertionRedemptionLive.pipe(
  Layer.provide(GatewayAssertionRedemptionDatabaseLive),
  Layer.provide(PgClient.layerFrom(gatewayAssertionRedemptionPgClient)),
  Layer.provide(Layer.mergeAll(assortmentDatabaseConfigLive, Reactivity.layer)),
);
const localObservabilityLive = Layer.mergeAll(
  Logger.layer(redactingRuntimeLoggers),
  Layer.effect(Tracer.Tracer, Tracer.Tracer),
  Layer.succeed(References.MinimumLogLevel, 'Info'),
);
const runtimeObservabilityLive = makeTelemetryLive(ultramodernApiMarker.appId).pipe(
  Layer.provideMerge(localObservabilityLive),
);

type AssortmentApiRuntimeArguments = readonly [
  readRuntime: Layer.Layer<ReadRuntime, Layer.Error<typeof productionReadRuntimeLive>>,
  actionRuntime: Layer.Layer<ActionRuntime | OwnerActionApprovals, Layer.Error<typeof productionActionRuntimeLive>>,
  gatewayAssertionRedemption: Layer.Layer<
    GatewayAssertionRedemptionService,
    Layer.Error<typeof productionGatewayAssertionRedemptionLive>
  >,
];

export type AssortmentApiRuntime = EffectBffDefinition<typeof assortmentApi> & EffectBffRuntime<typeof assortmentApi>;

export const makeAssortmentApiRuntime = (...args: AssortmentApiRuntimeArguments): AssortmentApiRuntime => {
  const [governedReadRuntimeLive, governedActionRuntimeLive, gatewayAssertionRedemption] = args;
  const actionPrincipalVerifierLive = GovernedActionPrincipalVerifierLive.pipe(
    Layer.provide(governedActionRuntimeLive),
  );
  const apiHandlersLive = Layer.mergeAll(
    assortmentReadinessLayer,
    HttpApiBuilder.group(assortmentApi, 'ownerActionApprovals', (handlers) =>
      handlers
        .handle('approve', makeOwnerActionApproveHandler(authenticateOwnerApprovalPrincipal))
        .handle('inspect', makeOwnerActionInspectHandler(authenticateOwnerApprovalPrincipal)),
    ).pipe(
      GovernedReadLayer.provide(OwnerActionApprovalSchemaErrorLive),
      GovernedReadLayer.provide(governedActionRuntimeLive),
    ),
    // <generated-governed-http-handler-layers>
    applicabilityBindingDetailReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    closedAssortmentBoundaryDetailReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    admitPurchaseCandidateReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    configurationReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    createApplicabilityBindingActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    createClosedAssortmentBoundaryActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    createRuleActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    createRuleRevisionActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    decideGuestDiscoveryNowReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    decisionExplanationReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    discoveryDisclosureReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    endApplicabilityBindingActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    endClosedAssortmentBoundaryActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    importSymmyRuleActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    issueAssortmentCommitmentConfirmationActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    issuePurchaseEligibilityReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    publicationDisclosureReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    purchaseReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    replaceApplicabilityBindingActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    replaceClosedAssortmentBoundaryActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    retireRuleActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    ruleRevisionDetailReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    sealCounterpartyDiscoveryCoverageReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    sealGuestDiscoveryCoverageReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    stableRuleDetailReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    storefrontDefaultsReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    setSourceProductVisibilityActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive)),
    storefrontProductListingReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    storefrontProductVisibilityReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    storefrontPurchaseEligibilityReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    verifyCounterpartyDiscoveryCoverageReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    verifyGuestDiscoveryCoverageReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    verifyPurchaseEvidenceReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    visibilityReadApiLive.pipe(GovernedReadLayer.provide(governedReadRuntimeLive)),
    // </generated-governed-http-handler-layers>
  ).pipe(Layer.provide(Layer.mergeAll(actionPrincipalVerifierLive, gatewayAssertionRedemption)));
  const resolvedApiHandlersLive = apiHandlersLive.pipe(
    Layer.provide(
      Layer.mergeAll(
        RequestSchemaProblemLive,
        compositionSourceLive,
        databaseIdentitiesLive,
        // Commitment confirmation issuance signs its confirmation with Crypto inside the handler's Action execution.
        nodeCryptoLayer,
        assortmentStaffWritersLive,
      ),
    ),
    Layer.provide(runtimeObservabilityLive),
    Layer.orDie,
  );

  return assembleEffectBffRuntime({
    api: assortmentApi,
    handlers: resolvedApiHandlersLive,
    transport: requestTelemetryMiddleware.pipe(Layer.provideMerge(runtimeObservabilityLive)),
  });
};

const apiRuntime = makeAssortmentApiRuntime(
  productionReadRuntimeLive,
  productionActionRuntimeLive,
  productionGatewayAssertionRedemptionLive,
);

export default apiRuntime;
