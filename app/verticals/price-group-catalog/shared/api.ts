import { OwnerActionApprovalApi } from '@app/core-runtime/access/approvals/owner-api';
import { identity } from 'effect';
import {
  MicroVerticalBuildMarkerSchema,
  MicroVerticalReadinessSchema,
  createMicroVerticalOperationContext,
} from '@modern-js/bff-effect/microvertical-api';
import type { MicroVerticalOperationContext } from '@modern-js/bff-effect/microvertical-api';
import { HttpApi, HttpApiEndpoint, HttpApiGroup, HttpApiSchema, Schema } from '@modern-js/bff-effect/effect-client';

// <generated-governed-http-api-imports>
import { CreatePriceGroupActionApi } from './apis/create-price-group-action.ts';
import { CreatePriceGroupDefinitionRevisionActionApi } from './apis/create-price-group-definition-revision-action.ts';
import { ListPriceGroupsApi } from './apis/list-price-groups.ts';
import { PriceGroupCatalogHeadApi } from './apis/price-group-catalog-head.ts';
import { PriceGroupDefinitionApi } from '@app/price-group-catalog-contracts/price-group-definition';
import { PriceGroupResultLookupApi } from './apis/price-group-result-lookup.ts';
import { PriceGroupSourceAssociationsApi } from './apis/price-group-source-associations.ts';
import { RetirePriceGroupActionApi } from './apis/retire-price-group-action.ts';
import { ValidatePriceGroupCompatibilityApi } from '@app/price-group-catalog-contracts/validate-price-group-compatibility';
// </generated-governed-http-api-imports>

export const priceGroupCatalogMarkerSchema = Schema.Struct({
  ...MicroVerticalBuildMarkerSchema.fields,
  kind: Schema.Literal('microvertical-delivery-unit'),
  schemaVersion: Schema.Literal(1),
});
export type PriceGroupCatalogMarker = typeof priceGroupCatalogMarkerSchema.Type;

export const priceGroupCatalogItemSchema = Schema.Struct({
  id: Schema.String,
  marker: priceGroupCatalogMarkerSchema,
  title: Schema.String,
});
export type PriceGroupCatalogItem = typeof priceGroupCatalogItemSchema.Type;

export const priceGroupCatalogReadinessSchema = Schema.Struct({
  ...MicroVerticalReadinessSchema.fields,
  marker: priceGroupCatalogMarkerSchema,
});
export type PriceGroupCatalogReadiness = typeof priceGroupCatalogReadinessSchema.Type;

export const priceGroupCatalogCreatePayloadSchema = Schema.Struct({
  title: Schema.String,
});
export type PriceGroupCatalogCreatePayload = typeof priceGroupCatalogCreatePayloadSchema.Type;

export interface PriceGroupCatalogListResponse {
  readonly items: readonly PriceGroupCatalogItem[];
}

export interface PriceGroupCatalogCreateResponse {
  readonly item: PriceGroupCatalogItem;
}

export const priceGroupCatalogNotFoundSchema = Schema.TaggedStruct('PriceGroupCatalogNotFound', {
  id: Schema.String,
}).pipe(HttpApiSchema.status(404));
export type PriceGroupCatalogNotFound = typeof priceGroupCatalogNotFoundSchema.Type;

export type OperationContext = MicroVerticalOperationContext;

export const priceGroupCatalogFoundationApi = HttpApi.make('PriceGroupCatalogApiFoundation').add(
  HttpApiGroup.make('foundation').add(
    HttpApiEndpoint.get('readiness', '/price-group-catalog/readiness', {
      success: priceGroupCatalogReadinessSchema,
    }),
  ),
);

export const priceGroupCatalogApi = HttpApi.make('PriceGroupCatalogApi')
  .addHttpApi(priceGroupCatalogFoundationApi)
  .addHttpApi(OwnerActionApprovalApi)
  // <generated-governed-http-api-additions>
  .addHttpApi(CreatePriceGroupActionApi)
  .addHttpApi(CreatePriceGroupDefinitionRevisionActionApi)
  .addHttpApi(ListPriceGroupsApi)
  .addHttpApi(PriceGroupCatalogHeadApi)
  .addHttpApi(PriceGroupDefinitionApi)
  .addHttpApi(PriceGroupResultLookupApi)
  .addHttpApi(PriceGroupSourceAssociationsApi)
  .addHttpApi(RetirePriceGroupActionApi)
  .addHttpApi(ValidatePriceGroupCompatibilityApi)
  // </generated-governed-http-api-additions>
  .annotate(HttpApi.ParseOptions, { onExcessProperty: 'error' })
  .pipe(identity);

export const priceGroupCatalogOperationContexts = {
  readiness: createMicroVerticalOperationContext({
    method: 'GET',
    operationId: 'PriceGroupCatalogApi:priceGroupCatalog:readiness',
    routePath: '/price-group-catalog/readiness',
  }),
} satisfies Record<string, OperationContext>;

export const priceGroupCatalogApiContract = {
  apiPrefix: '/price-group-catalog-api',
  basePath: '/price-group-catalog-api/price-group-catalog',
  ownerId: 'price-group-catalog',
  readinessPath: '/price-group-catalog-api/price-group-catalog/readiness',
} as const;
