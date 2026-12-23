import { Schema } from 'effect';
import { ConfigurationLegalEntityIdSchema, MethodConfigurationSchema } from '../domain/configuration.ts';

export const ConfigureMethodPayloadSchema = Schema.Struct({
  configuration: MethodConfigurationSchema,
  expectedRevision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  legalEntityId: ConfigurationLegalEntityIdSchema,
});
export const ConfigureMethodResultSchema = Schema.Struct({ revision: Schema.Int });
export type ConfigureMethodPayload = typeof ConfigureMethodPayloadSchema.Type;
