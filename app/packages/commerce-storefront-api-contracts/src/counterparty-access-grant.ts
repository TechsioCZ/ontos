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

/**
 * What a signed-in person is told it holds. It is the catalog above and `counterparty.cart.read` (#1933), which the Cart owner
 * reads from the Counterparty's own record: it is stated to its holder, but never granted, revoked or invited through #328.
 */
export const StorefrontHeldCounterpartyPermissionSchema = Schema.Union([
  StorefrontCounterpartyPermissionSchema,
  Schema.Literal('counterparty.cart.read'),
]);

/**
 * What a client may grant. The permissions of steps no owner has delivered stay out until their owners do (D29
 * purchasing, D32 approval, D43 history and hierarchy; #1423 ACT-14 activates none of them). Such a grant can still be
 * read and revoked, so the full catalog above stays the vocabulary of every answer.
 */
const undeliveredStepPermissions: ReadonlySet<string> = new Set([
  'counterparty.purchase.submit',
  'counterparty.approval.decide',
  'counterparty.history.read_all',
  'counterparty.approval_hierarchy.manage',
]);
export const StorefrontGrantableCounterpartyPermissionSchema = StorefrontCounterpartyPermissionSchema.check(
  Schema.makeFilter((permission) => !undeliveredStepPermissions.has(permission) || 'permission of an undelivered step'),
);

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
