import { PaymentReconciliationGroup } from '@app/payment/payment-gateway-relay';
import { GatewayContextApiGroup } from '@app/shared-contracts';
import { StorefrontClientTokenApiGroup } from '@app/shared-contracts/storefront-client-token';
import { SYMMY_FIXTURE_ROUTES, SYMMY_ROUTES } from '@app/shared-contracts/symmy';
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from '@modern-js/bff-effect/effect-client';
import { OpenApi } from 'effect/http-api';
import {
  symmyCustomerExportReadOptions,
  SymmyCustomersReadQuerySchema,
  SymmyPriceListsReadQuerySchema,
  SymmyProductsReadQuerySchema,
  SymmyRegionsReadQuerySchema,
  SymmySchemaError,
  symmyCodeParams,
  symmyFixtureSubmitOptions,
  symmyJobOptions,
  symmyReadOptions,
  symmySubmitOptions,
  symmyWriteOptions,
} from '../api/symmy/contract.ts';
import { SymmyAuthentication } from '../api/symmy/authentication.ts';
import { SymmyDefectBoundary } from '../api/symmy/defect-boundary.ts';
import { StorefrontClientTokenBoundary } from '../api/auth/storefront-client/boundary.ts';
import { PaymentNotificationBoundary } from '../api/payment-gateway/notification-boundary.ts';
import { PaymentNotificationsGroup } from '../api/payment-gateway/notification-contract.ts';
import { PaymentReconciliationBoundary } from '../api/payment-gateway/reconciliation-boundary.ts';
import { SymmyCustomersResponseSchema } from '../api/symmy/customers-public-contract.ts';
import { SymmyCustomersBatchRequestSchema } from '../api/symmy/customers-batch-request-contract.ts';
import { SymmyCustomerGroupsBatchResponseSchema } from '../api/symmy/customer-groups-batch-public-contract.ts';
import { SymmyCustomerGroupsBatchRequestSchema } from '../api/symmy/customer-groups-batch-request-contract.ts';
import { SymmyGroupCustomersRoutePayloadSchema } from '../api/symmy/group-customers-batch-request-contract.ts';
import { SymmyPriceListsBatchRequestSchema } from '../api/symmy/price-lists-batch-upsert-request-contract.ts';
import { SymmyPriceListPricesBatchRequestSchema } from '../api/symmy/price-lists-prices-batch-request-contract.ts';
import { SymmyPriceListsResponseSchema } from '../api/symmy/price-lists-public-contract.ts';
import { SymmyProductsBatchPayloadSchema } from '../api/symmy/products-batch-request-contract.ts';
import { SymmyProductsSuccessSchema } from '../api/symmy/products-public-contract.ts';
import { SymmyRegionsSuccessSchema } from '../api/symmy/regions-public-contract.ts';
import { SymmyStockBatchResponseSchema } from '../api/symmy/stock-batch-public-contract.ts';
import { SymmyStockBatchRequestSchema } from '../api/symmy/stock-batch-request-contract.ts';
import {
  SymmyDemoOrderErpImportErrors,
  SymmyDemoOrderErpImportRequestSchema,
  SymmyDemoOrderErpImportResponseSchema,
  SymmyDemoOrderIdSchema,
  SymmyDemoOrderNotFoundProblemSchema,
  SymmyDemoOrderResponseSchema,
  SymmyDemoOrdersFilterProblemSchema,
  SymmyDemoOrdersResponseSchema,
  SymmyDemoOrdersUrlQuerySchema,
} from '../api/symmy/demo-orders-contract.ts';
import {
  SymmyDemoOrderErpStateErrors,
  SymmyDemoOrderErpStateRequestSchema,
  SymmyDemoOrderErpStateResponseSchema,
} from '../api/symmy/demo-order-erp-state-contract.ts';
import {
  SymmyDemoOrderErpDocumentErrors,
  SymmyDemoOrderErpDocumentRequestSchema,
  SymmyDemoOrderErpDocumentResponseSchema,
} from '../api/symmy/demo-order-erp-documents-contract.ts';
import {
  SymmyDemoCatalogBatchResponseSchema,
  SymmyDemoCatalogRevisionResponseSchema,
  SymmyDemoCategoriesBatchRequestSchema,
  SymmyDemoMediaUploadRequestSchema,
  SymmyDemoProductsBatchRequestSchema,
  SymmyDemoProductLookupSchema,
  SymmyDemoProductUpdatesSchema,
  SymmyDemoCatalogWriteErrors,
} from '../api/symmy/demo-catalog-contract.ts';
import { Schema } from 'effect';
import { ShellAuthenticationApi as ShellBrowserApi } from './browser-api.ts';
import { PublicMediaGroup } from './public-media-api.ts';

// Every request, response and error shape below is a Schema.* value declared in `../api/symmy/*contract.ts`;
// this module only wires those schemas to the Symmy routes.
const nativeSymmyPath = (path: `/${string}`): `/${string}` =>
  `/${path.slice(1).replace('{code}', ':code').replace('{id}', ':id')}`;

const adminCustomerExportEndpoint = HttpApiEndpoint.get(
  'adminCustomerExport',
  SYMMY_ROUTES.adminCustomerExport.path,
  symmyCustomerExportReadOptions,
);
const adminCustomersEndpoint = HttpApiEndpoint.get('adminCustomers', SYMMY_ROUTES.adminCustomers.path, {
  ...symmyReadOptions,
  query: SymmyCustomersReadQuerySchema,
  success: SymmyCustomersResponseSchema,
});
const adminProductsEndpoint = HttpApiEndpoint.get('adminProducts', SYMMY_ROUTES.adminProducts.path, {
  ...symmyReadOptions,
  query: SymmyProductsReadQuerySchema,
  success: SymmyProductsSuccessSchema,
});
const adminRegionsEndpoint = HttpApiEndpoint.get('adminRegions', SYMMY_ROUTES.adminRegions.path, {
  ...symmyReadOptions,
  query: SymmyRegionsReadQuerySchema,
  success: SymmyRegionsSuccessSchema,
});
const customerGroupCustomersBatchEndpoint = HttpApiEndpoint.post(
  'customerGroupCustomersBatch',
  nativeSymmyPath(SYMMY_ROUTES.customerGroupCustomersBatch.path),
  { ...symmySubmitOptions, params: symmyCodeParams, payload: SymmyGroupCustomersRoutePayloadSchema },
);
const customerGroupsBatchEndpoint = HttpApiEndpoint.post('customerGroupsBatch', SYMMY_ROUTES.customerGroupsBatch.path, {
  ...symmyWriteOptions,
  payload: SymmyCustomerGroupsBatchRequestSchema,
  success: SymmyCustomerGroupsBatchResponseSchema,
});
const customersBatchEndpoint = HttpApiEndpoint.post('customersBatch', SYMMY_ROUTES.customersBatch.path, {
  ...symmySubmitOptions,
  payload: SymmyCustomersBatchRequestSchema,
});
const inventoryStockBatchEndpoint = HttpApiEndpoint.post('inventoryStockBatch', SYMMY_ROUTES.inventoryStockBatch.path, {
  ...symmyWriteOptions,
  payload: SymmyStockBatchRequestSchema,
  success: SymmyStockBatchResponseSchema,
});
const jobEndpoint = HttpApiEndpoint.get('job', nativeSymmyPath(SYMMY_ROUTES.job.path), symmyJobOptions);
const priceListPricesBatchEndpoint = HttpApiEndpoint.post(
  'priceListPricesBatch',
  SYMMY_ROUTES.priceListPricesBatch.path,
  { ...symmySubmitOptions, payload: SymmyPriceListPricesBatchRequestSchema },
);
const priceListsEndpoint = HttpApiEndpoint.get('priceLists', SYMMY_ROUTES.priceLists.path, {
  ...symmyReadOptions,
  query: SymmyPriceListsReadQuerySchema,
  success: SymmyPriceListsResponseSchema,
});
const priceListsBatchUpsertEndpoint = HttpApiEndpoint.post(
  'priceListsBatchUpsert',
  SYMMY_ROUTES.priceListsBatchUpsert.path,
  { ...symmySubmitOptions, payload: SymmyPriceListsBatchRequestSchema },
);
const productsBatchEndpoint = HttpApiEndpoint.post('productsBatch', SYMMY_ROUTES.productsBatch.path, {
  ...symmySubmitOptions,
  payload: SymmyProductsBatchPayloadSchema,
});

const demoOrdersEndpoint = HttpApiEndpoint.get('demoOrders', '/api/symmy/v1/orders', {
  ...symmyReadOptions,
  error: [...symmyReadOptions.error, SymmyDemoOrdersFilterProblemSchema],
  query: SymmyDemoOrdersUrlQuerySchema,
  success: SymmyDemoOrdersResponseSchema,
});
const demoCatalogRevisionEndpoint = HttpApiEndpoint.get('demoCatalogRevision', '/api/symmy/v1/catalog/revision', {
  ...symmyReadOptions,
  success: SymmyDemoCatalogRevisionResponseSchema,
});
const demoOrderEndpoint = HttpApiEndpoint.get('demoOrder', '/api/symmy/v1/orders/:id', {
  ...symmyReadOptions,
  error: [...symmyReadOptions.error, SymmyDemoOrderNotFoundProblemSchema],
  params: Schema.Struct({ id: SymmyDemoOrderIdSchema }),
  success: SymmyDemoOrderResponseSchema,
});
const demoOrderErpImportEndpoint = HttpApiEndpoint.post('demoOrderErpImport', '/api/symmy/v1/orders/:id/erp-import', {
  ...symmyWriteOptions,
  error: SymmyDemoOrderErpImportErrors,
  params: Schema.Struct({ id: SymmyDemoOrderIdSchema }),
  payload: SymmyDemoOrderErpImportRequestSchema,
  success: SymmyDemoOrderErpImportResponseSchema,
});
const demoOrderErpStateEndpoint = HttpApiEndpoint.post('demoOrderErpState', '/api/symmy/v1/orders/:id/erp-state', {
  ...symmyWriteOptions,
  error: SymmyDemoOrderErpStateErrors,
  params: Schema.Struct({ id: SymmyDemoOrderIdSchema }),
  payload: SymmyDemoOrderErpStateRequestSchema,
  success: SymmyDemoOrderErpStateResponseSchema,
});
const demoOrderErpDocumentEndpoint = HttpApiEndpoint.post(
  'demoOrderErpDocument',
  '/api/symmy/v1/orders/:id/erp-documents',
  {
    ...symmyWriteOptions,
    error: SymmyDemoOrderErpDocumentErrors,
    params: Schema.Struct({ id: SymmyDemoOrderIdSchema }),
    payload: SymmyDemoOrderErpDocumentRequestSchema,
    success: SymmyDemoOrderErpDocumentResponseSchema,
  },
);
const demoCategoriesEndpoint = HttpApiEndpoint.post('demoCategories', '/api/symmy/v1/categories/batch', {
  ...symmyWriteOptions,
  error: SymmyDemoCatalogWriteErrors,
  payload: SymmyDemoCategoriesBatchRequestSchema,
  success: SymmyDemoCatalogBatchResponseSchema,
});
const demoCatalogLookupEndpoint = HttpApiEndpoint.get('demoCatalogLookup', '/api/symmy/v1/catalog/products', {
  ...symmyReadOptions,
  query: SymmyDemoProductLookupSchema,
  success: SymmyDemoCatalogRevisionResponseSchema,
});
const demoCatalogUpdatesEndpoint = HttpApiEndpoint.post(
  'demoCatalogUpdates',
  '/api/symmy/v1/catalog/products/update-batch',
  {
    ...symmyWriteOptions,
    error: SymmyDemoCatalogWriteErrors,
    payload: SymmyDemoProductUpdatesSchema,
    success: SymmyDemoCatalogBatchResponseSchema,
  },
);
const demoCatalogProductsEndpoint = HttpApiEndpoint.post(
  'demoCatalogProducts',
  '/api/symmy/v1/catalog/products/batch',
  {
    ...symmyWriteOptions,
    error: SymmyDemoCatalogWriteErrors,
    payload: SymmyDemoProductsBatchRequestSchema,
    success: SymmyDemoCatalogBatchResponseSchema,
  },
);
const demoMediaEndpoint = HttpApiEndpoint.post('demoMedia', '/api/symmy/v1/products/media', {
  ...symmyWriteOptions,
  error: SymmyDemoCatalogWriteErrors,
  payload: SymmyDemoMediaUploadRequestSchema,
  success: SymmyDemoCatalogBatchResponseSchema,
});

const assortmentRulesFixtureBatchEndpoint = HttpApiEndpoint.post(
  'assortmentRulesFixtureBatch',
  SYMMY_FIXTURE_ROUTES.assortmentRulesFixtureBatch.path,
  symmyFixtureSubmitOptions,
);

const sellerVatDeclarationsFixtureBatchEndpoint = HttpApiEndpoint.post(
  'sellerVatDeclarationsFixtureBatch',
  SYMMY_FIXTURE_ROUTES.sellerVatDeclarationsFixtureBatch.path,
  symmyFixtureSubmitOptions,
);

type SymmyAuthenticatedEndpoints = HttpApiEndpoint.AddMiddleware<
  HttpApiEndpoint.AddMiddleware<
    | typeof adminCustomerExportEndpoint
    | typeof adminCustomersEndpoint
    | typeof adminProductsEndpoint
    | typeof adminRegionsEndpoint
    | typeof assortmentRulesFixtureBatchEndpoint
    | typeof customerGroupCustomersBatchEndpoint
    | typeof customerGroupsBatchEndpoint
    | typeof customersBatchEndpoint
    | typeof demoOrdersEndpoint
    | typeof demoOrderEndpoint
    | typeof demoOrderErpImportEndpoint
    | typeof demoOrderErpStateEndpoint
    | typeof demoOrderErpDocumentEndpoint
    | typeof demoCategoriesEndpoint
    | typeof demoCatalogLookupEndpoint
    | typeof demoCatalogUpdatesEndpoint
    | typeof demoCatalogProductsEndpoint
    | typeof demoCatalogRevisionEndpoint
    | typeof demoMediaEndpoint
    | typeof inventoryStockBatchEndpoint
    | typeof jobEndpoint
    | typeof priceListPricesBatchEndpoint
    | typeof priceListsEndpoint
    | typeof priceListsBatchUpsertEndpoint
    | typeof productsBatchEndpoint
    | typeof sellerVatDeclarationsFixtureBatchEndpoint,
    SymmySchemaError
  >,
  SymmyAuthentication
>;
type SymmyIngressEndpoints = HttpApiEndpoint.AddMiddleware<SymmyAuthenticatedEndpoints, SymmyDefectBoundary>;

export interface SymmyIngressGroupContract extends HttpApiGroup.HttpApiGroup<'symmy', SymmyIngressEndpoints> {
  readonly identifier: 'symmy';
}

/** Internal fixture inputs and outputs. The real wire DTO and governed owner response require their own acceptance. */
export const SymmyIngressGroup: SymmyIngressGroupContract = HttpApiGroup.make('symmy')
  // Every failing field is collected, so one refused request tells the integrator all of them.
  .annotate(HttpApi.PayloadParseOptions, { errors: 'all', onExcessProperty: 'error' })
  .annotate(HttpApi.QueryParseOptions, { errors: 'all', onExcessProperty: 'error' })
  // Shell's OpenAPI describes endpoints callable through the normal Shell mount.
  .annotate(OpenApi.Exclude, true)
  .add(
    adminCustomerExportEndpoint,
    adminCustomersEndpoint,
    adminProductsEndpoint,
    adminRegionsEndpoint,
    assortmentRulesFixtureBatchEndpoint,
    customerGroupCustomersBatchEndpoint,
    customerGroupsBatchEndpoint,
    customersBatchEndpoint,
    demoOrdersEndpoint,
    demoOrderEndpoint,
    demoOrderErpImportEndpoint,
    demoOrderErpStateEndpoint,
    demoOrderErpDocumentEndpoint,
    demoCategoriesEndpoint,
    demoCatalogLookupEndpoint,
    demoCatalogUpdatesEndpoint,
    demoCatalogProductsEndpoint,
    demoCatalogRevisionEndpoint,
    demoMediaEndpoint,
    inventoryStockBatchEndpoint,
    jobEndpoint,
    priceListPricesBatchEndpoint,
    priceListsEndpoint,
    priceListsBatchUpsertEndpoint,
    productsBatchEndpoint,
    sellerVatDeclarationsFixtureBatchEndpoint,
  )
  .middleware(SymmySchemaError)
  .middleware(SymmyAuthentication)
  .middleware(SymmyDefectBoundary);

// The BFF entry and its handlers use this canonical server contract. Browser clients use browser-api.ts.
export const ShellAuthenticationApi = HttpApi.make('shellAuthenticationApi')
  .add(ShellBrowserApi.groups.authentication)
  .add(ShellBrowserApi.groups.identity)
  .add(ShellBrowserApi.groups.composition)
  .add(ShellBrowserApi.groups.legalEntities)
  .add(ShellBrowserApi.groups.tenants)
  .add(ShellBrowserApi.groups.resources)
  // @ontos-codesmith-core-read-server-api-groups:start

  // @ontos-core-read legal-entity-detail
  .add(ShellBrowserApi.groups.coreReadLegalEntityDetail)

  // @ontos-core-read asset-metadata
  .add(ShellBrowserApi.groups.coreReadAssetMetadata)

  // @ontos-core-read tenant-theme
  .add(ShellBrowserApi.groups.coreReadTenantTheme)
  // @ontos-codesmith-core-read-server-api-groups:end

  // @ontos-codesmith-core-action-server-api-groups:start

  // @ontos-core-action rename-display-filename
  .add(ShellBrowserApi.groups.coreActionRenameDisplayFilename)

  // @ontos-core-action confirm-asset
  .add(ShellBrowserApi.groups.coreActionConfirmAsset)

  // @ontos-core-action upload-asset
  .add(ShellBrowserApi.groups.coreActionUploadAsset)

  // @ontos-core-action save-tenant-theme
  .add(ShellBrowserApi.groups.coreActionSaveTenantTheme)

  // @ontos-core-action attach-tenant-theme
  .add(ShellBrowserApi.groups.coreActionAttachTenantTheme)

  // @ontos-core-action change-document-link
  .add(ShellBrowserApi.groups.coreActionChangeDocumentLink)

  // @ontos-core-action grant-public-use
  .add(ShellBrowserApi.groups.coreActionGrantPublicUse)

  // @ontos-core-action revoke-public-use
  .add(ShellBrowserApi.groups.coreActionRevokePublicUse)
  // @ontos-codesmith-core-action-server-api-groups:end
  .add(ShellBrowserApi.groups.coreMediaDownload)
  .add(ShellBrowserApi.groups.coreMediaDocumentDownload)
  .add(ShellBrowserApi.groups.coreMediaModuleIngest)
  .add(ShellBrowserApi.groups.coreHostedOperations)
  .add(ShellBrowserApi.groups.agentPlatform)
  .add(ShellBrowserApi.groups.peopleAdministration)
  .add(ShellBrowserApi.groups.oauthConnectionsAdmin)
  .add(ShellBrowserApi.groups.coreMediaUpload)
  .add(ShellBrowserApi.groups.coreMediaDisposal)
  // Published images (D27): the one anonymous Core Media route, checked by the public media boundary.
  .add(PublicMediaGroup)
  .add(GatewayContextApiGroup)
  .add(ShellBrowserApi.groups.apiKeyGatewayRead)
  .add(ShellBrowserApi.groups.documentGateway)
  .add(ShellBrowserApi.groups.documentContext)
  .add(ShellBrowserApi.groups.externalIdentity)
  .add(ShellBrowserApi.groups.emailReceipts)
  .add(ShellBrowserApi.groups.emailPreviews)
  .add(ShellBrowserApi.groups.oauthConnect)
  .add(ShellBrowserApi.groups.accessAdminRoles)
  .add(ShellBrowserApi.groups.accessAdminPeople)
  .add(ShellBrowserApi.groups.accessAdminChanges)
  .add(ShellBrowserApi.groups.accessAdminApprovals)
  .add(ShellBrowserApi.groups.accessAdminExplain)
  .add(ShellBrowserApi.groups.accessAdminNavigation)
  .add(SymmyIngressGroup)
  // Payment gateway relay (#1157): typed PSP notification and reconciliation driver ingress.
  .add(PaymentNotificationsGroup.middleware(PaymentNotificationBoundary))
  // The reconciliation driver is not part of Shell's callable OpenAPI surface.
  .add(PaymentReconciliationGroup.annotate(OpenApi.Exclude, true).middleware(PaymentReconciliationBoundary))
  // OAuth 2.0 Client Credentials of the Commerce Storefront API (#1417): server-to-server only, never a browser call.
  .add(StorefrontClientTokenApiGroup.middleware(StorefrontClientTokenBoundary));
