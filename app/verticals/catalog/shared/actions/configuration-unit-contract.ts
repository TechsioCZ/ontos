import { Schema } from 'effect';

import { ConfigurationUnitRefSchema } from '../resources/configuration-unit.ts';

export const ConfigurationUnitTextSchema = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(1000),
  Schema.isTrimmed(),
);
export const ConfigurationUnitEvidenceRefsSchema = Schema.Array(
  Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300), Schema.isTrimmed()),
).check(Schema.isMinLength(1));
const exactPositiveRatio = Schema.String.check(
  Schema.isPattern(/^(?:0|[1-9]\d{0,63})(?:\.\d{1,64})?$/u),
  Schema.makeFilter((text) => (/^0(?:\.0+)?$/u.test(text) ? 'A unit ratio must be positive' : undefined)),
);
/**
 * One unit equals `numerator / denominator` of the exact base Unit revision. This is the merchant's
 * own, exact statement; Catalog converts measured values only along such recorded relationships.
 */
export const ConfigurationUnitBaseSchema = Schema.Struct({
  denominator: exactPositiveRatio,
  numerator: exactPositiveRatio,
  revision: Schema.Int.check(Schema.isGreaterThan(0)),
  unitRef: ConfigurationUnitRefSchema,
});
export type ConfigurationUnitBase = typeof ConfigurationUnitBaseSchema.Type;
export const ConfigurationUnitAuditEvidenceSchema = Schema.Struct({
  evidenceRefs: ConfigurationUnitEvidenceRefsSchema,
  reason: ConfigurationUnitTextSchema,
});
export const ConfigurationUnitMutationResultSchema = Schema.Struct({
  revision: Schema.Int.check(Schema.isGreaterThan(0)),
  unit: ConfigurationUnitRefSchema,
});

export class ConfigurationUnitActionError extends Schema.TaggedError<ConfigurationUnitActionError>()(
  'ConfigurationUnitActionError',
  {
    code: Schema.Literals(['configuration_unit_invalid', 'configuration_unit_stale', 'configuration_unit_unavailable']),
    reason: Schema.String,
  },
) {}
