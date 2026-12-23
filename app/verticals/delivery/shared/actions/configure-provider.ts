import { Schema } from 'effect';
import { ConfigurationLegalEntityIdSchema, ProviderConfigurationSchema } from '../domain/configuration.ts';

export const ConfigureProviderPayloadSchema = Schema.Struct({
  configuration: ProviderConfigurationSchema,
  expectedRevision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  legalEntityId: ConfigurationLegalEntityIdSchema,
});
export const ConfigureProviderResultSchema = Schema.Struct({ revision: Schema.Int });
export type ConfigureProviderPayload = typeof ConfigureProviderPayloadSchema.Type;
