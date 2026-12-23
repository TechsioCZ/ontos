import { SignedInStorefrontDiscoveryContextSchema } from '@app/commerce-customer-context-contracts/signed-in-storefront-discovery-context';
import { InitialFullSearchIntentSchema } from './full-search-intent.ts';
import { DiscoveryProductHitSchema } from './discovery-result.ts';
import { MatchReasonSchema } from './match-reasons.ts';
import {
  StorefrontCompanySelectionSchema,
  StorefrontRetailSelectionSchema,
  oneSignedInAudience,
} from './company-selection.ts';
import {
  StorefrontFullSearchResultsSchema,
  StorefrontSearchEmptySchema,
  StorefrontSearchProductPageSchema,
} from './storefront-search.ts';
import { StorefrontApplicationIdSchema } from '@app/storefront-registry-contracts/current-storefront-application';
import { Schema } from 'effect';
import { ConfigurationRecordIdSchema, MerchandisingRuleIdSchema } from './configuration-identity.ts';

export { STOREFRONT_SEARCH_PARSE_OPTIONS as PREVIEW_PARSE_OPTIONS } from './storefront-search.ts';

const { productRef } = DiscoveryProductHitSchema.fields.identity.fields;
const pageSize = 24;

/** Staff select the audience. Only the storefront relay supplies Customer Context's fresh proof. */
export const StaffPreviewAuthorizeRequestSchema = Schema.Struct({
  audience: Schema.optionalKey(
    Schema.Union([
      Schema.Struct({
        channel: Schema.Literal('B2C'),
        marketId: StorefrontRetailSelectionSchema.fields.marketId,
        retailProfileId: SignedInStorefrontDiscoveryContextSchema.fields.retailProfileId,
      }),
      Schema.Struct({
        channel: Schema.Literal('B2B'),
        counterpartyId: StorefrontCompanySelectionSchema.fields.counterpartyId,
        marketId: StorefrontCompanySelectionSchema.fields.marketId,
      }),
    ]),
  ),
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
  request: Schema.Struct({
    ...StaffPreviewAuthorizeRequestSchema.fields,
    b2b: Schema.optionalKey(StorefrontCompanySelectionSchema),
    retail: Schema.optionalKey(StorefrontRetailSelectionSchema),
  }).check(oneSignedInAudience),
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
