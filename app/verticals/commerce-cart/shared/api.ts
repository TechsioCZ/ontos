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
import { CartDeliveryBasisApi } from '@app/commerce-cart-contracts/cart-delivery-basis';
import { CloseCartDraftActionApi } from './apis/close-cart-draft-action.ts';
import { CreateCartDraftActionApi } from './apis/create-cart-draft-action.ts';
import { FinalCartCandidateApi } from '@app/commerce-cart-finalization-contracts/final-cart-candidate';
import { FinalizeCartCandidateActionApi } from './apis/finalize-cart-candidate-action.ts';
import { InitializePopulationAuthorityActionApi } from './apis/initialize-population-authority-action.ts';
import { MarketAffectedUseApi } from '@app/commerce-cart-finalization-contracts/market-affected-use';
import { OpenSelectionImpactBasisApi } from './apis/open-selection-impact-basis.ts';
import { OpenSelectionPopulationApi } from '@app/commerce-cart-contracts/open-selection-population';
import { PreapprovalCartObservationApi } from '@app/commerce-cart-contracts/preapproval-cart-observation';
import { ReviseCartDraftActionApi } from './apis/revise-cart-draft-action.ts';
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
  .addHttpApi(CartDeliveryBasisApi)
  .addHttpApi(CloseCartDraftActionApi)
  .addHttpApi(CreateCartDraftActionApi)
  .addHttpApi(FinalCartCandidateApi)
  .addHttpApi(FinalizeCartCandidateActionApi)
  .addHttpApi(InitializePopulationAuthorityActionApi)
  .addHttpApi(MarketAffectedUseApi)
  .addHttpApi(OpenSelectionImpactBasisApi)
  .addHttpApi(OpenSelectionPopulationApi)
  .addHttpApi(PreapprovalCartObservationApi)
  .addHttpApi(ReviseCartDraftActionApi)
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
