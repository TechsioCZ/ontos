import { SavedAddressSourceBindingSchema } from '@app/commerce-customer-context-contracts/saved-address-source-bindings';
import { AddSavedAddressPayloadSchema } from '@app/commerce-customer-context/actions/add-saved-address';
import { CustomerProfileSourceFactsSchema } from '@app/commerce-customer-context-contracts/customer-profile-source-facts';
import { SourceContactPointSchema } from '@app/party-registry/apis/source-contact-points';
import { SYMMY_BATCH_MAX_PLAN_ITEMS } from '@app/shared-contracts/symmy';
import { Schema } from 'effect';

const { ico, icoRevision, note, partyRef, recordId } = CustomerProfileSourceFactsSchema.fields;

/** Current owner evidence about one customer that already has a profile, read before the admission. Never caller input. */
export const SymmyCustomerFactSchema = Schema.Struct({
  addresses: Schema.Array(SavedAddressSourceBindingSchema).check(Schema.isMaxLength(256)),
  contacts: Schema.Array(SourceContactPointSchema).check(Schema.isMaxLength(256)),
  /** The company ICO, stated only when this record's source set it and so may end it. */
  ico,
  /** The revision of that ICO; it is stated together with it. */
  icoRevision,
  note,
  /** Party still holds a tax identifier this record wrote, so a row that states none ends it. */
  ownsTaxIdentifier: Schema.optionalKey(Schema.Boolean),
  partyRef,
  profile: AddSavedAddressPayloadSchema.fields.profile,
  recordId,
});
export type SymmyCustomerFact = typeof SymmyCustomerFactSchema.Type;

/** One fact per customer the source already holds a profile for; a customer without one is new. */
export const SymmyCustomerFactsSchema = Schema.Struct({
  customers: Schema.Array(SymmyCustomerFactSchema).check(
    Schema.isMaxLength(SYMMY_BATCH_MAX_PLAN_ITEMS),
    Schema.makeFilter(
      (facts: readonly SymmyCustomerFact[]) =>
        new Set(facts.map((fact) => fact.recordId)).size === facts.length || 'Each customer has one current profile',
    ),
  ),
});
export type SymmyCustomerFacts = typeof SymmyCustomerFactsSchema.Type;
