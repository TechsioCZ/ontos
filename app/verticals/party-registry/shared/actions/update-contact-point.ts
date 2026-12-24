// Canonical schema-only contract extracted from the generated update-contact-point Action.
import { Schema } from 'effect';

import { PartyClientSourceReferenceSchema } from '../domain/identity-contracts.ts';

import {
  AddressPurposeAssignmentSchema,
  AddressPurposeTargetSchema,
  ContactPointInputSchema,
  ContactPointPrivacyClassificationSchema,
  ContactPointProvenanceSchema,
  ContactPointTimestampSchema,
} from '../domain/contact-point.ts';
import { PartyContactPointRefSchema } from '../resources/party-contact-point.ts';

const ContactPointMetadataChangeSchema = Schema.Union([
  Schema.Struct({
    preferred: Schema.Boolean,
    type: Schema.Literal('SET_CHANNEL_PREFERRED'),
  }),
  Schema.Struct({
    assignment: AddressPurposeAssignmentSchema,
    type: Schema.Literal('SET_ADDRESS_PURPOSE'),
  }),
  Schema.Struct({
    effectiveEnd: ContactPointTimestampSchema,
    reason: Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(500)),
    target: AddressPurposeTargetSchema,
    type: Schema.Literal('END_ADDRESS_PURPOSE'),
  }),
  Schema.Struct({
    provenance: ContactPointProvenanceSchema,
    type: Schema.Literal('ADD_PROVENANCE'),
  }),
  Schema.Struct({
    evidenceReferences: Schema.Array(Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(500))).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(20),
    ),
    reason: Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(500)),
    replacement: Schema.optionalKey(
      Schema.Struct({
        contactPoint: ContactPointInputSchema,
        privacyClassification: ContactPointPrivacyClassificationSchema,
        provenance: ContactPointProvenanceSchema,
        validFrom: ContactPointTimestampSchema,
      }),
    ),
    type: Schema.Literal('CORRECT_CONTACT_POINT'),
  }),
]);

export const UpdateContactPointPayloadSchema = Schema.Struct({
  sourceReference: Schema.optionalKey(PartyClientSourceReferenceSchema),
  change: ContactPointMetadataChangeSchema,
  contactPointRef: PartyContactPointRefSchema,
  expectedRevision: Schema.Finite.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(1)),
  provenance: ContactPointProvenanceSchema,
});
export type UpdateContactPointPayload = typeof UpdateContactPointPayloadSchema.Type;

export { PartyContactPointWrittenSchema as UpdateContactPointResultSchema } from '../domain/contact-point.ts';
