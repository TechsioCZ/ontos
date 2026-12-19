import { Schema } from 'effect';

import { isXmlRepresentable } from './xml-text.ts';

/*
 * Identifiers and small value forms of Channel Publication. Every identifier is branded so a Publication Target id
 * cannot be passed where a Publication Revision id is meant, and none is derived from another.
 */

const canonicalUuid = Schema.String.check(Schema.isUUID(), Schema.isLowercased());

/** The stable identity of one Publication Target inside a Tenant. */
export const PublicationTargetIdSchema = canonicalUuid.pipe(Schema.brand('PublicationTargetId'));
export type PublicationTargetId = typeof PublicationTargetIdSchema.Type;

export const GenerationAttemptIdSchema = canonicalUuid.pipe(Schema.brand('PublicationGenerationAttemptId'));

export const PublicationRevisionIdSchema = canonicalUuid.pipe(Schema.brand('PublicationRevisionId'));
export type PublicationRevisionId = typeof PublicationRevisionIdSchema.Type;

const positiveInteger = Schema.Int.check(Schema.isGreaterThan(0));
const nonNegativeInteger = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

/**
 * How many times a target has been activated. A feed starts at 0 (never activated); every activation after a
 * withdrawal starts a new epoch, and every operation names the epoch it acts on.
 */
export const ActivationEpochSchema = nonNegativeInteger.pipe(Schema.brand('PublicationActivationEpoch'));
export type ActivationEpoch = typeof ActivationEpochSchema.Type;

/** One immutable version of a target's configuration; a new version never rewrites an older one. */
export const ConfigurationVersionSchema = positiveInteger.pipe(Schema.brand('PublicationConfigurationVersion'));

/** The order in which generation attempts of one target started. A later attempt is never overtaken by an earlier. */
export const GenerationSequenceSchema = positiveInteger.pipe(Schema.brand('PublicationGenerationSequence'));

/** The count of invalidations recorded for one target; a revision remembers how many it was built after. */
export const InvalidationSequenceSchema = nonNegativeInteger.pipe(Schema.brand('PublicationInvalidationSequence'));

/** The Storefront Registry key of an application (`storefrontAppId`). It is never interchangeable with its UUID. */
export const StorefrontAppIdSchema = Schema.String.check(
  Schema.isMaxLength(100),
  Schema.isPattern(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u),
).pipe(Schema.brand('PublicationStorefrontAppId'));

/** The Registry's own UUID of one application record. */
export const StorefrontApplicationUuidSchema = canonicalUuid.pipe(Schema.brand('PublicationStorefrontApplicationUuid'));

export const SellingLegalEntityIdSchema = canonicalUuid.pipe(Schema.brand('PublicationSellingLegalEntityId'));

/** A Commerce Market as its owner names it; only the length is checked, the form is the owner's. */
export const CommerceMarketIdSchema = Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(300)).pipe(
  Schema.brand('PublicationCommerceMarketId'),
);

/** The business channel of a Storefront. B2C and B2B are Channels, never recipient types. */
/** The Tenant an owner adapter selects its authority by. */
export const PublicationTenantIdSchema = Schema.String.check(Schema.isUUID()).pipe(Schema.brand('TenantId'));

/** The stable identity of one listed item across builds. */
export const ItemIdentityKeySchema = Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(2000)).pipe(
  Schema.brand('PublicationItemIdentityKey'),
);
/** The id a recipient pairs an offer by. */
export const OfferExternalIdSchema = Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(500)).pipe(
  Schema.brand('PublicationOfferExternalId'),
);

export const ChannelSchema = Schema.Literals(['B2C', 'B2B']);
export type Channel = typeof ChannelSchema.Type;

/** The only audience of a published document. A Counterparty or customer is not an audience of Channel Publication. */
export const PublicAudienceSchema = Schema.Literal('PUBLIC');

/** The only currency an offer carries at launch; another currency needs its own activation of the money capability. */
export const OfferCurrencySchema = Schema.Literal('CZK');

const isCanonicalLanguageTag = (value: string): boolean => {
  try {
    return Intl.getCanonicalLocales(value)[0] === value;
  } catch {
    return false;
  }
};

/**
 * The actual language of a representation, never inferred from a host, a currency or a default. Only the canonical
 * BCP 47 form is a tag (`cs`, `cs-CZ`): `CS`, `cs-cz` and `12` are not, so one language has exactly one spelling and
 * therefore one identity.
 */
export const LanguageTagSchema = Schema.String.check(
  Schema.isMinLength(2),
  Schema.isMaxLength(64),
  Schema.makeFilter((value) => (isCanonicalLanguageTag(value) ? undefined : 'must be a canonical BCP 47 language tag')),
).pipe(Schema.brand('PublicationLanguageTag'));
export type LanguageTag = typeof LanguageTagSchema.Type;

const hostPattern =
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*(?=[a-z0-9-]*[a-z])[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;

/** A hostname normalized by its producer: lower-case A-labels, no port, trailing dot, wildcard or IP literal. */
export const SiteHostSchema = Schema.String.check(Schema.isMaxLength(253), Schema.isPattern(hostPattern)).pipe(
  Schema.brand('PublicationSiteHost'),
);

const NON_PUBLIC_HOST_SUFFIXES = ['.internal', '.invalid', '.local', '.localdomain', '.localhost'] as const;

const publicHttpsUrlProblem = (value: string): string | undefined => {
  if (/[\s\p{Cc}\\]/u.test(value)) {
    return 'must contain no whitespace, control character or backslash';
  }
  const parsed = URL.parse(value);
  if (parsed === null || parsed.protocol !== 'https:') {
    return 'must be an absolute https URL';
  }
  if (parsed.username !== '' || parsed.password !== '') {
    return 'must carry no credential';
  }
  if (parsed.hash !== '' || value.includes('#')) {
    return 'must carry no fragment';
  }
  if (parsed.port !== '') {
    return 'must use the default https port';
  }
  const { hostname } = parsed;
  // A host that is no registrable name is never public: `localhost`, an address literal, a single label or an internal suffix.
  if (
    !hostname.includes('.') ||
    !hostPattern.test(hostname) ||
    NON_PUBLIC_HOST_SUFFIXES.some((suffix) => hostname.endsWith(suffix))
  ) {
    return 'must name a public host, not an address literal, a local or a single-label host';
  }
  return parsed.href === value ? undefined : 'must be in its canonical serialized form';
};

/**
 * A public, credential-free https address in its canonical form: no userinfo, fragment, port, whitespace or backslash,
 * and a host that is a public name. Owners are held to it for every image and page address Channel Publication
 * publishes; anything else is refused and never repaired.
 */
export const PublicHttpsUrlSchema = Schema.String.check(
  Schema.isMaxLength(2048),
  Schema.makeFilter((value) => publicHttpsUrlProblem(value)),
).pipe(Schema.brand('PublicationPublicHttpsUrl'));

/** A path prefix normalized by its producer: starts with `/`, no query, fragment, dot or empty segment, no trailing `/`. */
export const SitePathPrefixSchema = Schema.String.check(
  Schema.isMaxLength(2048),
  Schema.isPattern(/^(?:\/|(?:\/(?!\.{1,2}(?:\/|$))[^\s\p{Cc}#/?\\]+)+)$/u),
).pipe(Schema.brand('PublicationSitePathPrefix'));

/** Text a recipient document can carry: no control character and no lone surrogate, which are refused and never stripped. */
const xmlRepresentableText = Schema.makeFilter((value: string) =>
  isXmlRepresentable(value) ? undefined : 'must hold only characters XML 1.0 can carry',
);

/** A recipient's own account identifier, supplied by the Tenant; opaque to Channel Publication. */
export const RecipientAccountKeySchema = Schema.String.check(
  Schema.isTrimmed(),
  Schema.isNonEmpty(),
  Schema.isMaxLength(200),
  xmlRepresentableText,
).pipe(Schema.brand('PublicationRecipientAccountKey'));

/** The name of the recipient's registered source (data source, feed registration) the Tenant supplies. */
export const RecipientSourceKeySchema = Schema.String.check(
  Schema.isTrimmed(),
  Schema.isNonEmpty(),
  Schema.isMaxLength(200),
  xmlRepresentableText,
).pipe(Schema.brand('PublicationRecipientSourceKey'));

/** Google Merchant's feed label, which with the id and the language names an offer in its account. */
export const FeedLabelSchema = Schema.String.check(
  Schema.isTrimmed(),
  Schema.isNonEmpty(),
  Schema.isMaxLength(100),
  xmlRepresentableText,
);

/** The country a recipient serves, stated explicitly. It is never derived from a language or a currency. */
export const TargetCountrySchema = Schema.String.check(Schema.isPattern(/^[A-Z]{2}$/u)).pipe(
  Schema.brand('PublicationTargetCountry'),
);

/** Percent-encodes one component of a canonical key, so no component can contain the separator. */
const keyComponent = (value: string): string => encodeURIComponent(value);

/** Joins already validated components into one canonical, collision-free key. */
export const canonicalKey = (...components: readonly string[]): string => components.map(keyComponent).join('|');
