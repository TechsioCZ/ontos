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
import { CatalogPagePricesApi } from '@app/pricing-contracts/catalog-page-prices';
import { AdmitPurchaseCandidateApi } from '@app/pricing-contracts/admit-purchase-candidate';
import { CommercialFeeDefinitionApi } from './apis/commercial-fee-definition.ts';
import { CommercialFeeResultLookupApi } from './apis/commercial-fee-result-lookup.ts';
import { CommercialFeeScheduleApi } from './apis/commercial-fee-schedule.ts';
import { CommitmentConfirmationVerificationApi } from '@app/pricing-contracts/commitment-confirmation-verification';
import { ContractualDiscountResultLookupApi } from './apis/contractual-discount-result-lookup.ts';
import { CurrencySupportResultLookupApi } from './apis/currency-support-result-lookup.ts';
import { CurrentPricesByIdentityApi } from './apis/current-prices-by-identity.ts';
import { CurrentPricingAlternativesApi } from '@app/pricing-contracts/current-pricing-alternatives';
import { CurrentPricingDecisionApi } from '@app/pricing-contracts/current-pricing-decision';
import { CurrentSupportedCurrenciesApi } from '@app/pricing-contracts/current-supported-currencies';
import { DefineCommercialFeeActionApi } from './apis/define-commercial-fee-action.ts';
import { DefinePriceActionApi } from './apis/define-price-action.ts';
import { DefinePricesBulkActionApi } from './apis/define-prices-bulk-action.ts';
import { ExactPriceResolutionApi } from './apis/exact-price-resolution.ts';
import { ExternalPriceSourceScopesApi } from './apis/external-price-source-scopes.ts';
import { GrantExternalPriceSourceAuthorityActionApi } from './apis/grant-external-price-source-authority-action.ts';
import { ManageCommitmentConfirmationActionApi } from './apis/manage-commitment-confirmation-action.ts';
import { ManageContractualDiscountActionApi } from './apis/manage-contractual-discount-action.ts';
import { ManageExternalPriceSourcePolicyActionApi } from './apis/manage-external-price-source-policy-action.ts';
import { ManagePriceReductionActionApi } from './apis/manage-price-reduction-action.ts';
import { ManageProductCommercialFeesBulkActionApi } from './apis/manage-product-commercial-fees-bulk-action.ts';
import { ManageProductPricesBulkActionApi } from './apis/manage-product-prices-bulk-action.ts';
import { ManageQuantityTierActionApi } from './apis/manage-quantity-tier-action.ts';
import { ManageQuotationActionApi } from './apis/manage-quotation-action.ts';
import { ManageZeroFloorAuthorizationActionApi } from './apis/manage-zero-floor-authorization-action.ts';
import { PriceDefinitionApi } from '@app/pricing-contracts/price-definition';
import { PriceGroupSourcePricesApi } from './apis/price-group-source-prices.ts';
import { PriceResultLookupApi } from './apis/price-result-lookup.ts';
import { PriceScheduleApi } from './apis/price-schedule.ts';
import { PriceSourceResultLookupApi } from './apis/price-source-result-lookup.ts';
import { PublicOfferPriceApi } from '@app/pricing-contracts/public-offer-price';
import { PurchasePurposePricingApi } from '@app/pricing-contracts/purchase-purpose-pricing';
import { PurchasePurposePricingVerificationApi } from '@app/pricing-contracts/purchase-purpose-pricing-verification';
import { QuantityTierResultLookupApi } from './apis/quantity-tier-result-lookup.ts';
import { QuotationResultLookupApi } from './apis/quotation-result-lookup.ts';
import { QuotationVerificationApi } from '@app/pricing-contracts/quotation-verification';
import { ReviseCommercialFeeActionApi } from './apis/revise-commercial-fee-action.ts';
import { RevisePriceActionApi } from './apis/revise-price-action.ts';
import { SetSupportedCurrenciesActionApi } from './apis/set-supported-currencies-action.ts';
import { ZeroFloorAuthorizationResultLookupApi } from './apis/zero-floor-authorization-result-lookup.ts';
// </generated-governed-http-api-imports>

export const pricingMarkerSchema = Schema.Struct({
  ...MicroVerticalBuildMarkerSchema.fields,
  kind: Schema.Literal('microvertical-delivery-unit'),
  schemaVersion: Schema.Literal(1),
});
export type PricingMarker = typeof pricingMarkerSchema.Type;

export const pricingReadinessSchema = Schema.Struct({
  ...MicroVerticalReadinessSchema.fields,
  marker: pricingMarkerSchema,
});
export type PricingReadiness = typeof pricingReadinessSchema.Type;

export type OperationContext = MicroVerticalOperationContext;

export const pricingFoundationApi = HttpApi.make('PricingApiFoundation').add(
  HttpApiGroup.make('foundation').add(
    HttpApiEndpoint.get('readiness', '/pricing/readiness', {
      success: pricingReadinessSchema,
    }),
  ),
);

type GroupsOf<Api> = Api extends HttpApi.HttpApi<string, infer Groups> ? Groups : never;

type PricingApiGroups = GroupsOf<
  | typeof AdmitPurchaseCandidateApi
  | typeof pricingFoundationApi
  | typeof OwnerActionApprovalApi
  | typeof CatalogPagePricesApi
  | typeof CommercialFeeDefinitionApi
  | typeof CommercialFeeResultLookupApi
  | typeof CommercialFeeScheduleApi
  | typeof CommitmentConfirmationVerificationApi
  | typeof ContractualDiscountResultLookupApi
  | typeof CurrencySupportResultLookupApi
  | typeof CurrentPricesByIdentityApi
  | typeof CurrentPricingAlternativesApi
  | typeof CurrentPricingDecisionApi
  | typeof CurrentSupportedCurrenciesApi
  | typeof DefineCommercialFeeActionApi
  | typeof DefinePriceActionApi
  | typeof DefinePricesBulkActionApi
  | typeof ExactPriceResolutionApi
  | typeof ExternalPriceSourceScopesApi
  | typeof GrantExternalPriceSourceAuthorityActionApi
  | typeof ManageCommitmentConfirmationActionApi
  | typeof ManageContractualDiscountActionApi
  | typeof ManageExternalPriceSourcePolicyActionApi
  | typeof ManageProductCommercialFeesBulkActionApi
  | typeof ManageProductPricesBulkActionApi
  | typeof ManagePriceReductionActionApi
  | typeof ManageQuantityTierActionApi
  | typeof ManageQuotationActionApi
  | typeof ManageZeroFloorAuthorizationActionApi
  | typeof PriceDefinitionApi
  | typeof PriceGroupSourcePricesApi
  | typeof PriceResultLookupApi
  | typeof PriceScheduleApi
  | typeof PriceSourceResultLookupApi
  | typeof PublicOfferPriceApi
  | typeof PurchasePurposePricingApi
  | typeof PurchasePurposePricingVerificationApi
  | typeof QuantityTierResultLookupApi
  | typeof QuotationResultLookupApi
  | typeof QuotationVerificationApi
  | typeof ReviseCommercialFeeActionApi
  | typeof RevisePriceActionApi
  | typeof SetSupportedCurrenciesActionApi
  | typeof ZeroFloorAuthorizationResultLookupApi
>;

type PricingApi = HttpApi.HttpApi<'PricingApi', PricingApiGroups>;

export const pricingApi: PricingApi = HttpApi.make('PricingApi')
  .addHttpApi(pricingFoundationApi)
  .addHttpApi(OwnerActionApprovalApi)
  .annotate(HttpApi.HeadersParseOptions, { onExcessProperty: 'ignore' })
  // <generated-governed-http-api-additions>
  .addHttpApi(CatalogPagePricesApi)
  .addHttpApi(AdmitPurchaseCandidateApi)
  .addHttpApi(CommercialFeeDefinitionApi)
  .addHttpApi(CommercialFeeResultLookupApi)
  .addHttpApi(CommercialFeeScheduleApi)
  .addHttpApi(CommitmentConfirmationVerificationApi)
  .addHttpApi(ContractualDiscountResultLookupApi)
  .addHttpApi(CurrencySupportResultLookupApi)
  .addHttpApi(CurrentPricesByIdentityApi)
  .addHttpApi(CurrentPricingAlternativesApi)
  .addHttpApi(CurrentPricingDecisionApi)
  .addHttpApi(CurrentSupportedCurrenciesApi)
  .addHttpApi(DefineCommercialFeeActionApi)
  .addHttpApi(DefinePriceActionApi)
  .addHttpApi(DefinePricesBulkActionApi)
  .addHttpApi(ExactPriceResolutionApi)
  .addHttpApi(ExternalPriceSourceScopesApi)
  .addHttpApi(GrantExternalPriceSourceAuthorityActionApi)
  .addHttpApi(ManageCommitmentConfirmationActionApi)
  .addHttpApi(ManageContractualDiscountActionApi)
  .addHttpApi(ManageExternalPriceSourcePolicyActionApi)
  .addHttpApi(ManagePriceReductionActionApi)
  .addHttpApi(ManageProductCommercialFeesBulkActionApi)
  .addHttpApi(ManageProductPricesBulkActionApi)
  .addHttpApi(ManageQuantityTierActionApi)
  .addHttpApi(ManageQuotationActionApi)
  .addHttpApi(ManageZeroFloorAuthorizationActionApi)
  .addHttpApi(PriceDefinitionApi)
  .addHttpApi(PriceGroupSourcePricesApi)
  .addHttpApi(PriceResultLookupApi)
  .addHttpApi(PriceScheduleApi)
  .addHttpApi(PriceSourceResultLookupApi)
  .addHttpApi(PublicOfferPriceApi)
  .addHttpApi(PurchasePurposePricingApi)
  .addHttpApi(PurchasePurposePricingVerificationApi)
  .addHttpApi(QuantityTierResultLookupApi)
  .addHttpApi(QuotationResultLookupApi)
  .addHttpApi(QuotationVerificationApi)
  .addHttpApi(ReviseCommercialFeeActionApi)
  .addHttpApi(RevisePriceActionApi)
  .addHttpApi(SetSupportedCurrenciesActionApi)
  .addHttpApi(ZeroFloorAuthorizationResultLookupApi)
  // </generated-governed-http-api-additions>
  .annotate(HttpApi.ParseOptions, { onExcessProperty: 'error' })
  .pipe(identity);

export const pricingOperationContexts = {
  readiness: createMicroVerticalOperationContext({
    method: 'GET',
    operationId: 'PricingApi:pricing:readiness',
    routePath: '/pricing/readiness',
  }),
} satisfies Record<string, OperationContext>;

export const pricingApiContract = {
  apiPrefix: '/pricing-api',
  basePath: '/pricing-api/pricing',
  ownerId: 'pricing',
  readinessPath: '/pricing-api/pricing/readiness',
} as const;
