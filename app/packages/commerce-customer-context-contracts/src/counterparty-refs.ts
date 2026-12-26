/**
 * The references and Permission codes a channel names a Counterparty with, as its consumer views read and write them.
 * The owner asserts that its own schemas conform to these.
 */
import { Schema } from 'effect';

export const resourceId = Schema.toEncoded(
  Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300)).pipe(Schema.brand('ResourceId')),
);
export const tenantId = Schema.toEncoded(Schema.String.check(Schema.isUUID()).pipe(Schema.brand('TenantId')));

export const CounterpartyViewRefSchema = Schema.Struct({
  moduleId: Schema.Literal('party.registry'),
  resourceId,
  resourceType: Schema.Literal('party.registry.counterparty'),
  tenantId,
});

export const CounterpartyPurchasingProfileViewRefSchema = Schema.Struct({
  moduleId: Schema.Literal('commerce.customer-context'),
  resourceId,
  resourceType: Schema.Literal('commerce.customer-context.counterparty-purchasing-profile'),
  tenantId,
});

/**
 * The published Counterparty Permission catalog (#328) as the Storefront API's closed vocabulary names it. The Cart
 * permission `counterparty.cart.read` (#1933) is deliberately not in it: it is read from the owner record by the
 * purchase-purpose context, never through a view this vocabulary types.
 */
export const CounterpartyPermissionCodeViewSchema = Schema.Literals([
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
