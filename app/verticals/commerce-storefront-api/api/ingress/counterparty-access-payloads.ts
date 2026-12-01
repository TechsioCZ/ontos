import type { StorefrontCounterpartyAccessChangeRequest } from '@app/commerce-storefront-api-contracts/counterparty-access-change';

import { CHANGE_REASON } from './address-book-changes.ts';
import { accessGrantRef, counterpartyRef, ownerPermissionScope } from './counterparty-projection.ts';
import type { CounterpartyChannelScope } from './counterparty-projection.ts';

/*
 * The owner payload of a Counterparty access change: a pure function of the public request and the verified context,
 * so a change and a later question about it state the same content.
 */

export interface GrantChange {
  readonly params: { readonly counterpartyId: string };
  readonly payload: StorefrontCounterpartyAccessChangeRequest;
}
export interface RevokeChange extends GrantChange {
  readonly params: { readonly counterpartyId: string; readonly grantId: string };
}

export const grantAccessPayload = ({ params, payload }: GrantChange, scope: CounterpartyChannelScope) => ({
  counterpartyRef: counterpartyRef(scope, params.counterpartyId),
  permission: payload.permission,
  reason: CHANGE_REASON,
  recipient: { principalId: payload.principalId, tenantId: scope.tenantId },
  scope: ownerPermissionScope(scope, payload.scope),
});

export const revokeAccessPayload = (change: RevokeChange, scope: CounterpartyChannelScope) => ({
  ...grantAccessPayload(change, scope),
  grantRef: accessGrantRef(scope, change.params.grantId),
});
