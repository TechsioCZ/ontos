import { DateTime, Option, Schema, SchemaGetter } from 'effect';

import { CounterpartyRolePeriodRefSchema } from '../resources/counterparty-role-period.ts';
import { CounterpartyRefSchema } from '@app/party-registry-contracts/resources/counterparty';
import { PartyRefSchema } from '../resources/party.ts';

export const CounterpartyUuidSchema = Schema.String.check(Schema.isUUID());
const CounterpartyTextSchema = Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(500));
const counterpartyCanonicalInstant = (value: string): string | undefined => {
  const parsed = DateTime.make(value);
  return Option.isSome(parsed) && DateTime.formatIso(parsed.value) === value
    ? undefined
    : 'timestamp must be one canonical UTC instant with millisecond precision';
};
const CounterpartyInstantSchema = Schema.String.check(Schema.makeFilter(counterpartyCanonicalInstant)).pipe((schema) =>
  schema.pipe(
    Schema.decodeTo(Schema.toType(Schema.DateTimeUtc), {
      decode: SchemaGetter.transform(DateTime.makeUnsafe),
      encode: SchemaGetter.transform(DateTime.formatIso),
    }),
  ),
);
/** JSON-compatible view retained for existing action, API, and outbox consumers. */
export const CounterpartyIsoTimestampSchema = Schema.toEncoded(CounterpartyInstantSchema);

const CounterpartyLegalEntityIdSchema = CounterpartyUuidSchema.pipe(Schema.brand('LegalEntityId'));
const CounterpartyTenantIdSchema = CounterpartyUuidSchema.pipe(Schema.brand('TenantId'));

export const LegalEntityRefSchema = Schema.Struct({
  moduleId: Schema.Literal('core.identity'),
  resourceId: Schema.toEncoded(CounterpartyLegalEntityIdSchema),
  resourceType: Schema.Literal('core.identity.legal-entity'),
  tenantId: Schema.toEncoded(CounterpartyTenantIdSchema),
});
export type LegalEntityRef = typeof LegalEntityRefSchema.Type;

export const CounterpartyProvenanceSchema = Schema.Struct({
  evidenceReference: CounterpartyTextSchema,
  method: CounterpartyTextSchema,
  reason: Schema.optionalKey(CounterpartyTextSchema),
  source: CounterpartyTextSchema,
});
export type CounterpartyProvenance = typeof CounterpartyProvenanceSchema.Type;

export const CounterpartyCreationProvenanceSchema = Schema.Struct({
  evidenceReference: CounterpartyTextSchema,
  method: CounterpartyTextSchema,
  reason: CounterpartyTextSchema,
  source: CounterpartyTextSchema,
});

/** Bounded provenance explicitly admitted to the Core success audit collector. */
export const CounterpartyAuditEvidenceSchema = Schema.Struct({
  evidenceReference: CounterpartyTextSchema.pipe(Schema.OptionFromNullOr, Schema.toEncoded),
  provenanceMethod: CounterpartyTextSchema,
  provenanceReason: CounterpartyTextSchema,
  provenanceSource: CounterpartyTextSchema,
});

/** Audit evidence for the composed onboarding Action keeps context and role proof distinct. */
export const CounterpartyCustomerOnboardAuditEvidenceSchema = Schema.Struct({
  counterpartyEvidenceReference: CounterpartyTextSchema,
  counterpartyProvenanceMethod: CounterpartyTextSchema,
  counterpartyProvenanceReason: CounterpartyTextSchema,
  counterpartyProvenanceSource: CounterpartyTextSchema,
  customerEvidenceReference: CounterpartyTextSchema,
  customerProvenanceMethod: CounterpartyTextSchema,
  customerProvenanceReason: CounterpartyTextSchema,
  customerProvenanceSource: CounterpartyTextSchema,
});

export const CounterpartyRoleTypeSchema = Schema.Literals(['CUSTOMER', 'SUPPLIER']);
export type CounterpartyRoleType = typeof CounterpartyRoleTypeSchema.Type;

const CounterpartyRoleStateSchema = Schema.Literals(['ACTIVE', 'ENDED', 'SUPERSEDED', 'RETRACTED', 'DISPUTED']);

export const CounterpartyRolePeriodSchema = Schema.Struct({
  endProvenance: CounterpartyProvenanceSchema.pipe(Schema.OptionFromOptionalNullOr, Schema.toEncoded),
  provenance: CounterpartyProvenanceSchema,
  recordedAt: CounterpartyIsoTimestampSchema,
  rolePeriodRef: CounterpartyRolePeriodRefSchema,
  roleType: CounterpartyRoleTypeSchema,
  state: CounterpartyRoleStateSchema,
  validFrom: CounterpartyIsoTimestampSchema,
  validTo: CounterpartyInstantSchema.pipe(Schema.OptionFromNullOr, Schema.toEncoded),
}).check(
  Schema.makeFilter((period) =>
    period.validTo === null || period.validTo >= period.validFrom
      ? undefined
      : [{ issue: 'validTo must not precede validFrom', path: ['validTo'] }],
  ),
);
export type CounterpartyRolePeriod = typeof CounterpartyRolePeriodSchema.Type;

export const CounterpartyPartyProjectionSchema = Schema.Struct({
  archived: Schema.Boolean,
  canonicalPartyRef: PartyRefSchema,
  displayName: CounterpartyTextSchema.pipe(Schema.OptionFromNullOr, Schema.toEncoded),
  partyType: Schema.Literals(['PERSON', 'ORGANIZATION', 'UNRESOLVED']),
  storedPartyRef: PartyRefSchema,
});
/**
 * The party of a counterparty as a read answers it: the display name is a governed field class, so a
 * caller without the identity capability receives the party without it (O17, O58).
 */
export const CounterpartyPartyProjectionViewSchema = Schema.Struct({
  ...CounterpartyPartyProjectionSchema.fields,
  displayName: Schema.optionalKey(CounterpartyPartyProjectionSchema.fields.displayName),
});

const CounterpartyRecordSchema = Schema.Struct({
  counterpartyRef: CounterpartyRefSchema,
  createdAt: CounterpartyIsoTimestampSchema,
  legalEntityRef: LegalEntityRefSchema,
  party: CounterpartyPartyProjectionSchema,
});
export type CounterpartyRecord = typeof CounterpartyRecordSchema.Type;

export const legalEntityRef = (tenantId: string, legalEntityId: string): LegalEntityRef => ({
  moduleId: 'core.identity',
  resourceId: legalEntityId,
  resourceType: 'core.identity.legal-entity',
  tenantId,
});
