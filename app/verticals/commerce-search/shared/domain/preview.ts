import { InitialFullSearchIntentSchema } from './full-search-intent.ts';
import { DiscoveryProductHitSchema } from '@app/commerce-search-contracts/domain/discovery-result';
import { MatchReasonSchema } from '@app/commerce-search-contracts/domain/match-reasons';
import {
  StorefrontCompanySelectionSchema,
  StorefrontRetailSelectionSchema,
  oneSignedInAudience,
} from '@app/commerce-search-contracts/domain/company-selection';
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

/**
 * The trusted edge issues a fresh nonce and carries this exact request across both reads. An optional signed-in
 * selection is the internal storefront hop's opaque Customer Context proof of the real person signed in for the test;
 * it is never an arbitrary customer id, and the receipt binds it with the rest of the request.
 */
export const StaffPreviewAuthorizeRequestSchema = Schema.Struct({
  b2b: Schema.optionalKey(StorefrontCompanySelectionSchema),
  executionNonce: Schema.String.check(Schema.isUUID()),
  /** Explain where this Product stands in both answers and why, instead of listing them. */
  explain: Schema.optionalKey(productRef),
  intent: InitialFullSearchIntentSchema,
  retail: Schema.optionalKey(StorefrontRetailSelectionSchema),
  revisionId: ConfigurationRecordIdSchema.pipe(Schema.brand('ConfigurationRevisionId')),
  storefrontAppId: StorefrontApplicationIdSchema,
}).check(oneSignedInAudience);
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
 * The boost and bury rules of one side's configuration that applied to a hit: their selector matched it and Core
 * summed their amounts into its rank. Applied is not moved: see `clamped` and the hit's `pinned`.
 */
const merchandising = Schema.Struct({
  /** Boost rules that applied to the hit, in the order Core applied them. */
  boosts: Schema.Array(MerchandisingRuleIdSchema),
  /** Bury rules that applied to the hit, likewise. */
  buries: Schema.Array(MerchandisingRuleIdSchema),
  /**
   * The applied amounts summed beyond plus or minus 1,000,000 and Core ranked the hit with that limit, so some of the
   * named rules did not change its rank.
   */
  clamped: Schema.Boolean,
});
/**
 * A Product is explained only from the released page of one side. Hidden, foreign, unknown and
 * merely lower-ranked Products are all `not_in_answer`.
 */
const explained = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('not_in_answer') }),
  Schema.Struct({
    kind: Schema.Literal('in_answer'),
    /** The hit's public match reasons in answer order, each with the query words Core matched by it. */
    matches: Schema.Array(
      Schema.Struct({ queryTerms: Schema.Array(Schema.NonEmptyString), reason: MatchReasonSchema }),
    ),
    /**
     * Present only for a staff member who may also manage the merchandising rules (the receipt states it); absent for
     * anyone else, never an empty list that would read as no rule applied.
     */
    merchandising: Schema.optionalKey(merchandising),
    /**
     * Core placed the hit by a merchandising pin of this side's configuration: its position follows the pin, and no
     * applied boost or bury moves it.
     */
    pinned: Schema.Boolean,
    position: Schema.Int.check(Schema.isBetween({ maximum: pageSize, minimum: 1 })),
  }),
]);
export const GuestPreviewResultSchema = Schema.Union([
  Schema.Struct({ kind: StorefrontSearchEmptySchema.fields.state }),
  Schema.Struct({ kind: Schema.Literal('comparison'), live: side, proposed: side }),
  Schema.Struct({ kind: Schema.Literal('explanation'), live: explained, proposed: explained }),
]);
