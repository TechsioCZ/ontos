import { DateTime, Schema } from 'effect';

import {
  DiscoveryExpectedRevisionSchema,
  DiscoveryFieldGrantSchema,
  DiscoveryLocalizedLabelSchema,
  DiscoveryResourceIdSchema,
  DiscoveryRevisionSchema,
  DiscoveryStoredTextSchema,
} from '../domain/discovery-field-use.ts';
import { BindMeasurementUnitSchema } from '../domain/discovery-measurement.ts';

export const DISCOVERY_FIELD_GRANT_CHANGE = 'FIELD_GRANT';
export const DISCOVERY_LOCALIZED_LABEL_CHANGE = 'LOCALIZED_LABEL';
export const DISCOVERY_UNIT_BINDING_CHANGE = 'MEASUREMENT_UNIT_BINDING';
const kinds = Schema.Literals([
  DISCOVERY_FIELD_GRANT_CHANGE,
  DISCOVERY_LOCALIZED_LABEL_CHANGE,
  DISCOVERY_UNIT_BINDING_CHANGE,
]);
const batchLimit = Schema.isMaxLength(50);

// Drizzle writes a Date as ISO text; PostgreSQL does not accept ISO year zero
// or the signed extended years emitted by Date.toISOString().
const writableInstant = Schema.DateTimeUtcFromString.check(
  Schema.makeFilter((instant) => {
    const { year } = DateTime.toPartsUtc(instant);
    return (year >= 1 && year <= 9999) || 'Instant is outside the PostgreSQL timestamp writer range';
  }),
);

const FieldGrantChangeSchema = Schema.Struct({
  decision: Schema.Struct({
    ...DiscoveryFieldGrantSchema.fields,
    effectiveFrom: writableInstant,
    effectiveTo: Schema.optionalKey(writableInstant),
    grantId: Schema.optionalKey(DiscoveryResourceIdSchema),
  }),
  evidenceRefs: Schema.Array(DiscoveryStoredTextSchema.check(Schema.isMaxLength(300))).check(batchLimit),
  expectedRevision: DiscoveryExpectedRevisionSchema,
  kind: Schema.Literal(DISCOVERY_FIELD_GRANT_CHANGE),
}).check(
  Schema.makeFilter(
    ({ decision, expectedRevision }) =>
      (expectedRevision === 0 ? !('grantId' in decision) : decision.grantId !== undefined) ||
      'A grant ID is required only when revising an existing head',
  ),
);
const LocalizedLabelChangeSchema = Schema.Struct({
  decision: Schema.Struct({
    ...DiscoveryLocalizedLabelSchema.fields,
    labelId: Schema.optionalKey(DiscoveryResourceIdSchema),
  }),
  expectedRevision: DiscoveryExpectedRevisionSchema,
  kind: Schema.Literal(DISCOVERY_LOCALIZED_LABEL_CHANGE),
}).check(
  Schema.makeFilter(
    ({ decision, expectedRevision }) =>
      (expectedRevision === 0 ? !('labelId' in decision) : decision.labelId !== undefined) ||
      'A label ID is required only when revising an existing head',
  ),
);
const UnitBindingChangeSchema = Schema.Struct({
  decision: BindMeasurementUnitSchema,
  kind: Schema.Literal(DISCOVERY_UNIT_BINDING_CHANGE),
});

export const GovernDiscoveryAuthorityPayloadSchema = Schema.Struct({
  changes: Schema.NonEmptyArray(
    Schema.Union([FieldGrantChangeSchema, LocalizedLabelChangeSchema, UnitBindingChangeSchema]),
  ).check(batchLimit),
  reason: DiscoveryStoredTextSchema.check(Schema.isMaxLength(1000)),
});
export type GovernDiscoveryAuthorityPayload = typeof GovernDiscoveryAuthorityPayloadSchema.Type;

/** Committed decisions, in request order. Each revision belongs to its own authority head. */
export const GovernDiscoveryAuthorityResultSchema = Schema.Struct({
  changes: Schema.NonEmptyArray(
    Schema.Struct({ id: DiscoveryResourceIdSchema, kind: kinds, revision: DiscoveryRevisionSchema }),
  ).check(batchLimit),
});
export type GovernDiscoveryAuthorityResult = typeof GovernDiscoveryAuthorityResultSchema.Type;
