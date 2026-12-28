import { HttpApi, HttpApiEndpoint, HttpApiGroup, Schema } from '@modern-js/bff-effect/effect-client';
import {
  MicroVerticalBuildMarkerSchema,
  MicroVerticalReadinessSchema,
  createMicroVerticalOperationContext,
} from '@modern-js/bff-effect/microvertical-api';
import type { MicroVerticalOperationContext } from '@modern-js/bff-effect/microvertical-api';
import { OwnerActionApprovalApi } from '@app/core-runtime/access/approvals/owner-api';
import { identity } from 'effect';

// <generated-governed-http-api-imports>
import { VerifyPromotionProofApi } from '@app/promotion-contracts/verify-promotion-proof';
import { AdmitPurchaseCandidateApi } from '@app/promotion-contracts/admit-purchase-candidate';
import { ConfirmVoucherChoicesApi } from '@app/promotion-contracts/confirm-voucher-choices';
import { CreatePromotionDraftActionApi } from './apis/create-promotion-draft-action.ts';
import { CreatePromotionSuccessorActionApi } from './apis/create-promotion-successor-action.ts';
import { DisablePromotionActionApi } from './apis/disable-promotion-action.ts';
import { DisableVoucherActionApi } from './apis/disable-voucher-action.ts';
import { EditPromotionDraftActionApi } from './apis/edit-promotion-draft-action.ts';
import { EndPromotionActionApi } from './apis/end-promotion-action.ts';
import { IssuePromotionProofActionApi } from './apis/issue-promotion-proof-action.ts';
import { PreviewPromotionsApi } from './apis/preview-promotions.ts';
import { PromotionDetailApi } from './apis/promotion-detail.ts';
import { ProvisionVoucherActionApi } from './apis/provision-voucher-action.ts';
import { PublishPromotionActionApi } from './apis/publish-promotion-action.ts';
import { ReadPromotionPoliciesApi } from './apis/read-promotion-policies.ts';
import { ReadPromotionsApi } from './apis/read-promotions.ts';
import { ReadVouchersApi } from './apis/read-vouchers.ts';
import { ResolveVoucherCodeApi } from '@app/promotion-contracts/resolve-voucher-code';
import { RetirePromotionActionApi } from './apis/retire-promotion-action.ts';
import { SetBasisPolicyActionApi } from './apis/set-basis-policy-action.ts';
import { SetCartRankingActionApi } from './apis/set-cart-ranking-action.ts';
import { SetShippingRankingActionApi } from './apis/set-shipping-ranking-action.ts';
import { VoucherDetailApi } from './apis/voucher-detail.ts';
// </generated-governed-http-api-imports>

export type OperationContext = MicroVerticalOperationContext;
export const promotionMarkerSchema = Schema.Struct({
  ...MicroVerticalBuildMarkerSchema.fields,
  kind: Schema.Literal('microvertical-delivery-unit'),
  schemaVersion: Schema.Literal(1),
});
export const promotionReadinessSchema = Schema.Struct({
  ...MicroVerticalReadinessSchema.fields,
  marker: promotionMarkerSchema,
});
export type PromotionReadiness = typeof promotionReadinessSchema.Type;
export const promotionFoundationApi = HttpApi.make('PromotionApiFoundation').add(
  HttpApiGroup.make('foundation').add(
    HttpApiEndpoint.get('readiness', '/promotion/readiness', { success: promotionReadinessSchema }),
  ),
);

export const promotionApi = HttpApi.make('PromotionApi')
  .addHttpApi(promotionFoundationApi)
  .addHttpApi(OwnerActionApprovalApi)
  // <generated-governed-http-api-additions>
  .addHttpApi(AdmitPurchaseCandidateApi)
  .addHttpApi(ConfirmVoucherChoicesApi)
  .addHttpApi(CreatePromotionDraftActionApi)
  .addHttpApi(CreatePromotionSuccessorActionApi)
  .addHttpApi(DisablePromotionActionApi)
  .addHttpApi(DisableVoucherActionApi)
  .addHttpApi(EditPromotionDraftActionApi)
  .addHttpApi(EndPromotionActionApi)
  .addHttpApi(IssuePromotionProofActionApi)
  .addHttpApi(PreviewPromotionsApi)
  .addHttpApi(PromotionDetailApi)
  .addHttpApi(ProvisionVoucherActionApi)
  .addHttpApi(PublishPromotionActionApi)
  .addHttpApi(ReadPromotionPoliciesApi)
  .addHttpApi(ReadPromotionsApi)
  .addHttpApi(ReadVouchersApi)
  .addHttpApi(ResolveVoucherCodeApi)
  .addHttpApi(RetirePromotionActionApi)
  .addHttpApi(SetBasisPolicyActionApi)
  .addHttpApi(SetCartRankingActionApi)
  .addHttpApi(SetShippingRankingActionApi)
  .addHttpApi(VerifyPromotionProofApi)
  .addHttpApi(VoucherDetailApi)
  // </generated-governed-http-api-additions>
  .annotate(HttpApi.ParseOptions, { onExcessProperty: 'error' })
  .pipe(identity);

export const promotionOperationContexts = {
  readiness: createMicroVerticalOperationContext({
    method: 'GET',
    operationId: 'PromotionApi:promotion:readiness',
    routePath: '/promotion/readiness',
  }),
} satisfies Record<string, OperationContext>;

export const promotionApiContract = {
  apiPrefix: '/promotion-api',
  basePath: '/promotion-api/promotion',
  ownerId: 'promotion',
  readinessPath: '/promotion-api/promotion/readiness',
} as const;
