import { Schema } from 'effect';
import { CommerceCustomerProfileSubjectSchema } from './profile-contracts.ts';
import { CommerceCustomerProfileRefSchema } from './profile-decisions.ts';

export const CustomerProfileReadRequestSchema = Schema.Struct({
  authorizationSubject: CommerceCustomerProfileSubjectSchema,
  profileRef: CommerceCustomerProfileRefSchema,
}).check(
  Schema.makeFilter(({ authorizationSubject, profileRef }) =>
    authorizationSubject.kind === profileRef.kind &&
    (authorizationSubject.kind === 'RETAIL'
      ? authorizationSubject.partyRef.tenantId === profileRef.tenantId
      : authorizationSubject.counterpartyRef.tenantId === profileRef.tenantId)
      ? undefined
      : 'The authorization subject must match the requested profile kind and Tenant',
  ),
);
export type CustomerProfileReadRequest = typeof CustomerProfileReadRequestSchema.Type;
