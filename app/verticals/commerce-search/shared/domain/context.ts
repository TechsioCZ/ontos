import { ProductRefSchema } from '@app/catalog-selection-contracts/resources/product';
import { RetailCustomerProfileViewRefSchema } from '@app/commerce-customer-context-contracts/retail-address-book';
import { RetailPortalProfileBindingRefSchema } from '@app/commerce-customer-context-contracts/resources/retail-portal-profile-binding';
import { PrincipalRefSchema } from '@app/core-runtime/permissions/principal-ref';
import { LegalEntityRefSchema } from '@app/core-runtime/resources/legal-entity';
import { CounterpartyRefSchema } from '@app/party-registry-contracts/resources/counterparty';
import { CurrentStorefrontApplicationCurrentSchema } from '@app/storefront-registry-contracts/current-storefront-application';
import { Match, Schema } from 'effect';

import { CommerceSearchLanguageSchema } from '@app/commerce-search-contracts/domain/identity';

export const CommerceSearchCustomerClaimsSchema = Schema.Union([
  // Public Guest discovery does not require a Guest session or a purchasing profile.
  Schema.Struct({ kind: Schema.Literal('guest') }),
  Schema.Struct({
    kind: Schema.Literal('retail'),
    principal: PrincipalRefSchema,
    profileBindingRef: RetailPortalProfileBindingRefSchema,
    profileRef: RetailCustomerProfileViewRefSchema,
  }),
  Schema.Struct({
    counterpartyRef: CounterpartyRefSchema,
    kind: Schema.Literal('b2b'),
    principal: PrincipalRefSchema,
  }),
]);
export type CommerceSearchCustomerClaims = typeof CommerceSearchCustomerClaimsSchema.Type;

/**
 * Required server-side claims, NOT an authenticated context. D24 must independently authenticate
 * the Storefront Client, revalidate Current customer binding/access and supply the actual locale,
 * Tenant and Legal Entity. Storefront Registry Current evidence only establishes the application.
 * No decoder, brand, selected ID, staff principal or old positive snapshot substitutes for D24.
 * There is intentionally no trust constructor or runtime admission implementation here.
 */
export const CommerceSearchContextClaimsSchema = Schema.Struct({
  customer: CommerceSearchCustomerClaimsSchema,
  language: CommerceSearchLanguageSchema,
  legalEntityRef: LegalEntityRefSchema,
  purpose: Schema.Literal('storefront_discovery'),
  storefront: CurrentStorefrontApplicationCurrentSchema,
  tenantId: ProductRefSchema.fields.tenantId,
}).check(
  Schema.makeFilter(({ customer, legalEntityRef, storefront, tenantId }) => {
    if (legalEntityRef.tenantId !== tenantId || storefront.tenantId !== tenantId) {
      return 'Storefront and Legal Entity must belong to the same Tenant';
    }
    return Match.value(customer).pipe(
      Match.discriminator('kind')(
        'guest',
        () => storefront.requestedChannel === 'B2C' || 'Public Guest discovery requires B2C',
      ),
      Match.discriminator('kind')(
        'retail',
        (retail) =>
          (storefront.requestedChannel === 'B2C' &&
            retail.principal.tenantId === tenantId &&
            retail.profileRef.tenantId === tenantId &&
            retail.profileBindingRef.tenantId === tenantId) ||
          'Retail references must belong to the B2C request Tenant',
      ),
      Match.discriminator('kind')(
        'b2b',
        (b2b) =>
          (storefront.requestedChannel === 'B2B' &&
            b2b.principal.tenantId === tenantId &&
            b2b.counterpartyRef.tenantId === tenantId) ||
          'B2B references must belong to the B2B request Tenant',
      ),
      Match.exhaustive,
    );
  }),
);
export type CommerceSearchContextClaims = typeof CommerceSearchContextClaimsSchema.Type;

/** Shape validation only. Strict decoding deliberately does not mint authenticated provenance. */
export const decodeCommerceSearchContextClaims = Schema.decodeUnknownEffect(CommerceSearchContextClaimsSchema, {
  onExcessProperty: 'error',
});
