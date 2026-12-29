import type { OperationalScope, OwnerAccessFacts } from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import type {
  CommerceCustomerProfileTarget,
  PriceGroupAuthorizationSubject,
} from '../../shared/domain/price-group-contracts.ts';
import { counterpartyOwnerFacts, retailOwnerFacts } from '../actions/owner-access-facts.ts';
import type { TrustedStorefrontScope } from './read-owner-facts.ts';

export interface CustomerPriceGroupReadPermissionInput {
  readonly authorizationSubject: PriceGroupAuthorizationSubject;
  readonly profile: CommerceCustomerProfileTarget;
}

/**
 * The owner-local facts of a customer price-group read (O67-Q1, O70): a counterparty subject is
 * checked against that counterparty's own profile grant, a Retail subject against the Retail Portal
 * profile capability. The v2 declaration gates the read itself, and a missing fact denies. On the demo line, a
 * Retail profile's resolution is also admitted for the storefront workload of the profile's own selling company (see
 * `authorizeStorefrontRetailPriceGroup` in the owner overlay).
 */
export const customerPriceGroupOwnerFacts = (
  input: CustomerPriceGroupReadPermissionInput,
  scope: TrustedStorefrontScope,
): OwnerAccessFacts =>
  input.authorizationSubject.kind === 'RETAIL'
    ? retailOwnerFacts(input.profile.resourceId, 'retail.profile.read')
    : counterpartyOwnerFacts(input.authorizationSubject.counterpartyRef.resourceId, scope.trustedStorefrontId);

/** What the facts of the resolution read of the request's scope. */
type ResolutionSubjectScope = Pick<OperationalScope, 'authMethod' | 'authenticationNamespaceId'> &
  TrustedStorefrontScope;

/**
 * The facts of the Price Group resolution Pricing asks (E29 D2). In the first hop of the Commerce Storefront API the
 * subject is the managed storefront client (an API-key subject of the staff namespace): it holds no Binding of the
 * holder, whom Pricing took from the purchase-purpose context it verified, so no fact of a person can be stated. Any
 * other subject is checked as the read for a customer or Counterparty always was.
 */
export const customerPriceGroupResolutionOwnerFacts = (
  input: CustomerPriceGroupReadPermissionInput,
  scope: ResolutionSubjectScope,
): OwnerAccessFacts =>
  scope.authMethod === 'api_key' && scope.authenticationNamespaceId === STAFF_AUTHENTICATION_NAMESPACE_ID
    ? {}
    : customerPriceGroupOwnerFacts(input, scope);
