import { Schema } from 'effect';

import { CounterpartyPurchasingProfileViewRefSchema, resourceId, tenantId } from '../counterparty-refs.ts';

const customerContextRef = <const Type extends string>(resourceType: Type) =>
  Schema.Struct({
    moduleId: Schema.Literal('commerce.customer-context'),
    resourceId,
    resourceType: Schema.Literal(resourceType),
    tenantId,
  });

export const RetailCustomerProfileViewRefSchema = customerContextRef(
  'commerce.customer-context.retail-customer-profile',
);
export const SavedAddressViewRefSchema = customerContextRef('commerce.customer-context.saved-address');

export const CommerceCustomerProfileRefSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('RETAIL'), ...RetailCustomerProfileViewRefSchema.fields }),
  Schema.Struct({ kind: Schema.Literal('COUNTERPARTY'), ...CounterpartyPurchasingProfileViewRefSchema.fields }),
]);
export type CommerceCustomerProfileRef = typeof CommerceCustomerProfileRefSchema.Type;
