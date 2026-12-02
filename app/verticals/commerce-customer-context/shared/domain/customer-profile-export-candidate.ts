import { Schema } from 'effect';

import { CommerceCustomerProfileSubjectSchema } from './profile-contracts.ts';
import { CommerceCustomerProfileRefSchema } from './profile-decisions.ts';

/** A CCC scan candidate, not an authorized Party request. The request boundary owns its cross-field checks. */
export const CustomerExportCandidateSchema = Schema.Struct({
  authorizationSubject: CommerceCustomerProfileSubjectSchema,
  profileRef: CommerceCustomerProfileRefSchema,
});
export type CustomerExportCandidate = typeof CustomerExportCandidateSchema.Type;

/** SQL always returns candidate: a denied profile carries JSON null, not an omitted column. */
export const CustomerExportScanRowSchema = Schema.Struct({
  candidate: Schema.OptionFromNullOr(CustomerExportCandidateSchema),
  profile_id: Schema.String,
  profile_kind: Schema.Literals(['RETAIL', 'COUNTERPARTY']),
});
