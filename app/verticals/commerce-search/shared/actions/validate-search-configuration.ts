import { Schema } from 'effect';

import { ConfigurationTargetSchema } from '../configuration/policy.ts';
import { ValidationProblemCodeSchema, ValidationWarningCodeSchema } from '../configuration/validation-codes.ts';
import { ConfigurationCounterSchema, ConfigurationRecordIdSchema } from './save-search-configuration-draft.ts';

export const ValidateSearchConfigurationPayloadSchema = Schema.Struct({
  expectedGeneration: ConfigurationCounterSchema,
  revisionId: ConfigurationRecordIdSchema,
  target: ConfigurationTargetSchema,
});

export type ValidateSearchConfigurationPayload = typeof ValidateSearchConfigurationPayloadSchema.Type;

const warnings = Schema.Array(ValidationWarningCodeSchema);

export const ValidationVerdictSchema = Schema.Union([
  Schema.Struct({ outcome: Schema.Literal('READY'), problems: Schema.Tuple([]), warnings }),
  Schema.Struct({
    outcome: Schema.Literal('BLOCKED'),
    problems: Schema.NonEmptyArray(ValidationProblemCodeSchema),
    warnings,
  }),
]);

const validationRecordFields = {
  observedGeneration: ConfigurationCounterSchema,
  revisionId: ConfigurationRecordIdSchema,
  validationId: ConfigurationRecordIdSchema,
};

const [ready, blocked] = ValidationVerdictSchema.members;
export const ValidateSearchConfigurationResultSchema = Schema.Union([
  ready.mapFields((fields) => ({ ...fields, ...validationRecordFields })),
  blocked.mapFields((fields) => ({ ...fields, ...validationRecordFields })),
]);
