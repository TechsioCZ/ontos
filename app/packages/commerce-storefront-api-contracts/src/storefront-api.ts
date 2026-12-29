import { HttpApi } from 'effect/http-api';

import { CartChangesChannelApi } from './cart-changes.ts';
import { CartsChannelApi } from './carts.ts';
import { CheckoutChangesChannelApi } from './checkout-changes.ts';
import { CheckoutChannelApi } from './checkout.ts';
import { ContextChannelApi } from './context.ts';
import { CustomerEnrollmentDetailChannelApi } from './customer-enrollment-detail.ts';
import { CustomerEnrollmentsChannelApi } from './customer-enrollments.ts';
import { CounterpartyAccessChangeChannelApi } from './counterparty-access-change.ts';
import { CounterpartyAccessChannelApi } from './counterparty-access.ts';
import { CounterpartyAddressBookChannelApi } from './counterparty-address-book.ts';
import { CounterpartyPaymentTermsChannelApi } from './counterparty-payment-terms.ts';
import { CounterpartyProfileChannelApi } from './counterparty-profile.ts';
import { MarketsChannelApi } from './markets.ts';
import { StorefrontInquiriesChannelApi } from './storefront-inquiries.ts';
import { StorefrontMerchandiseChannelApi } from './storefront-merchandise.ts';
import { StorefrontOrdersChannelApi } from './storefront-orders.ts';
import { StorefrontLiveChangesChannelApi } from './storefront-live-changes.ts';
import { StorefrontCatalogReadsChannelApi } from './storefront-catalog-reads.ts';
import { MeChannelApi } from './me.ts';
import { PortalAccountChangesChannelApi } from './portal-account-changes.ts';
import { PortalAccountChannelApi } from './portal-account.ts';
import { ProductsChannelApi } from './products.ts';
import { RetailAddressBookChannelApi } from './retail-address-book.ts';
import { RetailPaymentTermsChannelApi } from './retail-payment-terms.ts';
import { RetailProductPriceChannelApi } from './retail-product-price.ts';
import { RetailProfileChannelApi } from './retail-profile.ts';
import { ContentsChannelApi } from './contents.ts';
import { CounterpartyInvitationDetailChannelApi } from './counterparty-invitation-detail.ts';
import { CounterpartyInvitationChannelApi } from './counterparty-invitation.ts';
import { InvitationAcceptanceChannelApi } from './invitation-acceptance.ts';
import { InvoicesChannelApi } from './invoices.ts';
import { RetailConsentChangeChannelApi } from './retail-consent-change.ts';
import { RetailConsentsChannelApi } from './retail-consents.ts';
import { RetailPaymentTermPreferenceChannelApi } from './retail-payment-term-preference.ts';
import { SearchChannelApi } from './search.ts';

/** The groups of one channel API. */
export type GroupsOf<Api> = Api extends HttpApi.HttpApi<string, infer Groups> ? Groups : never;

/**
 * Every group of the Storefront API v1, stated so that its declaration names each channel API instead of spelling out
 * every endpoint (the inferred type exceeds what the compiler serializes).
 */
export type StorefrontGroups =
  | GroupsOf<typeof ContextChannelApi>
  | GroupsOf<typeof CounterpartyAccessChangeChannelApi>
  | GroupsOf<typeof CounterpartyAccessChannelApi>
  | GroupsOf<typeof CounterpartyAddressBookChannelApi>
  | GroupsOf<typeof CounterpartyPaymentTermsChannelApi>
  | GroupsOf<typeof CounterpartyProfileChannelApi>
  | GroupsOf<typeof MeChannelApi>
  | GroupsOf<typeof ProductsChannelApi>
  | GroupsOf<typeof RetailAddressBookChannelApi>
  | GroupsOf<typeof RetailPaymentTermsChannelApi>
  | GroupsOf<typeof RetailProductPriceChannelApi>
  | GroupsOf<typeof RetailProfileChannelApi>
  | GroupsOf<typeof ContentsChannelApi>
  | GroupsOf<typeof CounterpartyInvitationChannelApi>
  | GroupsOf<typeof CounterpartyInvitationDetailChannelApi>
  | GroupsOf<typeof InvitationAcceptanceChannelApi>
  | GroupsOf<typeof RetailPaymentTermPreferenceChannelApi>
  | GroupsOf<typeof RetailConsentsChannelApi>
  | GroupsOf<typeof RetailConsentChangeChannelApi>
  | GroupsOf<typeof InvoicesChannelApi>
  | GroupsOf<typeof SearchChannelApi>
  | GroupsOf<typeof MarketsChannelApi>
  | GroupsOf<typeof StorefrontInquiriesChannelApi>
  | GroupsOf<typeof StorefrontMerchandiseChannelApi>
  | GroupsOf<typeof StorefrontOrdersChannelApi>
  | GroupsOf<typeof StorefrontLiveChangesChannelApi>
  | GroupsOf<typeof StorefrontCatalogReadsChannelApi>
  | GroupsOf<typeof CustomerEnrollmentsChannelApi>
  | GroupsOf<typeof CustomerEnrollmentDetailChannelApi>
  | GroupsOf<typeof PortalAccountChannelApi>
  | GroupsOf<typeof PortalAccountChangesChannelApi>
  | GroupsOf<typeof CartsChannelApi>
  | GroupsOf<typeof CartChangesChannelApi>
  | GroupsOf<typeof CheckoutChannelApi>
  | GroupsOf<typeof CheckoutChangesChannelApi>;

/**
 * The whole Storefront API v1: every group the edge mounts, as one HttpApi. The edge composes the same groups beside
 * its readiness route; its tests hold the two equal.
 */
export const StorefrontApi: HttpApi.HttpApi<'StorefrontApi', StorefrontGroups> = HttpApi.make('StorefrontApi')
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
  .addHttpApi(InvoicesChannelApi)
  // Demo divergence: the demo storefronts' Commerce Portal realm routes (`portal-realm.ts`).
  .addHttpApi(PortalAccountChannelApi)
  .addHttpApi(PortalAccountChangesChannelApi)
  .addHttpApi(CartsChannelApi)
  .addHttpApi(CartChangesChannelApi)
  .addHttpApi(CheckoutChannelApi)
  .addHttpApi(CheckoutChangesChannelApi);
