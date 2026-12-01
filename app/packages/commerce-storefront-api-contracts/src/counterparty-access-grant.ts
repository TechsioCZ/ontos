/**
 * The public Counterparty access facts: the permission codes of the published catalog (#328), the scope a grant holds
 * in this storefront and one grant. Grant authors, reasons, revisions and audit facts are never published.
 */
import { Schema } from 'effect';

import { StorefrontSelectorSchema } from './retail-address.ts';

export const StorefrontCounterpartyPermissionSchema = Schema.Literals([
  'counterparty.profile.read',
  'counterparty.purchase.prepare',
  'counterparty.purchase.submit',
  'counterparty.approval.decide',
  'counterparty.approval.request.manage',
  'counterparty.access.read',
  'counterparty.access.manage',
  'counterparty.settings.price_group.manage',
  'counterparty.settings.payment_terms.manage',
  'counterparty.address_book.use',
  'counterparty.address_book.manage',
  'counterparty.history.read_own',
  'counterparty.history.read_all',
  'counterparty.purchase_limit.manage',
  'counterparty.approval_hierarchy.manage',
]);

/** `COUNTERPARTY`: every storefront of the Counterparty. `STOREFRONT`: the calling storefront only. */
export const StorefrontCounterpartyAccessScopeSchema = Schema.Literals(['COUNTERPARTY', 'STOREFRONT']);
export type StorefrontCounterpartyAccessScope = typeof StorefrontCounterpartyAccessScopeSchema.Type;

export const StorefrontCounterpartyAccessGrantSchema = Schema.Struct({
  grantId: StorefrontSelectorSchema,
  permission: StorefrontCounterpartyPermissionSchema,
  principalId: StorefrontSelectorSchema,
  scope: StorefrontCounterpartyAccessScopeSchema,
  state: Schema.Literals(['ACTIVE', 'REVOKED']),
});
export type StorefrontCounterpartyAccessGrant = typeof StorefrontCounterpartyAccessGrantSchema.Type;
