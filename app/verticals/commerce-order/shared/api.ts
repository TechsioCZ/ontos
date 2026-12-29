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
import { AcceptedOrdersApi } from './apis/accepted-orders.ts';
import { BuyerInvoicesApi } from '@app/commerce-order-contracts/buyer-invoices';
import { CancelOrderCommitmentActionApi } from './apis/cancel-order-commitment-action.ts';
import { CommitOrderActionApi } from './apis/commit-order-action.ts';
import { CommittedOrderApprovalEvidenceApi } from '@app/commerce-order-contracts/committed-order-approval-evidence';
import { CompleteOrderApprovalConsumptionActionApi } from './apis/complete-order-approval-consumption-action.ts';
import { CompleteOrderPreparationActionApi } from './apis/complete-order-preparation-action.ts';
import { ImportOrderInvoicesActionApi } from './apis/import-order-invoices-action.ts';
import { MarketAffectedUseApi } from '@app/commerce-order-contracts/market-affected-use';
import { OrderCommitmentStateApi } from './apis/order-commitment-state.ts';
import { OrderDetailApi } from './apis/order-detail.ts';
import { OrderFinalizationWorkApi } from './apis/order-finalization-work.ts';
import { OrderSummariesApi } from './apis/order-summaries.ts';
import { PreparedOrderApprovalBindingApi } from '@app/commerce-order-contracts/prepared-order-approval-binding';
import { PreparedOrderPricingBindingApi } from '@app/commerce-order-contracts/prepared-order-pricing-binding';
import { PrepareOrderCommitmentActionApi } from './apis/prepare-order-commitment-action.ts';
import { ReceiveOrderSubmissionActionApi } from './apis/receive-order-submission-action.ts';
import { ReconcileOrderApprovalActionApi } from './apis/reconcile-order-approval-action.ts';
import { RecordOrderProofSetActionApi } from './apis/record-order-proof-set-action.ts';
import { RecordPrecommitFailureActionApi } from './apis/record-precommit-failure-action.ts';
import { RevalidateOrderCommitmentActionApi } from './apis/revalidate-order-commitment-action.ts';
import { VerifyOrderCommitmentBindingApi } from '@app/commerce-order-contracts/verify-order-commitment-binding';
// </generated-governed-http-api-imports>

export const commerceOrderMarkerSchema = Schema.Struct({
  ...MicroVerticalBuildMarkerSchema.fields,
  kind: Schema.Literal('microvertical-delivery-unit'),
  schemaVersion: Schema.Literal(1),
});
export type CommerceOrderMarker = typeof commerceOrderMarkerSchema.Type;

export const commerceOrderReadinessSchema = Schema.Struct({
  ...MicroVerticalReadinessSchema.fields,
  marker: commerceOrderMarkerSchema,
});
export type CommerceOrderReadiness = typeof commerceOrderReadinessSchema.Type;

export type OperationContext = MicroVerticalOperationContext;

export const commerceOrderFoundationApi = HttpApi.make('CommerceOrderApiFoundation').add(
  HttpApiGroup.make('foundation').add(
    HttpApiEndpoint.get('readiness', '/commerce-order/readiness', { success: commerceOrderReadinessSchema }),
  ),
);

export const commerceOrderApi = HttpApi.make('CommerceOrderApi')
  .addHttpApi(commerceOrderFoundationApi)
  .addHttpApi(OwnerActionApprovalApi)
  // <generated-governed-http-api-additions>
  .addHttpApi(AcceptedOrdersApi)
  .addHttpApi(BuyerInvoicesApi)
  .addHttpApi(CancelOrderCommitmentActionApi)
  .addHttpApi(CommitOrderActionApi)
  .addHttpApi(CommittedOrderApprovalEvidenceApi)
  .addHttpApi(CompleteOrderApprovalConsumptionActionApi)
  .addHttpApi(CompleteOrderPreparationActionApi)
  .addHttpApi(ImportOrderInvoicesActionApi)
  .addHttpApi(MarketAffectedUseApi)
  .addHttpApi(OrderCommitmentStateApi)
  .addHttpApi(OrderDetailApi)
  .addHttpApi(OrderFinalizationWorkApi)
  .addHttpApi(OrderSummariesApi)
  .addHttpApi(PreparedOrderApprovalBindingApi)
  .addHttpApi(PreparedOrderPricingBindingApi)
  .addHttpApi(PrepareOrderCommitmentActionApi)
  .addHttpApi(ReceiveOrderSubmissionActionApi)
  .addHttpApi(ReconcileOrderApprovalActionApi)
  .addHttpApi(RecordOrderProofSetActionApi)
  .addHttpApi(RecordPrecommitFailureActionApi)
  .addHttpApi(RevalidateOrderCommitmentActionApi)
  .addHttpApi(VerifyOrderCommitmentBindingApi)
  // </generated-governed-http-api-additions>
  .annotate(HttpApi.ParseOptions, { onExcessProperty: 'error' })
  .pipe(identity);

export const commerceOrderOperationContexts = {
  readiness: createMicroVerticalOperationContext({
    method: 'GET',
    operationId: 'CommerceOrderApi:commerceOrder:readiness',
    routePath: '/commerce-order/readiness',
  }),
} satisfies Record<string, OperationContext>;

export const commerceOrderApiContract = {
  apiPrefix: '/commerce-order-api',
  basePath: '/commerce-order-api/commerce-order',
  ownerId: 'commerce-order',
  readinessPath: '/commerce-order-api/commerce-order/readiness',
} as const;
