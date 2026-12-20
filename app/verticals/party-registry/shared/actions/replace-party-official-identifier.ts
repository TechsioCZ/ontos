// Canonical schema-only contract of the replace-party-official-identifier Action.
import { Schema } from 'effect';

import { OfficialIdentifierInputSchema } from '../domain/identifier-contracts.ts';
import { IsoTimestampSchema, PartyClientSourceReferenceSchema } from '../domain/identity-contracts.ts';
import { PartyOfficialIdentifierRefSchema } from '../resources/party-official-identifier.ts';
import { PartyRefSchema } from '../resources/party.ts';

/** Only types Party Registry owns here; a company ICO of a customer profile belongs to Commerce. */
export const ReplaceableOfficialIdentifierTypeSchema = Schema.Literal('CZ_DIC');

export const ReplacePartyOfficialIdentifierPayloadSchema = Schema.Struct({
  effectiveAt: IsoTimestampSchema,
  identifierType: ReplaceableOfficialIdentifierTypeSchema,
  partyRef: PartyRefSchema,
  provenanceMethod: Schema.String,
  provenanceSource: Schema.String,
  sourceReference: PartyClientSourceReferenceSchema,
  /** The source sends whole objects, so no value means it holds none. */
  value: Schema.optionalKey(Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(100))),
}).check(
  Schema.makeFilter((input) =>
    input.value === undefined ||
    Schema.is(OfficialIdentifierInputSchema)({ identifierType: input.identifierType, value: input.value })
      ? undefined
      : 'invalid official identifier value',
  ),
);
export type ReplacePartyOfficialIdentifierPayload = typeof ReplacePartyOfficialIdentifierPayloadSchema.Type;

export const ReplacePartyOfficialIdentifierResultSchema = Schema.Struct({
  changed: Schema.Boolean,
  endedOfficialIdentifierRefs: Schema.Array(PartyOfficialIdentifierRefSchema),
  identifierType: ReplaceableOfficialIdentifierTypeSchema,
  /** The stated value as Party holds it after the command, or null when the source states none. */
  officialIdentifierRef: PartyOfficialIdentifierRefSchema.pipe(Schema.OptionFromNullOr, Schema.toEncoded),
  outcome: Schema.Literals(['ADDED', 'REPLACED', 'ENDED', 'UNCHANGED']),
  partyRef: PartyRefSchema,
});
export type ReplacePartyOfficialIdentifierResult = typeof ReplacePartyOfficialIdentifierResultSchema.Type;
