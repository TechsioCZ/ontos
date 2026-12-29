// <generated-governed-http-api-imports>
import { ContextChannelApi } from '@app/commerce-storefront-api-contracts/context';
import { CounterpartyAccessChangeChannelApi } from '@app/commerce-storefront-api-contracts/counterparty-access-change';
import { CounterpartyAccessChannelApi } from '@app/commerce-storefront-api-contracts/counterparty-access';
import { CounterpartyAddressBookChannelApi } from '@app/commerce-storefront-api-contracts/counterparty-address-book';
import { CounterpartyPaymentTermsChannelApi } from '@app/commerce-storefront-api-contracts/counterparty-payment-terms';
import { CounterpartyProfileChannelApi } from '@app/commerce-storefront-api-contracts/counterparty-profile';
import { MeChannelApi } from '@app/commerce-storefront-api-contracts/me';
import { ProductsChannelApi } from '@app/commerce-storefront-api-contracts/products';
import { RetailAddressBookChannelApi } from '@app/commerce-storefront-api-contracts/retail-address-book';
import { RetailPaymentTermsChannelApi } from '@app/commerce-storefront-api-contracts/retail-payment-terms';
import { RetailProductPriceChannelApi } from '@app/commerce-storefront-api-contracts/retail-product-price';
import { RetailProfileChannelApi } from '@app/commerce-storefront-api-contracts/retail-profile';
import { ContentsChannelApi } from '@app/commerce-storefront-api-contracts/contents';
import { CounterpartyInvitationChannelApi } from '@app/commerce-storefront-api-contracts/counterparty-invitation';
import { CounterpartyInvitationDetailChannelApi } from '@app/commerce-storefront-api-contracts/counterparty-invitation-detail';
import { InvitationAcceptanceChannelApi } from '@app/commerce-storefront-api-contracts/invitation-acceptance';
import { RetailConsentChangeChannelApi } from '@app/commerce-storefront-api-contracts/retail-consent-change';
import { RetailConsentsChannelApi } from '@app/commerce-storefront-api-contracts/retail-consents';
import { RetailPaymentTermPreferenceChannelApi } from '@app/commerce-storefront-api-contracts/retail-payment-term-preference';
import { SearchChannelApi } from '@app/commerce-storefront-api-contracts/search';
import { MarketsChannelApi } from '@app/commerce-storefront-api-contracts/markets';
import { StorefrontInquiriesChannelApi } from '@app/commerce-storefront-api-contracts/storefront-inquiries';
import { StorefrontMerchandiseChannelApi } from '@app/commerce-storefront-api-contracts/storefront-merchandise';
import { StorefrontOrdersChannelApi } from '@app/commerce-storefront-api-contracts/storefront-orders';
import { StorefrontLiveChangesChannelApi } from '@app/commerce-storefront-api-contracts/storefront-live-changes';
import { StorefrontCatalogReadsChannelApi } from '@app/commerce-storefront-api-contracts/storefront-catalog-reads';
import { CustomerEnrollmentsChannelApi } from '@app/commerce-storefront-api-contracts/customer-enrollments';
import { CustomerEnrollmentDetailChannelApi } from '@app/commerce-storefront-api-contracts/customer-enrollment-detail';
import { CartChangesChannelApi } from '@app/commerce-storefront-api-contracts/cart-changes';
import { CartsChannelApi } from '@app/commerce-storefront-api-contracts/carts';
import { CheckoutChangesChannelApi } from '@app/commerce-storefront-api-contracts/checkout-changes';
import { CheckoutChannelApi } from '@app/commerce-storefront-api-contracts/checkout';
import { PortalAccountChannelApi } from '@app/commerce-storefront-api-contracts/portal-account';
import { PortalAccountChangesChannelApi } from '@app/commerce-storefront-api-contracts/portal-account-changes';
import { InvoicesChannelApi } from '@app/commerce-storefront-api-contracts/invoices';
// </generated-governed-http-api-imports>
import { StorefrontDocumentationApi } from '@app/commerce-storefront-api-contracts/openapi';
import type { GroupsOf, StorefrontGroups } from '@app/commerce-storefront-api-contracts/storefront-api';

import { identity } from 'effect';

import { HttpApi, HttpApiEndpoint, HttpApiGroup, Schema } from '@modern-js/bff-effect/effect-client';
import {
  MicroVerticalBuildMarkerSchema,
  MicroVerticalReadinessSchema,
  createMicroVerticalOperationContext,
} from '@modern-js/bff-effect/microvertical-api';
import type { MicroVerticalOperationContext } from '@modern-js/bff-effect/microvertical-api';

export const commerceStorefrontApiMarkerSchema = MicroVerticalBuildMarkerSchema;

export const commerceStorefrontApiReadinessSchema = Schema.Struct({
  ...MicroVerticalReadinessSchema.fields,
  marker: commerceStorefrontApiMarkerSchema,
});

export type OperationContext = MicroVerticalOperationContext;

export const commerceStorefrontApiFoundationApi = HttpApi.make('CommerceStorefrontApiApiFoundation').add(
  HttpApiGroup.make('foundation').add(
    HttpApiEndpoint.get('readiness', '/commerce-storefront-api/readiness', {
      success: commerceStorefrontApiReadinessSchema,
    }),
  ),
);
/**
 * Every group the edge mounts, stated so that the declaration names each API instead of spelling out every endpoint
 * (the inferred type exceeds what the compiler serializes). A group added below but not to the Storefront API's
 * groups fails this annotation.
 */
type CommerceStorefrontApiGroups =
  | GroupsOf<typeof commerceStorefrontApiFoundationApi>
  | StorefrontGroups
  | GroupsOf<typeof StorefrontDocumentationApi>;
type CommerceStorefrontApi = HttpApi.HttpApi<'CommerceStorefrontApiApi', CommerceStorefrontApiGroups>;

export const commerceStorefrontApiApi: CommerceStorefrontApi = HttpApi.make('CommerceStorefrontApiApi')
  .addHttpApi(commerceStorefrontApiFoundationApi)
  // <generated-governed-http-api-additions>
  .addHttpApi(ContextChannelApi)
  .addHttpApi(CounterpartyAccessChangeChannelApi)
  .addHttpApi(CounterpartyAccessChannelApi)
  .addHttpApi(CounterpartyAddressBookChannelApi)
  .addHttpApi(CounterpartyPaymentTermsChannelApi)
  .addHttpApi(CounterpartyProfileChannelApi)
  .addHttpApi(MeChannelApi)
  .addHttpApi(ProductsChannelApi)
  .addHttpApi(RetailAddressBookChannelApi)
  .addHttpApi(RetailPaymentTermsChannelApi)
  .addHttpApi(RetailProductPriceChannelApi)
  .addHttpApi(RetailProfileChannelApi)
  .addHttpApi(ContentsChannelApi)
  .addHttpApi(CounterpartyInvitationChannelApi)
  .addHttpApi(CounterpartyInvitationDetailChannelApi)
  .addHttpApi(InvitationAcceptanceChannelApi)
  .addHttpApi(RetailPaymentTermPreferenceChannelApi)
  .addHttpApi(RetailConsentsChannelApi)
  .addHttpApi(RetailConsentChangeChannelApi)
  .addHttpApi(SearchChannelApi)
  .addHttpApi(MarketsChannelApi)
  .addHttpApi(StorefrontInquiriesChannelApi)
  .addHttpApi(StorefrontMerchandiseChannelApi)
  .addHttpApi(StorefrontOrdersChannelApi)
  .addHttpApi(StorefrontLiveChangesChannelApi)
  .addHttpApi(StorefrontCatalogReadsChannelApi)
  .addHttpApi(CustomerEnrollmentsChannelApi)
  .addHttpApi(CustomerEnrollmentDetailChannelApi)
  .addHttpApi(PortalAccountChannelApi)
  .addHttpApi(PortalAccountChangesChannelApi)
  .addHttpApi(InvoicesChannelApi)
  .addHttpApi(CartsChannelApi)
  .addHttpApi(CartChangesChannelApi)
  .addHttpApi(CheckoutChannelApi)
  .addHttpApi(CheckoutChangesChannelApi)
  // </generated-governed-http-api-additions>
  // The public routes of the Storefront API's OpenAPI document and Swagger documentation, excluded from the document.
  .addHttpApi(StorefrontDocumentationApi)
  .annotate(HttpApi.ParseOptions, { onExcessProperty: 'error' })
  .pipe(identity);

export const commerceStorefrontApiOperationContexts = {
  readiness: createMicroVerticalOperationContext({
    method: 'GET',
    operationId: 'CommerceStorefrontApiApi:commerceStorefrontApi:readiness',
    routePath: '/commerce-storefront-api/readiness',
  }),
} satisfies Record<string, OperationContext>;

export const commerceStorefrontApiApiContract = {
  apiPrefix: '/commerce-storefront-api-api',
  basePath: '/commerce-storefront-api-api/commerce-storefront-api',
  ownerId: 'commerce-storefront-api',
  readinessPath: '/commerce-storefront-api-api/commerce-storefront-api/readiness',
} as const;
