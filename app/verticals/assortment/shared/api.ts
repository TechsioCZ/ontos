import { OwnerActionApprovalApi } from '@app/core-runtime/access/approvals/owner-api';
import { HttpApi, HttpApiEndpoint, HttpApiGroup, Schema } from '@modern-js/bff-effect/effect-client';
import { identity } from 'effect';
import {
  MicroVerticalBuildMarkerSchema,
  MicroVerticalReadinessSchema,
  createMicroVerticalOperationContext,
} from '@modern-js/bff-effect/microvertical-api';
import type { MicroVerticalOperationContext } from '@modern-js/bff-effect/microvertical-api';

// <generated-governed-http-api-imports>
import { ApplicabilityBindingDetailApi } from './apis/applicability-binding-detail.ts';
import { ClosedAssortmentBoundaryDetailApi } from './apis/closed-assortment-boundary-detail.ts';
import { AdmitPurchaseCandidateApi } from '@app/assortment-contracts/admit-purchase-candidate';
import { ConfigurationApi } from './apis/configuration.ts';
import { CreateApplicabilityBindingActionApi } from './apis/create-applicability-binding-action.ts';
import { CreateClosedAssortmentBoundaryActionApi } from './apis/create-closed-assortment-boundary-action.ts';
import { CreateRuleActionApi } from './apis/create-rule-action.ts';
import { CreateRuleRevisionActionApi } from './apis/create-rule-revision-action.ts';
import { DecideGuestDiscoveryNowApi } from '@app/assortment-contracts/decide-guest-discovery-now';
import { DecisionExplanationApi } from './apis/decision-explanation.ts';
import { DiscoveryDisclosureApi } from '@app/assortment-contracts/discovery-disclosure';
import { EndApplicabilityBindingActionApi } from './apis/end-applicability-binding-action.ts';
import { EndClosedAssortmentBoundaryActionApi } from './apis/end-closed-assortment-boundary-action.ts';
import { ImportSymmyRuleActionApi } from './apis/import-symmy-rule-action.ts';
import { IssueAssortmentCommitmentConfirmationActionApi } from './apis/issue-assortment-commitment-confirmation-action.ts';
import { IssuePurchaseEligibilityApi } from '@app/assortment-contracts/issue-purchase-eligibility';
import { PublicationDisclosureApi } from '@app/assortment-contracts/publication-disclosure';
import { PurchaseApi } from './apis/purchase.ts';
import { ReplaceApplicabilityBindingActionApi } from './apis/replace-applicability-binding-action.ts';
import { ReplaceClosedAssortmentBoundaryActionApi } from './apis/replace-closed-assortment-boundary-action.ts';
import { RetireRuleActionApi } from './apis/retire-rule-action.ts';
import { RuleRevisionDetailApi } from './apis/rule-revision-detail.ts';
import { SealCounterpartyDiscoveryCoverageApi } from '@app/assortment-contracts/seal-counterparty-discovery-coverage';
import { SealGuestDiscoveryCoverageApi } from '@app/assortment-contracts/seal-guest-discovery-coverage';
import { StableRuleDetailApi } from './apis/stable-rule-detail.ts';
import { StorefrontDefaultsApi } from './apis/storefront-defaults.ts';
import { SetSourceProductVisibilityActionApi } from './apis/set-source-product-visibility-action.ts';
import { StorefrontProductListingApi } from '@app/assortment-storefront-contracts/storefront-product-listing';
import { StorefrontProductVisibilityApi } from '@app/assortment-storefront-contracts/storefront-product-visibility';
import { StorefrontPurchaseEligibilityApi } from '@app/assortment-storefront-contracts/storefront-purchase-eligibility';
import { VerifyCounterpartyDiscoveryCoverageApi } from '@app/assortment-contracts/verify-counterparty-discovery-coverage';
import { VerifyGuestDiscoveryCoverageApi } from '@app/assortment-contracts/verify-guest-discovery-coverage';
import { VerifyPurchaseEvidenceApi } from '@app/assortment-contracts/verify-purchase-evidence';
import { VisibilityApi } from './apis/visibility.ts';
// </generated-governed-http-api-imports>

export const assortmentMarkerSchema = Schema.Struct({
  ...MicroVerticalBuildMarkerSchema.fields,
  kind: Schema.Literal('microvertical-delivery-unit'),
  schemaVersion: Schema.Literal(1),
});

export type AssortmentMarker = typeof assortmentMarkerSchema.Type;

export const assortmentReadinessSchema = Schema.Struct({
  ...MicroVerticalReadinessSchema.fields,
  marker: assortmentMarkerSchema,
});

export type AssortmentReadiness = typeof assortmentReadinessSchema.Type;

export type OperationContext = MicroVerticalOperationContext;

export const assortmentFoundationApi = HttpApi.make('AssortmentApiFoundation').add(
  HttpApiGroup.make('foundation').add(
    HttpApiEndpoint.get('readiness', '/assortment/readiness', { success: assortmentReadinessSchema }),
  ),
);

export const assortmentApi = HttpApi.make('AssortmentApi')
  .addHttpApi(assortmentFoundationApi)
  .addHttpApi(OwnerActionApprovalApi)
  .annotate(HttpApi.HeadersParseOptions, { onExcessProperty: 'ignore' })
  // <generated-governed-http-api-additions>
  .addHttpApi(ApplicabilityBindingDetailApi)
  .addHttpApi(ClosedAssortmentBoundaryDetailApi)
  .addHttpApi(AdmitPurchaseCandidateApi)
  .addHttpApi(ConfigurationApi)
  .addHttpApi(CreateApplicabilityBindingActionApi)
  .addHttpApi(CreateClosedAssortmentBoundaryActionApi)
  .addHttpApi(CreateRuleActionApi)
  .addHttpApi(CreateRuleRevisionActionApi)
  .addHttpApi(DecideGuestDiscoveryNowApi)
  .addHttpApi(DecisionExplanationApi)
  .addHttpApi(DiscoveryDisclosureApi)
  .addHttpApi(EndApplicabilityBindingActionApi)
  .addHttpApi(EndClosedAssortmentBoundaryActionApi)
  .addHttpApi(ImportSymmyRuleActionApi)
  .addHttpApi(IssueAssortmentCommitmentConfirmationActionApi)
  .addHttpApi(IssuePurchaseEligibilityApi)
  .addHttpApi(PublicationDisclosureApi)
  .addHttpApi(PurchaseApi)
  .addHttpApi(ReplaceApplicabilityBindingActionApi)
  .addHttpApi(ReplaceClosedAssortmentBoundaryActionApi)
  .addHttpApi(RetireRuleActionApi)
  .addHttpApi(RuleRevisionDetailApi)
  .addHttpApi(SealCounterpartyDiscoveryCoverageApi)
  .addHttpApi(SealGuestDiscoveryCoverageApi)
  .addHttpApi(StableRuleDetailApi)
  .addHttpApi(StorefrontDefaultsApi)
  .addHttpApi(SetSourceProductVisibilityActionApi)
  .addHttpApi(StorefrontProductListingApi)
  .addHttpApi(StorefrontProductVisibilityApi)
  .addHttpApi(StorefrontPurchaseEligibilityApi)
  .addHttpApi(VerifyCounterpartyDiscoveryCoverageApi)
  .addHttpApi(VerifyGuestDiscoveryCoverageApi)
  .addHttpApi(VerifyPurchaseEvidenceApi)
  .addHttpApi(VisibilityApi)
  // </generated-governed-http-api-additions>
  .annotate(HttpApi.ParseOptions, { onExcessProperty: 'error' })
  .pipe(identity);

export const assortmentOperationContexts = {
  readiness: createMicroVerticalOperationContext({
    method: 'GET',
    operationId: 'AssortmentApi:assortment:readiness',
    routePath: '/assortment/readiness',
  }),
} satisfies Record<string, OperationContext>;

export const assortmentApiContract = {
  apiPrefix: '/assortment-api',
  basePath: '/assortment-api/assortment',
  ownerId: 'assortment',
  readinessPath: '/assortment-api/assortment/readiness',
} as const;
