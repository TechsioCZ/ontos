import { Schema } from 'effect'; // oxlint-disable-line eslint/max-classes-per-file -- These tagged failures form one cohesive owner vocabulary; expires: 2027-03-31.

export class StaleDraft extends Schema.TaggedError<StaleDraft>()('STALE_DRAFT', {
  current: Schema.Number,
  expected: Schema.Number,
}) {}

export class StaleGeneration extends Schema.TaggedError<StaleGeneration>()('STALE_GENERATION', {
  current: Schema.Number,
  expected: Schema.Number,
}) {}

export class StaleValidation extends Schema.TaggedError<StaleValidation>()('STALE_VALIDATION', {
  reason: Schema.String,
}) {}

export class InvocationConflict extends Schema.TaggedError<InvocationConflict>()('INVOCATION_CONFLICT', {
  invocation: Schema.String,
}) {}

export class ConfigurationPersistenceUnavailable extends Schema.TaggedError<ConfigurationPersistenceUnavailable>()(
  'CONFIGURATION_PERSISTENCE_UNAVAILABLE',
  { cause: Schema.Unknown },
) {}

export class ConfigurationNotFound extends Schema.TaggedError<ConfigurationNotFound>()('CONFIGURATION_NOT_FOUND', {
  id: Schema.String,
}) {}

export class InvalidConfigurationWrite extends Schema.TaggedError<InvalidConfigurationWrite>()(
  'INVALID_CONFIGURATION_WRITE',
  {
    reason: Schema.String,
  },
) {}
