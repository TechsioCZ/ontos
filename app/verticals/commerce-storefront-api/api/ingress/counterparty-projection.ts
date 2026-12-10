import type {
  CounterpartyAccessGrantView,
  CounterpartyPermissionScopeView,
} from '@app/commerce-customer-context-contracts/counterparty-access';
import type {
  CounterpartyProfileView,
  CounterpartyProfileViewRequest,
} from '@app/commerce-customer-context-contracts/counterparty-profile';
import type { PortalCounterpartySubjectsView } from '@app/commerce-customer-context-contracts/portal-counterparty-subjects';
import type { AddressBookProfileView } from '@app/commerce-customer-context-contracts/retail-address-book';
import type { StorefrontProblemCause } from '@app/commerce-storefront-api-contracts';
import type {
  StorefrontCounterpartyAccessGrant,
  StorefrontCounterpartyAccessScope,
} from '@app/commerce-storefront-api-contracts/counterparty-access-grant';
import type { StorefrontCounterpartyProfileReadResponse } from '@app/commerce-storefront-api-contracts/counterparty-profile';
import type { StorefrontMeReadResponse } from '@app/commerce-storefront-api-contracts/me';
import { Match, Result } from 'effect';

/*
 * The Counterparty half of the edge: owner references built from the token Tenant and Storefront and public path
 * selectors only, and public answers mapped field by field from the consumer views. The owner still decides every
 * record against the customer's own Counterparty Commerce Access.
 */

/** The token facts a Counterparty reference or scope is built from. */
export interface CounterpartyChannelScope {
  readonly storefrontAppId: string;
  readonly tenantId: string;
}

/** The path selectors of one Counterparty's purchasing profile. */
export interface CounterpartyProfileSelectors {
  readonly counterpartyId: string;
  readonly profileId: string;
}

export const counterpartyRef = ({ tenantId }: CounterpartyChannelScope, counterpartyId: string) => ({
  moduleId: 'party.registry' as const,
  resourceId: counterpartyId,
  resourceType: 'party.registry.counterparty' as const,
  tenantId,
});

export const purchasingProfileRef = ({ tenantId }: CounterpartyChannelScope, profileId: string) => ({
  moduleId: 'commerce.customer-context' as const,
  resourceId: profileId,
  resourceType: 'commerce.customer-context.counterparty-purchasing-profile' as const,
  tenantId,
});

export const counterpartyAddressBookProfile = (
  scope: CounterpartyChannelScope,
  { counterpartyId, profileId }: CounterpartyProfileSelectors,
): AddressBookProfileView => ({
  counterpartyRef: counterpartyRef(scope, counterpartyId),
  kind: 'COUNTERPARTY',
  profileRef: purchasingProfileRef(scope, profileId),
});

export const counterpartyProfileRequest = (
  scope: CounterpartyChannelScope,
  { counterpartyId, profileId }: CounterpartyProfileSelectors,
): CounterpartyProfileViewRequest => ({
  authorizationSubject: { counterpartyRef: counterpartyRef(scope, counterpartyId), kind: 'COUNTERPARTY' },
  profileRef: { kind: 'COUNTERPARTY', ...purchasingProfileRef(scope, profileId) },
});

export const projectCounterpartyProfile = (
  { counterpartyId, profileId }: CounterpartyProfileSelectors,
  view: CounterpartyProfileView,
): Result.Result<StorefrontCounterpartyProfileReadResponse, StorefrontProblemCause> =>
  Match.value(view).pipe(
    Match.tag('PROFILE_AVAILABLE', ({ completeness, profile, unavailableSections }) =>
      Result.succeed({
        completeness,
        counterpartyId,
        profileId,
        revision: profile.revision,
        state: profile.state,
        unavailableSections,
      }),
    ),
    Match.tag('PROFILE_RECONCILIATION_REQUIRED', () =>
      Result.fail<StorefrontProblemCause>({ code: 'PROFILE_RECONCILIATION_REQUIRED' }),
    ),
    Match.exhaustive,
  );

export const projectCounterpartySubjects = (
  view: PortalCounterpartySubjectsView,
): Result.Result<StorefrontMeReadResponse, StorefrontProblemCause> =>
  Match.value(view).pipe(
    Match.tag('COUNTERPARTY_SUBJECTS_AVAILABLE', ({ counterparties }) =>
      Result.succeed({
        counterparties: counterparties.map(({ counterpartyRef: counterparty, permissions, profileRef, state }) => {
          const subject = {
            counterpartyId: counterparty.resourceId,
            permissions,
            profileId: profileRef.resourceId,
          };
          return state === undefined ? subject : { ...subject, state };
        }),
      }),
    ),
    Match.tag('COUNTERPARTY_SUBJECTS_RECONCILIATION_REQUIRED', () =>
      Result.fail<StorefrontProblemCause>({ code: 'PROFILE_RECONCILIATION_REQUIRED' }),
    ),
    Match.exhaustive,
  );

/** `STOREFRONT` is the Storefront of the verified token: a client can name no other one. */
export const ownerPermissionScope = (
  { storefrontAppId }: CounterpartyChannelScope,
  scope: StorefrontCounterpartyAccessScope,
): CounterpartyPermissionScopeView =>
  scope === 'STOREFRONT' ? { kind: 'storefront', storefrontKey: storefrontAppId } : { kind: 'counterparty' };

export const accessGrantRef = ({ tenantId }: CounterpartyChannelScope, grantId: string) => ({
  moduleId: 'commerce.customer-context' as const,
  resourceId: grantId,
  resourceType: 'commerce.customer-context.counterparty-commerce-access-grant' as const,
  tenantId,
});

export const projectAccessGrant = ({
  grantRef,
  permission,
  recipient,
  scope,
  state,
}: CounterpartyAccessGrantView): StorefrontCounterpartyAccessGrant => ({
  grantId: grantRef.resourceId,
  permission,
  principalId: recipient.principalId,
  scope: scope.kind === 'storefront' ? 'STOREFRONT' : 'COUNTERPARTY',
  state,
});
