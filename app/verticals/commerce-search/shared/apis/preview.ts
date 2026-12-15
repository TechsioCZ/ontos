import { InitialFullSearchIntentSchema } from '../domain/full-search-intent.ts';
import { DiscoveryProductHitSchema } from '@app/commerce-search-contracts/domain/discovery-result';
import {
  StorefrontListingFacetsSchema,
  StorefrontSearchEmptySchema,
  StorefrontSearchProductPageSchema,
} from '@app/commerce-search-contracts/domain/storefront-search';
import { StorefrontApplicationIdSchema } from '@app/storefront-registry-contracts/current-storefront-application';
import { Schema } from 'effect';
import { ConfigurationRecordIdSchema } from '../actions/save-search-configuration-draft.ts';

export { STOREFRONT_SEARCH_PARSE_OPTIONS as PREVIEW_PARSE_OPTIONS } from '@app/commerce-search-contracts/domain/storefront-search';

/** The trusted edge issues a fresh nonce and carries this exact request across both reads. */
export const StaffPreviewAuthorizeRequestSchema = Schema.Struct({
  executionNonce: Schema.String.check(Schema.isUUID()),
  intent: InitialFullSearchIntentSchema,
  revisionId: ConfigurationRecordIdSchema.pipe(Schema.brand('ConfigurationRevisionId')),
  storefrontAppId: StorefrontApplicationIdSchema,
});
export const StaffPreviewAuthorizeResultSchema = Schema.RedactedFromValue(Schema.NonEmptyString);
export const GuestPreviewRequestSchema = Schema.Struct({
  proof: StaffPreviewAuthorizeResultSchema,
  request: StaffPreviewAuthorizeRequestSchema,
});

const side = Schema.Struct({
  facets: StorefrontListingFacetsSchema.members[0],
  productRefs: Schema.Array(DiscoveryProductHitSchema.fields.identity.fields.productRef).check(Schema.isMaxLength(24)),
  total: StorefrontSearchProductPageSchema.fields.total.schema.fields.value,
});
export const GuestPreviewResultSchema = Schema.Union([
  Schema.Struct({ kind: StorefrontSearchEmptySchema.fields.state }),
  Schema.Struct({ kind: Schema.Literal('comparison'), live: side, proposed: side }),
]);
