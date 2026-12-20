import { Schema } from 'effect';

import { StorefrontConfigurationTargetSchema, TenantConfigurationTargetSchema } from '../configuration/policy.ts';
import { ValidationProblemCodeSchema, ValidationWarningCodeSchema } from '../configuration/validation-codes.ts';
import { ConfigurationRecordIdSchema } from '@app/commerce-search-contracts/domain/configuration-identity';
import { ConfigurationCounterSchema } from './save-search-configuration-draft.ts';

export const ValidateTenantSearchConfigurationPayloadSchema = Schema.Struct({
  expectedGeneration: ConfigurationCounterSchema,
  revisionId: ConfigurationRecordIdSchema,
  target: TenantConfigurationTargetSchema,
});

export type ValidateTenantSearchConfigurationPayload = typeof ValidateTenantSearchConfigurationPayloadSchema.Type;

export const ValidateStorefrontSearchConfigurationPayloadSchema = Schema.Struct({
  expectedGeneration: ConfigurationCounterSchema,
  revisionId: ConfigurationRecordIdSchema,
  target: StorefrontConfigurationTargetSchema,
});

export type ValidateStorefrontSearchConfigurationPayload =
  typeof ValidateStorefrontSearchConfigurationPayloadSchema.Type;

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
