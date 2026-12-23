import { Schema } from 'effect';

import { BusinessDefaultsSchema } from '../configuration/policy.ts';
import { ConfigurationRecordIdSchema } from '@app/commerce-search-contracts/domain/configuration-identity';
import { ConfigurationCounterSchema } from './save-search-configuration-draft.ts';

const validationId = ConfigurationRecordIdSchema;

export const sharedActivationOperations = [
  Schema.Struct({ kind: Schema.Literal('ACTIVATE'), revisionId: ConfigurationRecordIdSchema, validationId }),
  Schema.Struct({ activationId: ConfigurationRecordIdSchema, kind: Schema.Literal('ROLLBACK'), validationId }),
  Schema.Struct({ kind: Schema.Literal('RESET') }),
] as const;

export const ActivateTenantSearchConfigurationPayloadSchema = Schema.Struct({
  expectedGeneration: ConfigurationCounterSchema,
  operation: Schema.Union([
    ...sharedActivationOperations,
    Schema.Struct({
      kind: Schema.Literal('ADOPT_DEFAULTS'),
      validationId,
      version: BusinessDefaultsSchema.fields.version,
    }),
  ]),
});

export type ActivateTenantSearchConfigurationPayload = typeof ActivateTenantSearchConfigurationPayloadSchema.Type;

export const ActivateTenantSearchConfigurationResultSchema = Schema.Struct({
  activationId: ConfigurationRecordIdSchema,
  generation: ConfigurationCounterSchema.check(Schema.isGreaterThan(0)),
  revisionId: ConfigurationRecordIdSchema,
});
