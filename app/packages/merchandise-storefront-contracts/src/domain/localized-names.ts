// Names of products, variants and categories in the shop languages besides Czech.
// Czech is the record's own `name` and `slug` and is always present. A record carries a name in another language only
// where its source gives one (the ERP through Symmy, or staff in the back office); nothing here translates or invents.
import { Schema } from 'effect';

/** The shop languages besides Czech that a record may carry its own name (and URL slug) in. */
export const TRANSLATED_LOCALES = ['en', 'sk'] as const;
export const TranslatedLocaleSchema = Schema.Literals(TRANSLATED_LOCALES);
export type TranslatedLocale = typeof TranslatedLocaleSchema.Type;
export const isTranslatedLocale = Schema.is(TranslatedLocaleSchema);

/** One URL path segment: lower-case ASCII words joined by single hyphens. */
export const LocalizedSlugSchema = Schema.String.check(
  Schema.isMaxLength(120),
  Schema.isPattern(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u),
);

const nameText = (maximum: number) => Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(maximum));

/**
 * A product's or category's name in one language and its URL slug in that language. A write may leave the slug out:
 * the owner then derives it from the name (and keeps it once minted, like the Czech slug).
 */
export const LocalizedNameSchema = Schema.Struct({
  name: nameText(200),
  slug: Schema.optionalKey(LocalizedSlugSchema),
});
export type LocalizedName = typeof LocalizedNameSchema.Type;

export const LocalizedNamesSchema = Schema.Struct({
  en: Schema.optionalKey(LocalizedNameSchema),
  sk: Schema.optionalKey(LocalizedNameSchema),
});
export type LocalizedNames = typeof LocalizedNamesSchema.Type;

/** A variant's label in another language. A variant has no page of its own, so no slug. */
export const LocalizedVariantNamesSchema = Schema.Struct({
  en: Schema.optionalKey(Schema.Struct({ name: nameText(100) })),
  sk: Schema.optionalKey(Schema.Struct({ name: nameText(100) })),
});
export type LocalizedVariantNames = typeof LocalizedVariantNamesSchema.Type;

/**
 * The name a shopper of `locale` reads. Where the record has no name in that language, the Czech name is shown: the
 * honest fallback for a name the source does not hold, never a translation.
 */
export const displayNameOf = (
  record: {
    readonly localized?: Partial<Record<TranslatedLocale, { readonly name: string }>> | undefined;
    readonly name: string;
  },
  locale: string | undefined,
): string => (isTranslatedLocale(locale) ? record.localized?.[locale]?.name : undefined) ?? record.name;

/** The URL slug of a record in `locale`; a record without its own name there keeps its Czech slug, so the URL works. */
export const slugOf = (
  record: { readonly localized?: LocalizedNames | undefined; readonly slug: string },
  locale: string | undefined,
): string => (isTranslatedLocale(locale) ? record.localized?.[locale]?.slug : undefined) ?? record.slug;

/** Every slug a record answers to (Czech first, then each language's own); the reads resolve any of them. */
export const slugsOf = (record: {
  readonly localized?: LocalizedNames | undefined;
  readonly slug?: string | undefined;
}) => [
  ...(record.slug === undefined ? [] : [record.slug]),
  ...TRANSLATED_LOCALES.flatMap((locale) => record.localized?.[locale]?.slug ?? []),
];
