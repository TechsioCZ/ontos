/**
 * Demo divergence (demo/sales-crm only): the settings of one storefront product feed (Google, Heureka, Zboží.cz) in one
 * market, what a storefront reads of them and the run it reports back (#2530). The three feeds are independent of each
 * other and of the feed's link lock (`ConfigureFeed`). Prices are not configurable: a feed carries public B2C prices.
 */
import { DateTime, Schema } from 'effect';
import { MarketIdSchema } from './domain/market-offers.ts';
import {
  CatalogCategoryIdSchema,
  FeedNameSchema,
  ProductIdSchema,
  StorefrontAppIdSchema,
  VariantIdSchema,
} from './domain/merchandise-model.ts';

/** Every feed of a market, in the order reads answer them. */
export const FEED_NAMES = FeedNameSchema.literals;
export type FeedName = typeof FeedNameSchema.Type;

/** The public domain of the AKROS shop, whichever environment builds the feed. */
export const AKROS_PUBLIC_ORIGIN = 'https://akros.cz';

/** The approved source domains: the shop's public domain, or the own address of the shop in this environment. */
export const FeedSourceDomainSchema = Schema.Literals(['public', 'environment']);
export type FeedSourceDomain = typeof FeedSourceDomainSchema.Type;

/** Only the AKROS shop has a public domain apart from its environment's own. The first one is the default. */
export const approvedFeedSourceDomains = (
  storefrontAppId: string,
): readonly [FeedSourceDomain, ...FeedSourceDomain[]] =>
  storefrontAppId === 'akros-storefront' ? ['public', 'environment'] : ['environment'];

export const FeedRefreshMinutesSchema = Schema.Int.check(Schema.isBetween({ maximum: 24 * 60, minimum: 15 }));

/** One product left out of the feed, or with `variantId` one variant of it. */
export const FeedExcludedItemSchema = Schema.Struct({
  productId: ProductIdSchema,
  variantId: Schema.optionalKey(VariantIdSchema),
});
export type FeedExcludedItem = typeof FeedExcludedItemSchema.Type;
export const FeedExcludedItemsSchema = Schema.Array(FeedExcludedItemSchema).check(
  Schema.isMaxLength(1000),
  Schema.makeFilter(
    (items) =>
      new Set(items.map(({ productId, variantId }) => `${productId}\n${variantId ?? ''}`)).size === items.length ||
      'An item is excluded once',
  ),
);

/**
 * A shop category and the channel's own category (its text or id) for the products in it. It also applies to the
 * categories below, until one of them has its own mapping. Without a mapping the channel gets the shop's category path.
 */
export const FeedCategoryMappingEntrySchema = Schema.Struct({
  categoryId: CatalogCategoryIdSchema,
  /** No control characters: XML cannot carry them. */
  channelCategory: Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(750), Schema.isPattern(/^\P{Cc}+$/u)),
});
export const FeedCategoryMappingSchema = Schema.Array(FeedCategoryMappingEntrySchema).check(
  Schema.isMaxLength(1000),
  Schema.makeFilter(
    (entries) =>
      new Set(entries.map(({ categoryId }) => categoryId)).size === entries.length || 'A category is mapped once',
  ),
);

export const FeedSettingsSchema = Schema.Struct({
  active: Schema.Boolean,
  categoryMapping: FeedCategoryMappingSchema,
  excludedItems: FeedExcludedItemsSchema,
  refreshMinutes: FeedRefreshMinutesSchema,
  sourceDomain: FeedSourceDomainSchema,
});
export type FeedSettings = typeof FeedSettingsSchema.Type;

/** What applies until someone saves the feed's settings: the whole market's offer, on, from the shop's own domain. */
export const defaultFeedSettings = (storefrontAppId: string): FeedSettings => ({
  active: true,
  categoryMapping: [],
  excludedItems: [],
  refreshMinutes: 15,
  sourceDomain: approvedFeedSourceDomains(storefrontAppId)[0],
});

/** The three feeds of one market of one storefront. */
export const FeedMarketLookupSchema = Schema.Struct({
  marketId: MarketIdSchema,
  storefrontAppId: StorefrontAppIdSchema,
});
export type FeedMarketLookup = typeof FeedMarketLookupSchema.Type;

/** Exactly one feed. */
export const FeedTargetSchema = Schema.Struct({ ...FeedMarketLookupSchema.fields, feed: FeedNameSchema });
export type FeedTarget = typeof FeedTargetSchema.Type;

/** The settings in force of one feed, as the storefront that builds it reads them (`storefrontFeeds`). */
export const EffectiveFeedSettingsSchema = Schema.Struct({
  ...FeedSettingsSchema.fields,
  feed: FeedNameSchema,
  /** Staff asked for a run then: a feed built before it is due now, whatever its interval. */
  runRequestedAt: Schema.optionalKey(Schema.DateTimeUtcFromString),
  /** The origin of `sourceDomain`, without a trailing slash; absent when the deployment states no address. */
  sourceOrigin: Schema.optionalKey(Schema.String),
});
export type EffectiveFeedSettings = typeof EffectiveFeedSettingsSchema.Type;
/** A feed whose saved settings do not decode: only that they do not, so the other feeds keep theirs. */
export const InvalidFeedSettingsSchema = Schema.Struct({
  feed: FeedNameSchema,
  settingsInvalid: Schema.Literal(true),
});
export type InvalidFeedSettings = typeof InvalidFeedSettingsSchema.Type;
export const isInvalidFeedSettings = Schema.is(InvalidFeedSettingsSchema);
export const EffectiveFeedsSchema = Schema.Array(
  Schema.Union([EffectiveFeedSettingsSchema, InvalidFeedSettingsSchema]),
);

/** Why an offer is missing from the feed, or is in it incomplete. */
export const FeedProblemReasonSchema = Schema.Literals([
  'NO_PUBLIC_PRICE',
  'NO_VAT_RATE',
  'UNKNOWN_AVAILABILITY',
  'NO_IMAGE',
  'NO_CATEGORY',
]);
export type FeedProblemReason = typeof FeedProblemReasonSchema.Type;
export const FeedProblemSchema = Schema.Struct({
  name: Schema.String.check(Schema.isMaxLength(200)),
  productId: ProductIdSchema,
  reason: FeedProblemReasonSchema,
  sku: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(120))),
  variantId: Schema.optionalKey(VariantIdSchema),
});
export type FeedProblem = typeof FeedProblemSchema.Type;
/** A run lists at most this many problems; `counts.problems` counts them all. */
export const MAX_FEED_PROBLEMS = 100;
/** UTF-8 bytes for the whole storefront request, including the sample of problems. */
export const FEED_RUN_BODY_BYTES = 65_536;

/** What of the saved settings a build could not apply, and built without. It does not make the run a failed one. */
export const FeedRunNoteSchema = Schema.Literals([
  /** The saved settings do not decode: the last valid ones applied, or the defaults. */
  'SETTINGS_NOT_VALID',
  /** The source domain is not configured or not approved: links lead to the public one. */
  'SOURCE_DOMAIN_NOT_APPROVED',
]);
export type FeedRunNote = typeof FeedRunNoteSchema.Type;

const count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
/** One finished build of one feed. */
export const FeedRunSchema = Schema.Struct({
  counts: Schema.Struct({
    /** Offers left out by `excludedItems`. */
    excluded: count,
    /** Offers written to the feed. */
    offers: count,
    problems: count,
    /** Products read for the feed. */
    products: count,
  }),
  /** Why a FAILED run ended, for staff. */
  failure: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(500))),
  finishedAt: Schema.DateTimeUtcFromString,
  /** Warnings of a run, whatever its result; absent when there are none. */
  notes: Schema.optionalKey(Schema.Array(FeedRunNoteSchema).check(Schema.isMaxLength(10))),
  problems: Schema.Array(FeedProblemSchema).check(Schema.isMaxLength(MAX_FEED_PROBLEMS)),
  result: Schema.Literals(['SUCCEEDED', 'FAILED']),
  startedAt: Schema.DateTimeUtcFromString,
}).check(
  Schema.makeFilter(
    ({ finishedAt, startedAt }) =>
      DateTime.isLessThanOrEqualTo(startedAt, finishedAt) || 'A run finishes after it started',
  ),
  Schema.makeFilter(
    ({ counts, problems }) => problems.length <= counts.problems || 'A run counts every problem it lists',
  ),
);
export type FeedRun = typeof FeedRunSchema.Type;

/** What a storefront sends to the edge (`storefront-orders.record-feed-run`); the edge names the storefront itself. */
export const StorefrontFeedRunRequestSchema = Schema.Struct({
  feed: FeedNameSchema,
  marketId: MarketIdSchema,
  run: FeedRunSchema,
});
export type StorefrontFeedRunRequest = typeof StorefrontFeedRunRequestSchema.Type;
export const StorefrontFeedRunResultSchema = Schema.Struct({ recorded: Schema.Literal(true) });

/** Storefront relay only: the feed's last run. A run that started before the recorded one changes nothing. */
export const RecordFeedRunCommandSchema = Schema.TaggedStruct('RecordFeedRun', {
  ...FeedTargetSchema.fields,
  run: FeedRunSchema,
});
export type RecordFeedRunCommand = typeof RecordFeedRunCommandSchema.Type;
