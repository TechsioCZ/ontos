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
import { MeChannelApi } from './me.ts';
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

type GroupsOf<Api> = Api extends HttpApi.HttpApi<string, infer Groups> ? Groups : never;

// Named explicitly: the inferred type of the whole definition is too long for the compiler to write out.
type StorefrontApiGroups = GroupsOf<
  | typeof ContextChannelApi
  | typeof CounterpartyAccessChangeChannelApi
  | typeof CounterpartyAccessChannelApi
  | typeof CounterpartyAddressBookChannelApi
  | typeof CounterpartyPaymentTermsChannelApi
  | typeof CounterpartyProfileChannelApi
  | typeof MeChannelApi
  | typeof ProductsChannelApi
  | typeof RetailAddressBookChannelApi
  | typeof RetailPaymentTermsChannelApi
  | typeof RetailProductPriceChannelApi
  | typeof RetailProfileChannelApi
  | typeof ContentsChannelApi
  | typeof CounterpartyInvitationChannelApi
  | typeof CounterpartyInvitationDetailChannelApi
  | typeof InvitationAcceptanceChannelApi
  | typeof RetailPaymentTermPreferenceChannelApi
  | typeof RetailConsentsChannelApi
  | typeof RetailConsentChangeChannelApi
  | typeof SearchChannelApi
  | typeof MarketsChannelApi
  | typeof CustomerEnrollmentsChannelApi
  | typeof CustomerEnrollmentDetailChannelApi
  | typeof InvoicesChannelApi
  | typeof CartsChannelApi
  | typeof CartChangesChannelApi
  | typeof CheckoutChannelApi
  | typeof CheckoutChangesChannelApi
>;

/**
 * The whole Storefront API v1: every group the edge mounts, as one HttpApi. The edge composes the same groups beside
 * its readiness route; its tests hold the two equal.
 */
export const StorefrontApi: HttpApi.HttpApi<'StorefrontApi', StorefrontApiGroups> = HttpApi.make('StorefrontApi')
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
  .addHttpApi(CustomerEnrollmentsChannelApi)
  .addHttpApi(CustomerEnrollmentDetailChannelApi)
  .addHttpApi(InvoicesChannelApi)
  .addHttpApi(CartsChannelApi)
  .addHttpApi(CartChangesChannelApi)
  .addHttpApi(CheckoutChannelApi)
  .addHttpApi(CheckoutChangesChannelApi);
