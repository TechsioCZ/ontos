import { Schema } from 'effect';
import { BoundRetailProfileSubjectSchema, CommerceCustomerProfileSubjectSchema } from './profile-contracts.ts';
import { CommerceCustomerProfileRefSchema } from './profile-decisions.ts';

const subjectTenantId = (
  subject: typeof CommerceCustomerProfileSubjectSchema.Type | typeof BoundRetailProfileSubjectSchema.Type,
): string => {
  if (subject.kind === 'COUNTERPARTY') {
    return subject.counterpartyRef.tenantId;
  }
  return subject.partyRef === undefined ? subject.sellingLegalEntityRef.tenantId : subject.partyRef.tenantId;
};

/** The exact subject and profile other reads and changes of one profile's facts name, always with the Party. */
export const exactCustomerProfileFields = {
  authorizationSubject: CommerceCustomerProfileSubjectSchema,
  profileRef: CommerceCustomerProfileRefSchema,
};

export const CustomerProfileReadRequestSchema = Schema.Struct({
  ...exactCustomerProfileFields,
  /** This read alone also admits the Party-free form of the caller's own bound Retail profile (#1422). */
  authorizationSubject: Schema.Union([CommerceCustomerProfileSubjectSchema, BoundRetailProfileSubjectSchema]),
}).check(
  Schema.makeFilter(({ authorizationSubject, profileRef }) =>
    authorizationSubject.kind === profileRef.kind && subjectTenantId(authorizationSubject) === profileRef.tenantId
      ? undefined
      : 'The authorization subject must match the requested profile kind and Tenant',
  ),
);
export type CustomerProfileReadRequest = typeof CustomerProfileReadRequestSchema.Type;
