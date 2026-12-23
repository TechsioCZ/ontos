import { ConfigurationRecordIdSchema } from '@app/commerce-search-contracts/domain/configuration-identity';
import { Schema } from 'effect';

import {
  BusinessDefaultsSchema,
  OptionsLayerSchema,
  StorefrontConfigurationTargetSchema,
  TenantConfigurationTargetSchema,
  optionsLayerKey,
} from '../configuration/policy.ts';

export const CONFIGURATION_ACTION_PARSE_OPTIONS = { onExcessProperty: 'error' } as const;

export const ConfigurationCounterSchema = Schema.Int.check(Schema.isBetween({ maximum: 2_147_483_647, minimum: 0 }));

export const SaveTenantSearchConfigurationDraftPayloadSchema = Schema.Union([
  Schema.Struct({
    adoptDefaults: BusinessDefaultsSchema.fields.version,
    expectedDraftVersion: ConfigurationCounterSchema,
    target: TenantConfigurationTargetSchema,
  }),
  Schema.Struct({
    adoptDefaults: Schema.optionalKey(Schema.Never),
    expectedDraftVersion: ConfigurationCounterSchema,
    options: Schema.Array(OptionsLayerSchema),
    target: TenantConfigurationTargetSchema,
  }).check(
    Schema.makeFilter(
      ({ options }) =>
        new Set(options.map(optionsLayerKey)).size === options.length &&
        options.every((layer) => !('storefrontAppId' in layer)),
    ),
  ),
]);

export type SaveTenantSearchConfigurationDraftPayload = typeof SaveTenantSearchConfigurationDraftPayloadSchema.Type;

export const SaveStorefrontSearchConfigurationDraftPayloadSchema = Schema.Struct({
  expectedDraftVersion: ConfigurationCounterSchema,
  options: Schema.Array(OptionsLayerSchema),
  target: StorefrontConfigurationTargetSchema,
}).check(
  Schema.makeFilter(
    ({ options, target }) =>
      new Set(options.map(optionsLayerKey)).size === options.length &&
      options.every((layer) => 'storefrontAppId' in layer && layer.storefrontAppId === target.storefrontAppId),
  ),
);

export type SaveStorefrontSearchConfigurationDraftPayload =
  typeof SaveStorefrontSearchConfigurationDraftPayloadSchema.Type;

export const SaveSearchConfigurationDraftResultSchema = Schema.Struct({
  draftVersion: ConfigurationCounterSchema.check(Schema.isGreaterThan(0)),
  revisionId: ConfigurationRecordIdSchema,
});
