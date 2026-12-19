import { DateTime, Effect, Match, Option, Schema } from 'effect';

import {
  ChannelSchema,
  CommerceMarketIdSchema,
  LanguageTagSchema,
  OfferCurrencySchema,
  PublicAudienceSchema,
  SellingLegalEntityIdSchema,
  SiteHostSchema,
  SitePathPrefixSchema,
  StorefrontAppIdSchema,
  StorefrontApplicationUuidSchema,
  canonicalKey,
} from './identifiers.ts';
import { FeedOutputSchema } from './outputs.ts';
import type { PublicationOutput } from './outputs.ts';

/*
 * The exact Publication Context of one target (#1720). It is a D27 term for the scope of a derived output: not a
 * Purchasing Context and not a grant. Whatever a Tenant declares here stays unverified until its owner's own evidence
 * names the same value. The context has no customer, Counterparty, session or price field, so none can be carried.
 */

/** Both identifiers of a Storefront Application. The Registry UUID is never filled in from the `storefrontAppId`. */
export const ApplicationRefSchema = Schema.Struct({
  storefrontAppId: StorefrontAppIdSchema,
  storefrontApplicationId: StorefrontApplicationUuidSchema,
});
export type ApplicationRef = typeof ApplicationRefSchema.Type;

/** Selling Legal Entity, Commerce Market and currency of an offer. A host or a language never selects one. */
export const CommercialScopeSchema = Schema.Struct({
  currency: OfferCurrencySchema,
  marketId: CommerceMarketIdSchema,
  sellingLegalEntityId: SellingLegalEntityIdSchema,
});
export type CommercialScope = typeof CommercialScopeSchema.Type;

/**
 * Everything that decides what an offer means to its buyer: the application, the Channel and the commercial scope. A B2C
 * and a B2B target of one Market are two selling scopes, so an owner is never asked about a Market alone.
 */
export const SellingScopeSchema = Schema.Struct({
  application: ApplicationRefSchema,
  channel: ChannelSchema,
  commercial: CommercialScopeSchema,
});
export type SellingScope = typeof SellingScopeSchema.Type;

/** The host and path boundary of one Storefront Site Scope, which the OntOS Registry (D25) owns. Its languages are not part of the target's identity. */
const SiteAreaSchema = Schema.Struct({ host: SiteHostSchema, pathPrefix: SitePathPrefixSchema });
export type SiteArea = typeof SiteAreaSchema.Type;

/** A product feed of exactly one language, commercial scope and recipient format. */
export const FeedContextSchema = Schema.TaggedStruct('FeedContext', {
  application: ApplicationRefSchema,
  audience: PublicAudienceSchema,
  channel: ChannelSchema,
  commercial: CommercialScopeSchema,
  language: LanguageTagSchema,
  output: FeedOutputSchema,
});
export type FeedContext = typeof FeedContextSchema.Type;

/** A sitemap of exactly one approved site scope. It covers every eligible language inside it. */
export const SitemapContextSchema = Schema.TaggedStruct('SitemapContext', {
  application: ApplicationRefSchema,
  audience: PublicAudienceSchema,
  channel: ChannelSchema,
  siteArea: SiteAreaSchema,
});
export type SitemapContext = typeof SitemapContextSchema.Type;

export const PublicationContextSchema = Schema.Union([FeedContextSchema, SitemapContextSchema]);
type PublicationContext = typeof PublicationContextSchema.Type;

export class PublicationContextInvalid extends Schema.TaggedError<PublicationContextInvalid>()(
  'PublicationContextInvalid',
  { reason: Schema.String },
) {}

/** Decodes a declared context. An unknown field, such as a customer or Counterparty, refuses the whole context. */
export const validatePublicationContext = (
  declared: typeof PublicationContextSchema.Encoded,
): Effect.Effect<PublicationContext, PublicationContextInvalid> =>
  Schema.decodeUnknownEffect(PublicationContextSchema)(declared, { onExcessProperty: 'error' }).pipe(
    Effect.mapError((issue) => new PublicationContextInvalid({ reason: String(issue) })),
  );

export const sellingScopeOf = ({ application, channel, commercial }: FeedContext): SellingScope => ({
  application,
  channel,
  commercial,
});

export const outputOf = (context: PublicationContext): PublicationOutput =>
  Match.value(context).pipe(
    Match.discriminatorsExhaustive('_tag')({
      FeedContext: ({ output }): PublicationOutput => output,
      SitemapContext: (): PublicationOutput => 'SITEMAP',
    }),
  );

const applicationKey = ({ storefrontAppId, storefrontApplicationId }: ApplicationRef): readonly string[] => [
  storefrontApplicationId,
  storefrontAppId,
];

/**
 * The canonical identity of a target inside its Tenant. Two targets share it only if they are the same target. A
 * sitemap's identity names the site area, the Channel and the audience and no language, so a language added to or
 * removed from the area keeps the target; a feed's names its single language and commercial scope.
 */
export const contextIdentityKey = (context: PublicationContext): string =>
  Match.value(context).pipe(
    Match.discriminatorsExhaustive('_tag')({
      FeedContext: ({ application, audience, channel, commercial, language, output }) =>
        canonicalKey(
          'feed',
          output,
          ...applicationKey(application),
          channel,
          audience,
          language,
          commercial.marketId,
          commercial.sellingLegalEntityId,
          commercial.currency,
        ),
      SitemapContext: ({ application, audience, channel, siteArea }) =>
        canonicalKey('sitemap', ...applicationKey(application), channel, audience, siteArea.host, siteArea.pathPrefix),
    }),
  );

export const ContextDimensionSchema = Schema.Literals([
  'STOREFRONT_APPLICATION',
  'CHANNEL',
  'AUDIENCE',
  'SITE_SCOPE',
  'COMMERCIAL_SCOPE',
  'LANGUAGE',
  'RECIPIENT',
]);
export type ContextDimension = typeof ContextDimensionSchema.Type;

const isFeedContext = Schema.is(FeedContextSchema);
const isSitemapContext = Schema.is(SitemapContextSchema);

const onFeed = <A>(context: PublicationContext, read: (feed: FeedContext) => A): A | undefined =>
  isFeedContext(context) ? read(context) : undefined;

const onSitemap = <A>(context: PublicationContext, read: (sitemap: SitemapContext) => A): A | undefined =>
  isSitemapContext(context) ? read(context) : undefined;

/** The value of one dimension as an owner is asked to confirm it, in the same canonical form evidence must name. */
const dimensionValue = (context: PublicationContext, dimension: ContextDimension): string | undefined =>
  Match.value(dimension).pipe(
    Match.withReturnType<string | undefined>(),
    Match.when('STOREFRONT_APPLICATION', () => canonicalKey(...applicationKey(context.application))),
    Match.when('CHANNEL', () => context.channel),
    Match.when('AUDIENCE', () => context.audience),
    Match.when('SITE_SCOPE', () =>
      onSitemap(context, ({ siteArea }) => canonicalKey(siteArea.host, siteArea.pathPrefix)),
    ),
    Match.when('COMMERCIAL_SCOPE', () =>
      onFeed(context, ({ channel, commercial }) =>
        canonicalKey(commercial.sellingLegalEntityId, channel, commercial.marketId, commercial.currency),
      ),
    ),
    Match.when('LANGUAGE', () => onFeed(context, ({ language }) => language)),
    Match.when('RECIPIENT', () => onFeed(context, ({ output }) => output)),
    Match.exhaustive,
  );

/** The dimensions an owner has to confirm before the context counts as verified. */
export const requiredDimensions = (context: PublicationContext): readonly ContextDimension[] =>
  Match.value(context).pipe(
    Match.discriminatorsExhaustive('_tag')({
      FeedContext: (): readonly ContextDimension[] => [
        'STOREFRONT_APPLICATION',
        'CHANNEL',
        'AUDIENCE',
        'COMMERCIAL_SCOPE',
        'LANGUAGE',
      ],
      SitemapContext: (): readonly ContextDimension[] => [
        'STOREFRONT_APPLICATION',
        'CHANNEL',
        'AUDIENCE',
        'SITE_SCOPE',
      ],
    }),
  );

/** Which owner can state a dimension. D27 never confirms a dimension itself. */
export const OwnerKeySchema = Schema.Literals([
  'STOREFRONT_REGISTRY',
  'COMMERCE_MARKET_CATALOG',
  'STOREFRONT_ADDRESSES',
  'CONTENT',
  'CATALOG',
  'ASSORTMENT',
  'PRICING',
  'TAX',
  'AVAILABILITY',
  'CORE_MEDIA',
  'COMMERCE_CUSTOMER_CONTEXT',
  'DISPATCH',
]);
export type OwnerKey = typeof OwnerKeySchema.Type;

/**
 * An owner's statement about the value of one dimension. It names the value it verified, so a different one is no
 * proof, and the bound the owner gave for how long it holds: past it the statement counts for nothing. Absent means the
 * owner gave no bound; none is invented.
 */
export const ContextEvidenceSchema = Schema.Struct({
  contractVersion: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(100)),
  dimension: ContextDimensionSchema,
  observedAt: Schema.DateTimeUtc,
  owner: OwnerKeySchema,
  reference: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(500)),
  validUntil: Schema.optionalKey(Schema.DateTimeUtc),
  verifiedValue: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(2000)),
});
export type ContextEvidence = typeof ContextEvidenceSchema.Type;

/**
 * Which owner may confirm which dimension; evidence from any other owner proves nothing. The recipient is the Tenant's
 * own choice of a supported format, so no owner confirms it.
 */
const ownerOfDimension = (dimension: ContextDimension): Option.Option<OwnerKey> =>
  Match.value(dimension).pipe(
    Match.withReturnType<Option.Option<OwnerKey>>(),
    Match.whenOr('CHANNEL', 'STOREFRONT_APPLICATION', 'AUDIENCE', () => Option.some('STOREFRONT_REGISTRY')),
    Match.when('COMMERCIAL_SCOPE', () => Option.some('COMMERCE_MARKET_CATALOG')),
    Match.whenOr('LANGUAGE', 'SITE_SCOPE', () => Option.some('STOREFRONT_ADDRESSES')),
    Match.when('RECIPIENT', () => Option.none()),
    Match.exhaustive,
  );

const ContextVerificationSchema = Schema.Struct({
  conflicting: Schema.Array(ContextDimensionSchema),
  missing: Schema.Array(ContextDimensionSchema),
  /** The earliest bound among the evidence that verified the context; absent when no owner gave one. */
  validUntil: Schema.optionalKey(Schema.DateTimeUtc),
  verified: Schema.Boolean,
});
type ContextVerification = typeof ContextVerificationSchema.Type;

const isPast = (validUntil: DateTime.Utc | undefined, now: DateTime.Utc): boolean =>
  validUntil !== undefined && DateTime.toEpochMillis(validUntil) <= DateTime.toEpochMillis(now);

/**
 * Whether the owners confirmed every required dimension for exactly this context at `now`. A declared context alone is
 * never verified; evidence past its own bound is no evidence; one statement for another value is a conflict even when a
 * second statement names the right one, because two owner statements that disagree prove neither; and none is filled in
 * from a default. A verified result carries the earliest bound of the evidence it rests on, so a candidate built from it
 * can never outlive it.
 */
export const verifyContext = (
  context: PublicationContext,
  evidence: readonly ContextEvidence[],
  now: DateTime.Utc,
): ContextVerification => {
  const required = requiredDimensions(context);
  const classify = (dimension: ContextDimension) => {
    const expected = dimensionValue(context, dimension);
    const owner = ownerOfDimension(dimension);
    const owned = evidence.filter(
      (item) =>
        item.dimension === dimension &&
        Option.isSome(owner) &&
        item.owner === owner.value &&
        !isPast(item.validUntil, now),
    );
    if (owned.length === 0) {
      return { bounds: [], state: 'missing' as const };
    }
    return owned.every((item) => item.verifiedValue === expected)
      ? {
          bounds: owned.flatMap(({ validUntil }) => (validUntil === undefined ? [] : [validUntil])),
          state: 'verified' as const,
        }
      : { bounds: [], state: 'conflicting' as const };
  };
  const classified = required.map((dimension) => ({ dimension, ...classify(dimension) }));
  const only = (state: 'conflicting' | 'missing') =>
    classified.flatMap((item) => (item.state === state ? [item.dimension] : []));
  const verified = classified.every((item) => item.state === 'verified');
  const [earliest] = classified
    .flatMap((item) => item.bounds)
    .toSorted((left, right) => DateTime.toEpochMillis(left) - DateTime.toEpochMillis(right));
  const result = { conflicting: only('conflicting'), missing: only('missing'), verified };
  return verified && earliest !== undefined ? { ...result, validUntil: earliest } : result;
};

const ContextChangeSchema = Schema.Union([
  Schema.TaggedStruct('SameContext', {}),
  Schema.TaggedStruct('MaterialChange', { dimensions: Schema.NonEmptyArray(ContextDimensionSchema) }),
]);
export type ContextChange = typeof ContextChangeSchema.Type;

/**
 * What changing a target's context to another means. A material change never rewrites the target: it needs a new target,
 * and the old one keeps its history. Only a context that names the same identity is the same target.
 */
export const compareContexts = (previous: PublicationContext, next: PublicationContext): ContextChange => {
  // Every part of the identity key is a dimension, so the identities are equal exactly when no dimension differs.
  const [first, ...rest] = ContextDimensionSchema.literals.filter(
    (dimension) => dimensionValue(previous, dimension) !== dimensionValue(next, dimension),
  );
  return first === undefined ? { _tag: 'SameContext' } : { _tag: 'MaterialChange', dimensions: [first, ...rest] };
};
