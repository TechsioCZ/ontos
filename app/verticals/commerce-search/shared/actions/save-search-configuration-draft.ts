import { Schema } from 'effect';

import { ConfigurationTargetSchema, OptionsLayerSchema, optionsLayerKey } from '../configuration/policy.ts';

export { ConfigurationTargetSchema as ConfigurationActionTargetSchema } from '../configuration/policy.ts';

export const CONFIGURATION_ACTION_PARSE_OPTIONS = { onExcessProperty: 'error' } as const;

const TENANT = 'TENANT';
export const ConfigurationCounterSchema = Schema.Int.check(Schema.isBetween({ maximum: 2_147_483_647, minimum: 0 }));
export const ConfigurationRecordIdSchema = Schema.String.check(
  Schema.isUUID(),
  Schema.makeFilter((value) => value === value.toLowerCase()),
).pipe(Schema.brand('ConfigurationRecordId'));

export const SaveSearchConfigurationDraftPayloadSchema = Schema.Struct({
  expectedDraftVersion: ConfigurationCounterSchema,
  options: Schema.Array(OptionsLayerSchema),
  target: ConfigurationTargetSchema,
}).check(
  Schema.makeFilter(
    ({ options, target }) =>
      new Set(options.map(optionsLayerKey)).size === options.length &&
      options.every((layer) =>
        target.kind === TENANT
          ? !('storefrontAppId' in layer)
          : 'storefrontAppId' in layer && layer.storefrontAppId === target.storefrontAppId,
      ),
  ),
);

export type SaveSearchConfigurationDraftPayload = typeof SaveSearchConfigurationDraftPayloadSchema.Type;

export const SaveSearchConfigurationDraftResultSchema = Schema.Struct({
  draftVersion: ConfigurationCounterSchema.check(Schema.isGreaterThan(0)),
  revisionId: ConfigurationRecordIdSchema,
});
