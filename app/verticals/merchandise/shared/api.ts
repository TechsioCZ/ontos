import { OwnerActionApprovalApi } from '@app/core-runtime/access/approvals/owner-api';
import { HttpApi, HttpApiEndpoint, HttpApiGroup, Schema } from '@modern-js/bff-effect/effect-client';
import {
  MicroVerticalBuildMarkerSchema,
  MicroVerticalReadinessSchema,
  createMicroVerticalOperationContext,
} from '@modern-js/bff-effect/microvertical-api';
import type { MicroVerticalReadiness, MicroVerticalOperationContext } from '@modern-js/bff-effect/microvertical-api';
import { identity } from 'effect';

// <generated-governed-http-api-imports>
import { AgentReviewApi } from './apis/agent-review.ts';
import { ApplyCommandActionApi } from './apis/apply-command-action.ts';
import { BootstrapPlaygroundCatalogActionApi } from './apis/bootstrap-playground-catalog-action.ts';
import { ChangeOrderStatusActionApi } from './apis/change-order-status-action.ts';
import { ChangeProductImagesActionApi } from './apis/change-product-images-action.ts';
import { CleanupDemoActionApi } from './apis/cleanup-demo-action.ts';
import { DemoCatalogRevisionApi } from './apis/demo-catalog-revision.ts';
import { DemoOrderExportApi } from './apis/demo-order-export.ts';
import { HomepageSectionsApi } from './apis/homepage-sections.ts';
import { HomepageSectionsPreviewApi } from './apis/homepage-sections-preview.ts';
import { HomepageSectionVariantsApi } from './apis/homepage-section-variants.ts';
import { ImportSourceCatalogActionApi } from './apis/import-source-catalog-action.ts';
import { ManageCatalogActionApi } from './apis/manage-catalog-action.ts';
import { ManageHomepageSectionsActionApi } from './apis/manage-homepage-sections-action.ts';
import { ManageMarketsActionApi } from './apis/manage-markets-action.ts';
import { MediaApi } from './apis/media.ts';
import { OrderDetailApi } from './apis/order-detail.ts';
import { PlaceStorefrontOrderActionApi } from './apis/place-storefront-order-action.ts';
import { ProductDetailApi } from './apis/product-detail.ts';
import { ProposeOrderChangesActionApi } from './apis/propose-order-changes-action.ts';
import { RecordOrderErpImportActionApi } from './apis/record-order-erp-import-action.ts';
import { RecordsApi } from './apis/records.ts';
import { RecordStockMovementActionApi } from './apis/record-stock-movement-action.ts';
import { ResolvedHomepageSectionsApi } from './apis/resolved-homepage-sections.ts';
import { ReviewOrderChangesActionApi } from './apis/review-order-changes-action.ts';
import { VariantSalesRankingApi } from './apis/variant-sales-ranking.ts';
// </generated-governed-http-api-imports>

export type MerchandiseReadiness = MicroVerticalReadiness;
export const merchandiseMarkerSchema = Schema.Struct({
  ...MicroVerticalBuildMarkerSchema.fields,
  kind: Schema.Literal('microvertical-delivery-unit'),
  schemaVersion: Schema.Literal(1),
});
export const merchandiseReadinessSchema = Schema.Struct({
  ...MicroVerticalReadinessSchema.fields,
  marker: merchandiseMarkerSchema,
});

export type OperationContext = MicroVerticalOperationContext;

export const merchandiseFoundationApi = HttpApi.make('MerchandiseApiFoundation').add(
  HttpApiGroup.make('foundation').add(
    HttpApiEndpoint.get('readiness', '/merchandise/readiness', { success: merchandiseReadinessSchema }),
  ),
);

export const merchandiseApi = HttpApi.make('MerchandiseApi')
  .addHttpApi(merchandiseFoundationApi)
  .addHttpApi(OwnerActionApprovalApi)
  // <generated-governed-http-api-additions>
  .addHttpApi(AgentReviewApi)
  .addHttpApi(ApplyCommandActionApi)
  .addHttpApi(BootstrapPlaygroundCatalogActionApi)
  .addHttpApi(ChangeOrderStatusActionApi)
  .addHttpApi(ChangeProductImagesActionApi)
  .addHttpApi(CleanupDemoActionApi)
  .addHttpApi(DemoCatalogRevisionApi)
  .addHttpApi(DemoOrderExportApi)
  .addHttpApi(HomepageSectionsApi)
  .addHttpApi(HomepageSectionsPreviewApi)
  .addHttpApi(HomepageSectionVariantsApi)
  .addHttpApi(ImportSourceCatalogActionApi)
  .addHttpApi(ManageCatalogActionApi)
  .addHttpApi(ManageHomepageSectionsActionApi)
  .addHttpApi(ManageMarketsActionApi)
  .addHttpApi(MediaApi)
  .addHttpApi(OrderDetailApi)
  .addHttpApi(PlaceStorefrontOrderActionApi)
  .addHttpApi(ProductDetailApi)
  .addHttpApi(ProposeOrderChangesActionApi)
  .addHttpApi(RecordOrderErpImportActionApi)
  .addHttpApi(RecordsApi)
  .addHttpApi(RecordStockMovementActionApi)
  .addHttpApi(ResolvedHomepageSectionsApi)
  .addHttpApi(ReviewOrderChangesActionApi)
  .addHttpApi(VariantSalesRankingApi)
  // </generated-governed-http-api-additions>
  .annotate(HttpApi.ParseOptions, { onExcessProperty: 'error' })
  .pipe(identity);

export const merchandiseOperationContexts = {
  readiness: createMicroVerticalOperationContext({
    method: 'GET',
    operationId: 'MerchandiseApi:foundation:readiness',
    routePath: '/merchandise/readiness',
  }),
} satisfies Record<string, OperationContext>;

export const merchandiseApiContract = {
  apiPrefix: '/merchandise-api',
  basePath: '/merchandise-api/merchandise',
  ownerId: 'merchandise',
  readinessPath: '/merchandise-api/merchandise/readiness',
} as const;
