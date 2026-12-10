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
import { AcceptPaymentTermSourceStatementActionApi } from './apis/accept-payment-term-source-statement-action.ts';
import { ConfigurePaymentTermSourceAuthorityActionApi } from './apis/configure-payment-term-source-authority-action.ts';
import { CorrectPaymentTermActionApi } from './apis/correct-payment-term-action.ts';
import { CreatePaymentTermActionApi } from './apis/create-payment-term-action.ts';
import { CurrentPaymentTermsApi } from '@app/payment-term-catalog-contracts/current-payment-terms';
import { ListPaymentTermsApi } from './apis/list-payment-terms.ts';
import { PaymentTermHistoryApi } from './apis/payment-term-history.ts';
import { PaymentTermSourceRecordHistoryApi } from './apis/payment-term-source-record-history.ts';
import { PaymentTermSourceStatementApi } from './apis/payment-term-source-statement.ts';
import { ReconcilePaymentTermReferenceActionApi } from './apis/reconcile-payment-term-reference-action.ts';
import { RetirePaymentTermActionApi } from './apis/retire-payment-term-action.ts';
// </generated-governed-http-api-imports>

export const paymentTermCatalogMarkerSchema = Schema.Struct({
  ...MicroVerticalBuildMarkerSchema.fields,
  kind: Schema.Literal('microvertical-delivery-unit'),
  schemaVersion: Schema.Literal(1),
});
export type PaymentTermCatalogMarker = typeof paymentTermCatalogMarkerSchema.Type;

export const paymentTermCatalogReadinessSchema = Schema.Struct({
  ...MicroVerticalReadinessSchema.fields,
  marker: paymentTermCatalogMarkerSchema,
});
export type PaymentTermCatalogReadiness = typeof paymentTermCatalogReadinessSchema.Type;

export type OperationContext = MicroVerticalOperationContext;

export const paymentTermCatalogFoundationApi = HttpApi.make('PaymentTermCatalogApiFoundation').add(
  HttpApiGroup.make('foundation').add(
    HttpApiEndpoint.get('readiness', '/payment-term-catalog/readiness', {
      success: paymentTermCatalogReadinessSchema,
    }),
  ),
);

export * from './apis/payment-term-history.ts';

export const paymentTermCatalogApi = HttpApi.make('PaymentTermCatalogApi')
  .addHttpApi(paymentTermCatalogFoundationApi)
  .addHttpApi(OwnerActionApprovalApi)
  // <generated-governed-http-api-additions>
  .addHttpApi(AcceptPaymentTermSourceStatementActionApi)
  .addHttpApi(ConfigurePaymentTermSourceAuthorityActionApi)
  .addHttpApi(CorrectPaymentTermActionApi)
  .addHttpApi(CreatePaymentTermActionApi)
  .addHttpApi(CurrentPaymentTermsApi)
  .addHttpApi(ListPaymentTermsApi)
  .addHttpApi(PaymentTermHistoryApi)
  .addHttpApi(PaymentTermSourceRecordHistoryApi)
  .addHttpApi(PaymentTermSourceStatementApi)
  .addHttpApi(ReconcilePaymentTermReferenceActionApi)
  .addHttpApi(RetirePaymentTermActionApi)
  // </generated-governed-http-api-additions>
  .annotate(HttpApi.ParseOptions, { onExcessProperty: 'error' })
  .pipe(identity);
export const paymentTermCatalogOperationContexts = {
  readiness: createMicroVerticalOperationContext({
    method: 'GET',
    operationId: 'PaymentTermCatalogApi:paymentTermCatalog:readiness',
    routePath: '/payment-term-catalog/readiness',
  }),
} satisfies Record<string, OperationContext>;

export const paymentTermCatalogApiContract = {
  apiPrefix: '/payment-term-catalog-api',
  basePath: '/payment-term-catalog-api/payment-term-catalog',
  ownerId: 'payment-term-catalog',
  readinessPath: '/payment-term-catalog-api/payment-term-catalog/readiness',
} as const;
