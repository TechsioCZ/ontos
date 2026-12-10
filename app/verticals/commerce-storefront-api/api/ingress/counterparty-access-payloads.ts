import type { StorefrontCounterpartyAccessGrant } from '@app/commerce-storefront-api-contracts/counterparty-access-grant';

import { CHANGE_REASON } from './address-book-changes.ts';
import { accessGrantRef, counterpartyRef, ownerPermissionScope } from './counterparty-projection.ts';
import type { CounterpartyChannelScope } from './counterparty-projection.ts';

/*
 * The owner payload of a Counterparty access change: a pure function of what the grant states and the verified
 * context, so a change and the lookup of its record state the same content.
 */

/** Whose access, which permission and how far it reaches: what a grant states, and a revocation repeats. */
type GrantStatement = Pick<StorefrontCounterpartyAccessGrant, 'permission' | 'principalId' | 'scope'>;

export interface GrantChange {
  readonly params: { readonly counterpartyId: string };
  readonly payload: GrantStatement;
}

export const grantAccessPayload = ({ params, payload }: GrantChange, scope: CounterpartyChannelScope) => ({
  counterpartyRef: counterpartyRef(scope, params.counterpartyId),
  permission: payload.permission,
  reason: CHANGE_REASON,
  recipient: { principalId: payload.principalId, tenantId: scope.tenantId },
  scope: ownerPermissionScope(scope, payload.scope),
});

/** A revocation states the named grant as its owner recorded it. */
export const revokeAccessPayload = (
  counterpartyId: string,
  grant: StorefrontCounterpartyAccessGrant,
  scope: CounterpartyChannelScope,
) => ({
  ...grantAccessPayload({ params: { counterpartyId }, payload: grant }, scope),
  grantRef: accessGrantRef(scope, grant.grantId),
});
