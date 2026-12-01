import type { PortalAccessSubjectsView } from '@app/commerce-customer-context-contracts/portal-access-subjects';
import type {
  PostalAddressView,
  RetailAddressBookProfileViewSchema,
  SavedAddressDefaultsView,
  SavedAddressView,
  SavedAddressViewRefSchema,
} from '@app/commerce-customer-context-contracts/retail-address-book';
import type {
  RetailProfileView,
  RetailProfileViewRequest,
} from '@app/commerce-customer-context-contracts/retail-profile';
import type { StorefrontProblemCause } from '@app/commerce-storefront-api-contracts';
import type { StorefrontMeReadResponse } from '@app/commerce-storefront-api-contracts/me';
import type {
  StorefrontAddress,
  StorefrontAddressDefaults,
  StorefrontPostalAddress,
} from '@app/commerce-storefront-api-contracts/retail-address';
import type { StorefrontRetailProfileReadResponse } from '@app/commerce-storefront-api-contracts/retail-profile';
import { Match, Result } from 'effect';
import type { Types } from 'effect';

/*
 * The Retail half of the edge: owner references built from the token Tenant, company and public path selectors only,
 * and public answers mapped field by field from the consumer views. The owner still decides every record.
 */

/** The token facts an owner reference is built from. */
export interface RetailChannelScope {
  readonly sellingLegalEntityId: string;
  readonly tenantId: string;
}

/** The token facts an address book of either kind is named from. */
export interface AddressBookScope extends RetailChannelScope {
  readonly storefrontAppId: string;
}

const MODULE_ID = 'commerce.customer-context' as const;

export const retailProfileRef = ({ tenantId }: Pick<RetailChannelScope, 'tenantId'>, profileId: string) => ({
  moduleId: MODULE_ID,
  resourceId: profileId,
  resourceType: 'commerce.customer-context.retail-customer-profile' as const,
  tenantId,
});

export const retailAddressBookProfile = (
  scope: RetailChannelScope,
  profileId: string,
): typeof RetailAddressBookProfileViewSchema.Type => ({
  kind: 'RETAIL',
  profileRef: retailProfileRef(scope, profileId),
});

export const savedAddressRef = (
  { tenantId }: RetailChannelScope,
  addressId: string,
): typeof SavedAddressViewRefSchema.Type => ({
  moduleId: MODULE_ID,
  resourceId: addressId,
  resourceType: 'commerce.customer-context.saved-address',
  tenantId,
});

/** The bound profile read: the owner decides it by the customer's own binding, so no Party is stated. */
export const retailProfileRequest = (scope: RetailChannelScope, profileId: string): RetailProfileViewRequest => ({
  authorizationSubject: {
    kind: 'RETAIL',
    sellingLegalEntityRef: {
      moduleId: 'core.identity',
      resourceId: scope.sellingLegalEntityId,
      resourceType: 'core.identity.legal-entity',
      tenantId: scope.tenantId,
    },
  },
  profileRef: { kind: 'RETAIL', ...retailProfileRef(scope, profileId) },
});

export const projectProfile = (
  profileId: string,
  view: RetailProfileView,
): Result.Result<StorefrontRetailProfileReadResponse, StorefrontProblemCause> =>
  Match.value(view).pipe(
    Match.tag('BOUND_PROFILE_AVAILABLE', ({ completeness, profile, unavailableSections }) =>
      Result.succeed({
        completeness,
        profileId,
        revision: profile.revision,
        state: profile.state,
        unavailableSections,
      }),
    ),
    Match.tag('BOUND_PROFILE_RECONCILIATION_REQUIRED', () =>
      Result.fail<StorefrontProblemCause>({ code: 'PROFILE_RECONCILIATION_REQUIRED' }),
    ),
    Match.exhaustive,
  );

export const projectSubjects = (
  view: PortalAccessSubjectsView,
): Result.Result<StorefrontMeReadResponse, StorefrontProblemCause> =>
  Match.value(view).pipe(
    Match.tag('SUBJECTS_AVAILABLE', ({ retailProfiles }) =>
      Result.succeed({
        retailProfiles: retailProfiles.map(({ profileRef, state }) => ({ profileId: profileRef.resourceId, state })),
      }),
    ),
    Match.tag('SUBJECTS_RECONCILIATION_REQUIRED', () =>
      Result.fail<StorefrontProblemCause>({ code: 'PROFILE_RECONCILIATION_REQUIRED' }),
    ),
    Match.exhaustive,
  );

/* Every public member is copied by name; an optional one is added only when the owner states it. */
const projectPostalAddress = ({
  addressLine1,
  addressLine2,
  city,
  countryCode,
  postalCode,
  region,
}: PostalAddressView): Types.Mutable<StorefrontPostalAddress> => {
  const address: Types.Mutable<StorefrontPostalAddress> = { addressLine1, city, countryCode, postalCode };
  if (addressLine2 !== undefined) {
    address.addressLine2 = addressLine2;
  }
  if (region !== undefined) {
    address.region = region;
  }
  return address;
};

export const projectAddress = ({
  label,
  origin,
  purposes,
  revision,
  savedAddressRef: ref,
}: SavedAddressView): StorefrontAddress => {
  const address: Types.Mutable<StorefrontAddress> = {
    addressId: ref.resourceId,
    purposes,
    revision,
    source: origin.kind === 'PARTY_BACKED' ? 'PARTY' : 'COMMERCE',
  };
  if (label !== undefined) {
    address.label = label;
  }
  if (origin.postalAddress !== undefined) {
    address.postalAddress = projectPostalAddress(origin.postalAddress);
  }
  return address;
};

export const projectDefaults = ({
  billing,
  delivery,
  revision,
}: SavedAddressDefaultsView): StorefrontAddressDefaults => {
  const defaults: Types.Mutable<StorefrontAddressDefaults> = { revision };
  if (billing !== undefined) {
    defaults.billingAddressId = billing.resourceId;
  }
  if (delivery !== undefined) {
    defaults.deliveryAddressId = delivery.resourceId;
  }
  return defaults;
};
