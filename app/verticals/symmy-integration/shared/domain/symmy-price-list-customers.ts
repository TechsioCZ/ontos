import { AssignCounterpartyPriceGroupPayloadSchema } from '@app/commerce-customer-context/api/assign-counterparty-price-group-action';
import { AssignCustomerPriceGroupPayloadSchema } from '@app/commerce-customer-context/api/assign-customer-price-group-action';
import { CustomerProfileSourceFactsSchema } from '@app/commerce-customer-context-contracts/customer-profile-source-facts';
import { CustomerProfileSourceRequestSchema } from '@app/commerce-customer-context/api/customer-profile-source';
import { SYMMY_BATCH_MAX_PLAN_ITEMS } from '@app/shared-contracts/symmy';
import { Schema } from 'effect';

const retail = AssignCustomerPriceGroupPayloadSchema.fields;
const counterparty = AssignCounterpartyPriceGroupPayloadSchema.members[0].fields;
// The customer record a profile was resolved from, as the owner names it: the public read's assertion without its mode.
const { mode: _currentMode, recordId, ...authorityFields } = CustomerProfileSourceRequestSchema.members[0].fields;
const customerRecord = {
  ...authorityFields,
  /** What the owner holds as the profile's current assignment; absent when it has none. */
  priceGroupAssignment: CustomerProfileSourceFactsSchema.fields.priceGroupAssignment,
  recordId,
};

/** Current owner evidence about one customer, read before the admission. Never caller input. */
export const SymmyPriceListCustomerFactSchema = Schema.Union([
  Schema.Struct({
    ...customerRecord,
    processingKind: Schema.Literal('PERSONAL'),
    profile: retail.profile,
    profileRevision: retail.expectedProfileRevision,
  }),
  Schema.Struct({
    ...customerRecord,
    counterpartyRef: counterparty.counterpartyRef,
    processingKind: Schema.Literals(['PERSONAL', 'ORG_BUSINESS_REFERENCE']),
    profile: counterparty.profile,
    profileRevision: counterparty.expectedProfileRevision,
  }),
]);
export type SymmyPriceListCustomerFact = typeof SymmyPriceListCustomerFactSchema.Type;

/** The price group of the list the path names, and the current profile of each customer the owner holds one for. */
export const SymmyPriceListCustomersFactsSchema = Schema.Struct({
  priceGroupRef: retail.priceGroupRef,
  profiles: Schema.Array(SymmyPriceListCustomerFactSchema).check(
    Schema.isMaxLength(SYMMY_BATCH_MAX_PLAN_ITEMS),
    Schema.makeFilter(
      (facts: readonly SymmyPriceListCustomerFact[]) =>
        new Set(facts.map((fact) => fact.recordId)).size === facts.length || 'Each customer has one current profile',
    ),
  ),
});
export type SymmyPriceListCustomersFacts = typeof SymmyPriceListCustomersFactsSchema.Type;
