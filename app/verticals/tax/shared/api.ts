import { OwnerActionApprovalApi } from '@app/core-runtime/access/approvals/owner-api';
import { identity } from 'effect';
import {
  MicroVerticalBuildMarkerSchema,
  MicroVerticalReadinessSchema,
  createMicroVerticalOperationContext,
} from '@modern-js/bff-effect/microvertical-api';
import type { MicroVerticalOperationContext } from '@modern-js/bff-effect/microvertical-api';
import { HttpApi, HttpApiEndpoint, HttpApiGroup, Schema } from '@modern-js/bff-effect/effect-client';

// <generated-governed-http-api-imports>
import { AdmitPurchaseCandidateApi } from '@app/tax-contracts/admit-purchase-candidate';
import { ApplicableTaxRuleSetApi } from './apis/applicable-tax-rule-set.ts';
import { CorrectTaxRuleRevisionActionApi } from './apis/correct-tax-rule-revision-action.ts';
import { CreateTaxRuleActionApi } from './apis/create-tax-rule-action.ts';
import { CreateTaxRuleRevisionActionApi } from './apis/create-tax-rule-revision-action.ts';
import { DeclareBuyerVatStatusActionApi } from './apis/declare-buyer-vat-status-action.ts';
import { DeclareSellerVatRegimeActionApi } from './apis/declare-seller-vat-regime-action.ts';
import { EndTaxRuleRevisionActionApi } from './apis/end-tax-rule-revision-action.ts';
import { FinalizeOrderTaxActionApi } from './apis/finalize-order-tax-action.ts';
import { FinalOrderTaxApi } from './apis/final-order-tax.ts';
import { ImportBuyerVatStatusActionApi } from './apis/import-buyer-vat-status-action.ts';
import { ImportSellerVatRegimeDeclarationsActionApi } from './apis/import-seller-vat-regime-declarations-action.ts';
import { ListTaxRulesApi } from './apis/list-tax-rules.ts';
import { PublicGrossPriceApi } from '@app/tax-contracts/public-gross-price';
import { PurchasePurposeGrossBasisApi } from '@app/tax-contracts/purchase-purpose-gross-basis';
import { PurchasePurposeGrossBasisVerificationApi } from '@app/tax-contracts/purchase-purpose-gross-basis-verification';
import { PurchasePurposeTaxApi } from '@app/tax-contracts/purchase-purpose-tax';
import { PurchasePurposeTaxVerificationApi } from '@app/tax-contracts/purchase-purpose-tax-verification';
import { SellerVatRegimeAtInstantApi } from './apis/seller-vat-regime-at-instant.ts';
import { SellerVatRegimeHistoryApi } from './apis/seller-vat-regime-history.ts';
import { TaxCorrectionPreviewApi } from './apis/tax-correction-preview.ts';
import { TaxEvaluationApi } from './apis/tax-evaluation.ts';
import { TaxMaterialityComparisonApi } from './apis/tax-materiality-comparison.ts';
import { TaxPrivacyOwnerCoverageApi } from './apis/tax-privacy-owner-coverage.ts';
import { TaxRuleHistoryApi } from './apis/tax-rule-history.ts';
import { VatChangeRightsApi } from './apis/vat-change-rights.ts';
// </generated-governed-http-api-imports>

export {
  FinalizeOrderTaxActionAlreadyCommittedProblemSchema,
  FinalizeOrderTaxActionApi,
  FinalizeOrderTaxActionAuthenticationProblemSchema,
  FinalizeOrderTaxActionCommitIndeterminateProblemSchema,
  FinalizeOrderTaxActionConflictProblemSchema,
  FinalizeOrderTaxActionForbiddenProblemSchema,
  FinalizeOrderTaxActionIneligibleProblemSchema,
  FinalizeOrderTaxActionInternalProblemSchema,
  FinalizeOrderTaxActionInvalidProblemSchema,
  FinalizeOrderTaxActionNotFoundProblemSchema,
  FinalizeOrderTaxActionPreconditionProblemSchema,
  FinalizeOrderTaxActionSchemaErrorMiddleware,
  FinalizeOrderTaxActionUnavailableProblemSchema,
  FinalizeOrderTaxPayloadSchema,
  finalizeOrderTaxActionGroupDefinition,
} from './apis/finalize-order-tax-action.ts';
export type {
  FinalizeOrderTaxActionGroupContract,
  FinalizeOrderTaxActionProblem,
} from './apis/finalize-order-tax-action.ts';
export { FinalizeOrderTaxResultSchema } from './actions/finalize-order-tax.ts';
export {
  FinalOrderTaxApi,
  FinalOrderTaxAuthenticationProblemSchema,
  FinalOrderTaxForbiddenProblemSchema,
  FinalOrderTaxInternalProblemSchema,
  FinalOrderTaxInvalidProblemSchema,
  FinalOrderTaxNotFoundProblemSchema,
  FinalOrderTaxPolicyConflictProblemSchema,
  FinalOrderTaxPolicyProblemSchema,
  FinalOrderTaxRequestSchema,
  FinalOrderTaxResponseSchema,
  FinalOrderTaxUnavailableProblemSchema,
} from './apis/final-order-tax.ts';
export type { FinalOrderTaxRequest, FinalOrderTaxResponse } from './apis/final-order-tax.ts';

export const taxMarkerSchema = Schema.Struct({
  ...MicroVerticalBuildMarkerSchema.fields,
  kind: Schema.Literal('microvertical-delivery-unit'),
  schemaVersion: Schema.Literal(1),
});
export type TaxMarker = typeof taxMarkerSchema.Type;

export const taxReadinessSchema = Schema.Struct({
  ...MicroVerticalReadinessSchema.fields,
  marker: taxMarkerSchema,
});
export type TaxReadiness = typeof taxReadinessSchema.Type;

export type OperationContext = MicroVerticalOperationContext;

export const taxFoundationApi = HttpApi.make('TaxApiFoundation').add(
  HttpApiGroup.make('foundation').add(
    HttpApiEndpoint.get('readiness', '/tax/readiness', {
      success: taxReadinessSchema,
    }),
  ),
);

export const taxApi = HttpApi.make('TaxApi')
  .addHttpApi(taxFoundationApi)
  .addHttpApi(OwnerActionApprovalApi)
  // <generated-governed-http-api-additions>
  .addHttpApi(AdmitPurchaseCandidateApi)
  .addHttpApi(ApplicableTaxRuleSetApi)
  .addHttpApi(CorrectTaxRuleRevisionActionApi)
  .addHttpApi(CreateTaxRuleActionApi)
  .addHttpApi(CreateTaxRuleRevisionActionApi)
  .addHttpApi(DeclareBuyerVatStatusActionApi)
  .addHttpApi(DeclareSellerVatRegimeActionApi)
  .addHttpApi(EndTaxRuleRevisionActionApi)
  .addHttpApi(FinalizeOrderTaxActionApi)
  .addHttpApi(FinalOrderTaxApi)
  .addHttpApi(ImportBuyerVatStatusActionApi)
  .addHttpApi(ImportSellerVatRegimeDeclarationsActionApi)
  .addHttpApi(ListTaxRulesApi)
  .addHttpApi(PublicGrossPriceApi)
  .addHttpApi(PurchasePurposeGrossBasisApi)
  .addHttpApi(PurchasePurposeGrossBasisVerificationApi)
  .addHttpApi(PurchasePurposeTaxApi)
  .addHttpApi(PurchasePurposeTaxVerificationApi)
  .addHttpApi(SellerVatRegimeAtInstantApi)
  .addHttpApi(SellerVatRegimeHistoryApi)
  .addHttpApi(TaxCorrectionPreviewApi)
  .addHttpApi(TaxEvaluationApi)
  .addHttpApi(TaxMaterialityComparisonApi)
  .addHttpApi(TaxPrivacyOwnerCoverageApi)
  .addHttpApi(TaxRuleHistoryApi)
  .addHttpApi(VatChangeRightsApi)
  // </generated-governed-http-api-additions>
  .annotate(HttpApi.ParseOptions, { onExcessProperty: 'error' })
  .pipe(identity);

export const taxOperationContexts = {
  readiness: createMicroVerticalOperationContext({
    method: 'GET',
    operationId: 'TaxApi:tax:readiness',
    routePath: '/tax/readiness',
  }),
} satisfies Record<string, OperationContext>;

export const taxApiContract = {
  apiPrefix: '/tax-api',
  basePath: '/tax-api/tax',
  ownerId: 'tax',
  readinessPath: '/tax-api/tax/readiness',
} as const;
