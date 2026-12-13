import { HttpApi } from 'effect/http-api';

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
import { RetailConsentChangeChannelApi } from './retail-consent-change.ts';
import { RetailConsentsChannelApi } from './retail-consents.ts';
import { RetailPaymentTermPreferenceChannelApi } from './retail-payment-term-preference.ts';
import { SearchChannelApi } from './search.ts';

/**
 * The whole Storefront API v1: every group the edge mounts, as one HttpApi. The edge composes the same groups beside
 * its readiness route; its tests hold the two equal.
 */
export const StorefrontApi = HttpApi.make('StorefrontApi')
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
  // Demo divergence: the demo storefronts' Commerce Portal realm routes (`portal-realm.ts`).
  .addHttpApi(PortalAccountChannelApi)
  .addHttpApi(PortalAccountChangesChannelApi);
