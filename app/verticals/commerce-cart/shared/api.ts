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
import { AddCartItemActionApi } from './apis/add-cart-item-action.ts';
import { CartChangeCommitApi } from '@app/commerce-cart-contracts/cart-change-commit';
import { CartDeliveryBasisApi } from '@app/commerce-cart-contracts/cart-delivery-basis';
import { CartDiagnosticsApi } from './apis/cart-diagnostics.ts';
import { ChangeCartChoiceActionApi } from './apis/change-cart-choice-action.ts';
import { ChangeCartItemActionApi } from './apis/change-cart-item-action.ts';
import { CheckoutActionApi } from './apis/checkout-action.ts';
import { CheckoutEntryApi } from '@app/commerce-cart-contracts/checkout-entry';
import { CloseCartDraftActionApi } from './apis/close-cart-draft-action.ts';
import { ConfirmCartPriceTermsActionApi } from './apis/confirm-cart-price-terms-action.ts';
import { CreateCartDraftActionApi } from './apis/create-cart-draft-action.ts';
import { CurrentCartApi } from '@app/commerce-cart-contracts/current-cart';
import { DeliveryOfferSourceApi } from '@app/commerce-cart-contracts/delivery-offer-source';
import { DirectSubmissionApi } from '@app/commerce-cart-finalization-contracts/direct-submission';
import { FinalCandidateOutputApi } from '@app/commerce-cart-contracts/final-candidate-output';
import { FinalCartCandidateApi } from '@app/commerce-cart-finalization-contracts/final-cart-candidate';
import { FinalizeCartCandidateActionApi } from './apis/finalize-cart-candidate-action.ts';
import { InitializePopulationAuthorityActionApi } from './apis/initialize-population-authority-action.ts';
import { MarketAffectedUseApi } from '@app/commerce-cart-finalization-contracts/market-affected-use';
import { OpenSelectionImpactBasisApi } from './apis/open-selection-impact-basis.ts';
import { OpenSelectionPopulationApi } from '@app/commerce-cart-contracts/open-selection-population';
import { OpenSelectionPopulationV2Api } from '@app/commerce-cart-contracts/open-selection-population-v2';
import { OrderCommitmentContextApi } from '@app/commerce-cart-contracts/order-commitment-context';
import { PreapprovalCartObservationApi } from '@app/commerce-cart-contracts/preapproval-cart-observation';
import { RemoveCartItemActionApi } from './apis/remove-cart-item-action.ts';
import { RepeatOrderIntoCartActionApi } from './apis/repeat-order-into-cart-action.ts';
import { RestoreCartApi } from '@app/commerce-cart-contracts/restore-cart';
import { ReviseCartDraftActionApi } from './apis/revise-cart-draft-action.ts';
import { SweepInactiveCartsActionApi } from './apis/sweep-inactive-carts-action.ts';
import { TransferGuestCartActionApi } from './apis/transfer-guest-cart-action.ts';
import { VerifyPurchaseCandidateApi } from '@app/commerce-cart-contracts/verify-purchase-candidate';
// </generated-governed-http-api-imports>

export const commerceCartMarkerSchema = Schema.Struct({
  ...MicroVerticalBuildMarkerSchema.fields,
  kind: Schema.Literal('microvertical-delivery-unit'),
  schemaVersion: Schema.Literal(1),
});
export type CommerceCartMarker = typeof commerceCartMarkerSchema.Type;

export const commerceCartReadinessSchema = Schema.Struct({
  ...MicroVerticalReadinessSchema.fields,
  marker: commerceCartMarkerSchema,
});
export type CommerceCartReadiness = typeof commerceCartReadinessSchema.Type;

export type OperationContext = MicroVerticalOperationContext;

export const commerceCartFoundationApi = HttpApi.make('CommerceCartApiFoundation').add(
  HttpApiGroup.make('foundation').add(
    HttpApiEndpoint.get('readiness', '/commerce-cart/readiness', { success: commerceCartReadinessSchema }),
  ),
);
export const commerceCartApi = HttpApi.make('CommerceCartApi')
  .addHttpApi(commerceCartFoundationApi)
  .addHttpApi(OwnerActionApprovalApi)
  // <generated-governed-http-api-additions>
  .addHttpApi(AddCartItemActionApi)
  .addHttpApi(CartChangeCommitApi)
  .addHttpApi(CartDeliveryBasisApi)
  .addHttpApi(CartDiagnosticsApi)
  .addHttpApi(ChangeCartChoiceActionApi)
  .addHttpApi(ChangeCartItemActionApi)
  .addHttpApi(CheckoutActionApi)
  .addHttpApi(CheckoutEntryApi)
  .addHttpApi(CloseCartDraftActionApi)
  .addHttpApi(ConfirmCartPriceTermsActionApi)
  .addHttpApi(CreateCartDraftActionApi)
  .addHttpApi(CurrentCartApi)
  .addHttpApi(DeliveryOfferSourceApi)
  .addHttpApi(DirectSubmissionApi)
  .addHttpApi(FinalCandidateOutputApi)
  .addHttpApi(FinalCartCandidateApi)
  .addHttpApi(FinalizeCartCandidateActionApi)
  .addHttpApi(InitializePopulationAuthorityActionApi)
  .addHttpApi(MarketAffectedUseApi)
  .addHttpApi(OpenSelectionImpactBasisApi)
  .addHttpApi(OpenSelectionPopulationApi)
  .addHttpApi(OpenSelectionPopulationV2Api)
  .addHttpApi(OrderCommitmentContextApi)
  .addHttpApi(PreapprovalCartObservationApi)
  .addHttpApi(RemoveCartItemActionApi)
  .addHttpApi(RepeatOrderIntoCartActionApi)
  .addHttpApi(RestoreCartApi)
  .addHttpApi(ReviseCartDraftActionApi)
  .addHttpApi(SweepInactiveCartsActionApi)
  .addHttpApi(TransferGuestCartActionApi)
  .addHttpApi(VerifyPurchaseCandidateApi)
  // </generated-governed-http-api-additions>
  .annotate(HttpApi.ParseOptions, { onExcessProperty: 'error' })
  .pipe(identity);

export const commerceCartOperationContexts = {
  readiness: createMicroVerticalOperationContext({
    method: 'GET',
    operationId: 'CommerceCartApi:commerceCart:readiness',
    routePath: '/commerce-cart/readiness',
  }),
} satisfies Record<string, OperationContext>;

export const commerceCartApiContract = {
  apiPrefix: '/commerce-cart-api',
  basePath: '/commerce-cart-api/commerce-cart',
  ownerId: 'commerce-cart',
  readinessPath: '/commerce-cart-api/commerce-cart/readiness',
} as const;
