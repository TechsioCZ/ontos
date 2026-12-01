import {
  CustomerProfileExportItemSchema,
  CustomerProfileExportPageResponseSchema,
} from '@app/commerce-customer-context/api/customer-profile-export-page';
import { Schema, Struct } from 'effect';

const publicPartySchema = Schema.Struct({
  businessName: CustomerProfileExportItemSchema.fields.party.fields.businessName,
  contacts: CustomerProfileExportItemSchema.fields.party.fields.contacts,
  firstName: CustomerProfileExportItemSchema.fields.party.fields.firstName,
  lastName: CustomerProfileExportItemSchema.fields.party.fields.lastName,
  outcome: CustomerProfileExportItemSchema.fields.party.fields.outcome,
  partyRef: CustomerProfileExportItemSchema.fields.party.fields.partyRef,
  partyType: CustomerProfileExportItemSchema.fields.party.fields.partyType,
  revision: CustomerProfileExportItemSchema.fields.party.fields.revision,
}).check(
  Schema.makeFilter((party) => {
    if (party.partyType === 'PERSON') {
      return party.businessName === undefined ? undefined : 'A person export cannot substitute an organization name';
    }
    return party.firstName === undefined && party.lastName === undefined
      ? undefined
      : 'An organization export cannot disclose person names';
  }),
);
const publicItemSchema = Schema.Struct({
  exportRef: CustomerProfileExportItemSchema.fields.exportRef,
  party: publicPartySchema,
  profileRef: CustomerProfileExportItemSchema.fields.profileRef,
  sourceCorrelation: CustomerProfileExportItemSchema.fields.sourceCorrelation,
});

/** The native export's existing public fields; disclosure authority never crosses the Shell boundary. */
export const SymmyCustomerExportResponseSchema = Schema.Struct({
  customers: Schema.Array(publicItemSchema),
  hasMore: CustomerProfileExportPageResponseSchema.fields.hasMore,
  limit: CustomerProfileExportPageResponseSchema.fields.limit,
  offset: CustomerProfileExportPageResponseSchema.fields.offset,
});

/** Called only after enrichment, route restoration and the final exclusive disclosure-deadline check. */
export const mapSymmyCustomerExportProjection = (
  page: typeof CustomerProfileExportPageResponseSchema.Type,
): typeof SymmyCustomerExportResponseSchema.Type => ({
  customers: page.customers.map((customer) => ({
    ...customer,
    party: Struct.omit(customer.party, ['profileExportValidUntil']),
  })),
  hasMore: page.hasMore,
  limit: page.limit,
  offset: page.offset,
});
