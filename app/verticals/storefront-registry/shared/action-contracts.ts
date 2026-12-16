import { PrincipalIdSchema } from '@app/core-runtime/access/ids';
import { StorefrontRoutingSchema, languageProblem } from '@app/storefront-registry-contracts/storefront-host';
import { StorefrontApplicationRefSchema } from './resources/storefront-application.ts';
import {
  NormalizedHostSchema,
  NormalizedPathSchema,
  StorefrontApplicationIdentitySchema,
  StorefrontLanguageSchema,
  StorefrontRouteTargetSchema,
} from '@app/storefront-url-contracts';
import { StorefrontChannelSchema, StorefrontRegistryInstantSchema } from '@app/storefront-registry-contracts';
import { DateTime, Schema } from 'effect';

export const StorefrontApplicationRevisionSchema = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));
export const StorefrontRegistryGenerationSchema = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
export const StorefrontAdministrationReasonSchema = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(500),
  Schema.isTrimmed(),
);
export const StorefrontApplicationChannelsSchema = Schema.Array(StorefrontChannelSchema).check(
  Schema.isMinLength(1),
  Schema.makeFilter((values) => new Set(values).size === values.length || 'Allowed channels must be unique'),
);

export const StorefrontApplicationLifecycleSchema = Schema.Literals(['DRAFT', 'ACTIVE', 'SUSPENDED', 'RETIRED']);

export const StorefrontApplicationEffectiveIntervalSchema = Schema.Struct({
  effectiveFrom: StorefrontRegistryInstantSchema,
  effectiveTo: Schema.optionalKey(StorefrontRegistryInstantSchema),
}).check(
  Schema.makeFilter(({ effectiveFrom, effectiveTo }) =>
    effectiveTo === undefined ||
    DateTime.toEpochMillis(DateTime.makeUnsafe(effectiveFrom)) <
      DateTime.toEpochMillis(DateTime.makeUnsafe(effectiveTo))
      ? undefined
      : 'Effective interval end must be after its start',
  ),
);

export class StorefrontApplicationCommandRejected extends Schema.TaggedError<StorefrontApplicationCommandRejected>()(
  'StorefrontApplicationCommandRejected',
  {
    code: Schema.Literals([
      'application_already_registered',
      'application_not_found',
      'revision_conflict',
      'routing_address_conflict',
      'routing_host_not_current',
      'retired_lifecycle_terminal',
    ]),
    reason: StorefrontAdministrationReasonSchema,
  },
) {}

export const ChangeStorefrontAddressPayloadSchema = Schema.Struct({
  application: StorefrontApplicationIdentitySchema,
  disposition: Schema.Literals(['CANONICAL', 'PERMANENT', 'TEMPORARY', 'RESERVED', 'GONE']),
  expectedRevision: Schema.Int.check(Schema.isBetween({ maximum: 2_147_483_646, minimum: 0 })),
  host: NormalizedHostSchema,
  language: StorefrontLanguageSchema,
  path: NormalizedPathSchema.check(Schema.isPattern(/^(?:\/|(?:\/[a-z0-9]+(?:-[a-z0-9]+)*)+)$/u)),
  reason: StorefrontAdministrationReasonSchema,
  target: StorefrontRouteTargetSchema,
});

export const ChangeStorefrontAddressResultSchema = Schema.Struct({
  changed: Schema.Boolean,
  revision: Schema.Int.check(Schema.isGreaterThan(0)),
});

// Validate the complete language set before submitting a single transition. Persistence
// compares all other routes under the application lock and preserves every non-language field.
export const ChangeStorefrontLanguagePayloadSchema = Schema.Struct({
  defaultLanguage: StorefrontRoutingSchema.fields.defaultLanguage,
  expectedRevision: StorefrontApplicationRevisionSchema,
  language: StorefrontLanguageSchema,
  languages: StorefrontRoutingSchema.fields.languages,
  operation: Schema.Literals(['CREATE', 'PREPARE', 'ENABLE', 'DISABLE']),
  reason: StorefrontAdministrationReasonSchema,
  storefrontApplicationRef: StorefrontApplicationRefSchema,
}).check(
  Schema.makeFilter(languageProblem),
  Schema.makeFilter(
    ({ language, languages }) =>
      languages.some((entry) => entry.language === language) || 'The changed language must be present',
  ),
);

export const ChangeStorefrontLanguageResultSchema = Schema.Struct({
  changed: Schema.Boolean,
  generation: StorefrontRegistryGenerationSchema,
  previousRevision: StorefrontApplicationRevisionSchema,
  revision: StorefrontApplicationRevisionSchema,
  storefrontApplicationRef: StorefrontApplicationRefSchema,
});

export const ManageStorefrontReaderPayloadSchema = Schema.Struct({
  application: StorefrontApplicationIdentitySchema,
  expectedRevision: Schema.Int.check(Schema.isBetween({ maximum: 2_147_483_646, minimum: 0 })),
  operation: Schema.Literals(['GRANT', 'REVOKE']),
  purpose: Schema.Literals(['SEARCH', 'PUBLICATION']),
  readerPrincipalId: PrincipalIdSchema.check(Schema.isLowercased()),
  reason: StorefrontAdministrationReasonSchema,
});
export const ManageStorefrontReaderResultSchema = Schema.Struct({
  changed: Schema.Boolean,
  revision: StorefrontApplicationRevisionSchema,
});
