import { DateTime, Effect, Option, Schema, SchemaIssue, SchemaTransformation } from 'effect';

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

// Extra fractional digits must be zero; the final assertion also excludes a trailing newline.
const wireInstant =
  /^(?<year>\d{4})-(?<month>\d{2})-(?<day>\d{2})T(?<hour>\d{2}):(?<minute>[0-5]\d):(?<second>[0-5]\d)(?:\.(?<fraction>\d{1,3})0*)?(?:Z|(?<sign>[+-])(?<offsetHour>[01]\d|2[0-3]):(?<offsetMinute>[0-5]\d))(?![\s\S])/u;

const parseWireInstant = (text: string): Option.Option<DateTime.Utc> => {
  const parts = wireInstant.exec(text)?.groups;
  if (parts === undefined) {
    return Option.none();
  }
  const year = Number(parts['year']);
  const month = Number(parts['month']);
  const day = Number(parts['day']);
  const hour = Number(parts['hour']);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const monthLengths = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (year === 0 || day < 1 || day > (monthLengths[month - 1] ?? 0) || hour > 23) {
    return Option.none();
  }
  const civil = DateTime.makeUnsafe({
    day,
    hour,
    millisecond: Number((parts['fraction'] ?? '').padEnd(3, '0')),
    minute: Number(parts['minute']),
    month,
    second: Number(parts['second']),
    year,
  });
  const offset = Number(parts['offsetHour'] ?? 0) * 60 + Number(parts['offsetMinute'] ?? 0);
  return civil.pipe(DateTime.add({ minutes: parts['sign'] === '-' ? offset : -offset }), Option.some);
};

const writableInstant = Schema.String.pipe(
  Schema.decodeTo(
    Schema.DateTimeUtc,
    SchemaTransformation.transformEffect({
      decode: (text, options) =>
        Option.match(parseWireInstant(text), {
          onNone: () =>
            Effect.fail(
              new SchemaIssue.InvalidValue(
                { expected: 'a complete ISO instant at millisecond precision' },
                text,
                options,
              ),
            ),
          onSome: Effect.succeed,
        }),
      encode: (instant) => instant.pipe(DateTime.formatIso, Effect.succeed),
    }),
  ),
).check(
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
