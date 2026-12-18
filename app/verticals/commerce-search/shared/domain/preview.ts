import { InitialFullSearchIntentSchema } from './full-search-intent.ts';
import { DiscoveryProductHitSchema } from '@app/commerce-search-contracts/domain/discovery-result';
import { MatchReasonSchema } from '@app/commerce-search-contracts/domain/match-reasons';
import {
  StorefrontFullSearchResultsSchema,
  StorefrontSearchEmptySchema,
  StorefrontSearchProductPageSchema,
} from '@app/commerce-search-contracts/domain/storefront-search';
import { StorefrontApplicationIdSchema } from '@app/storefront-registry-contracts/current-storefront-application';
import { Schema } from 'effect';
import { ConfigurationRecordIdSchema } from '../actions/save-search-configuration-draft.ts';
import { MerchandisingRuleIdSchema } from '../configuration/merchandising.ts';

export { STOREFRONT_SEARCH_PARSE_OPTIONS as PREVIEW_PARSE_OPTIONS } from '@app/commerce-search-contracts/domain/storefront-search';

const { productRef } = DiscoveryProductHitSchema.fields.identity.fields;
const pageSize = 24;

/** The trusted edge issues a fresh nonce and carries this exact request across both reads. */
export const StaffPreviewAuthorizeRequestSchema = Schema.Struct({
  executionNonce: Schema.String.check(Schema.isUUID()),
  /** Explain where this Product stands in both answers and why, instead of listing them. */
  explain: Schema.optionalKey(productRef),
  intent: InitialFullSearchIntentSchema,
  revisionId: ConfigurationRecordIdSchema.pipe(Schema.brand('ConfigurationRevisionId')),
  storefrontAppId: StorefrontApplicationIdSchema,
});
export const StaffPreviewAuthorizeResultSchema = Schema.RedactedFromValue(Schema.NonEmptyString);
export const GuestPreviewRequestSchema = Schema.Struct({
  proof: StaffPreviewAuthorizeResultSchema,
  request: StaffPreviewAuthorizeRequestSchema,
});

/** One side's Products and the group order of the configuration that side was computed under. */
const side = Schema.Struct({
  groupOrder: StorefrontFullSearchResultsSchema.fields.groupOrder,
  productRefs: Schema.Array(productRef).check(Schema.isMaxLength(pageSize)),
  total: StorefrontSearchProductPageSchema.fields.total.schema.fields.value,
});
/**
 * A Product is explained only from the released page of one side. Hidden, foreign, unknown and
 * merely lower-ranked Products are all `not_in_answer`.
 */
const explained = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('not_in_answer') }),
  Schema.Struct({
    /** Boost rules of this side's configuration that Core added to the hit's rank, in the order Core applied them. */
    boosts: Schema.Array(MerchandisingRuleIdSchema),
    /** Bury rules of this side's configuration that Core subtracted from the hit's rank, likewise. */
    buries: Schema.Array(MerchandisingRuleIdSchema),
    kind: Schema.Literal('in_answer'),
    /** The hit's public match reasons in answer order, each with the query words Core matched by it. */
    matches: Schema.Array(
      Schema.Struct({ queryTerms: Schema.Array(Schema.NonEmptyString), reason: MatchReasonSchema }),
    ),
    /** Core placed the hit by a merchandising pin of this side's configuration. */
    pinned: Schema.Boolean,
    position: Schema.Int.check(Schema.isBetween({ maximum: pageSize, minimum: 1 })),
  }),
]);
export const GuestPreviewResultSchema = Schema.Union([
  Schema.Struct({ kind: StorefrontSearchEmptySchema.fields.state }),
  Schema.Struct({ kind: Schema.Literal('comparison'), live: side, proposed: side }),
  Schema.Struct({ kind: Schema.Literal('explanation'), live: explained, proposed: explained }),
]);
