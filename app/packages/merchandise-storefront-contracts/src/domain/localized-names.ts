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

/**
 * The slugs a product or category answered to before in each language besides Czech (its name there changed its slug,
 * or the language was dropped). A read still finds the record by them, so an old URL moves (308) to the current one, and
 * no other record is given one of them while it is here.
 */
export const FormerSlugsSchema = Schema.Struct({
  en: LocalizedSlugSchema.pipe(Schema.Array, Schema.optionalKey),
  sk: LocalizedSlugSchema.pipe(Schema.Array, Schema.optionalKey),
});
export type FormerSlugs = typeof FormerSlugsSchema.Type;

/** Every former slug of a record, in any language. */
export const formerSlugsOf = (former: FormerSlugs | undefined): string[] =>
  TRANSLATED_LOCALES.flatMap((locale) => former?.[locale] ?? []);

/**
 * A record's former slugs once its other-language names change from `previous` to `next`: a slug a language stops
 * showing joins that language's history; a slug the record shows again (in any language) leaves it.
 */
export const formerSlugsAfter = (
  previous: LocalizedNames | undefined,
  next: LocalizedNames | undefined,
  former: FormerSlugs | undefined,
): FormerSlugs | undefined => {
  const shown = new Set(TRANSLATED_LOCALES.flatMap((locale) => next?.[locale]?.slug ?? []));
  const entries = TRANSLATED_LOCALES.flatMap((locale) => {
    const left = previous?.[locale]?.slug;
    const history = [...(former?.[locale] ?? []), ...(left === undefined ? [] : [left])].filter(
      (slug, index, all) => !shown.has(slug) && all.indexOf(slug) === index,
    );
    return history.length === 0 ? [] : [[locale, history] as const];
  });
  return entries.length === 0 ? undefined : Object.fromEntries(entries);
};

/** A variant's label in another language. A variant has no page of its own, so no slug. */
export const LocalizedVariantNameSchema = Schema.Struct({ name: nameText(100) });
export const LocalizedVariantNamesSchema = Schema.Struct({
  en: Schema.optionalKey(LocalizedVariantNameSchema),
  sk: Schema.optionalKey(LocalizedVariantNameSchema),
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
