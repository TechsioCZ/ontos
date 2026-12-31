// URL slugs of products and categories in every shop language. A storefront read finds a record by any of its slugs
// (Czech or another language), so a slug is unique across the company's records of one kind in every language.
import { foldSearchText } from '@app/merchandise-storefront-contracts/search-text';
import { formerSlugsOf, slugsOf, TRANSLATED_LOCALES } from '@app/merchandise-storefront-contracts/localized-names';
import type {
  FormerSlugs,
  LocalizedNames,
  TranslatedLocale,
} from '@app/merchandise-storefront-contracts/localized-names';

/** URL text of a name: folded like search (no diacritics, lower case), every other run of characters one hyphen. */
export const slugText = (value: string) =>
  foldSearchText(value)
    .replaceAll(/[^a-z0-9]+/gu, '-')
    .replaceAll(/^-|-$/gu, '');

/** A slug base at most 110 characters long, so a collision suffix still fits the 120 a slug may have. */
export const slugBase = (value: string) => slugText(value).slice(0, 110).replace(/-$/u, '');

/** `base`, else `base-2`, `base-3`, …: the first one no other record holds (`taken` is lower case). */
export const firstFreeSlug = (base: string, taken: ReadonlySet<string>) => {
  let slug = base;
  let suffix = 2;
  while (taken.has(slug)) {
    slug = `${base}-${suffix}`;
    suffix += 1;
  }
  return slug;
};

interface Slugged {
  readonly formerSlugs?: FormerSlugs | undefined;
  readonly id: string;
  readonly localized?: LocalizedNames | undefined;
  readonly slug?: string | undefined;
}

/**
 * Every slug, in any language, the records other than `exceptId` hold (lower case): the ones they show and the former
 * ones that still lead to them.
 */
export const slugsTakenBy = (records: readonly Slugged[], exceptId: string): Set<string> =>
  new Set(
    records.flatMap((record) =>
      record.id === exceptId
        ? []
        : [...slugsOf(record), ...formerSlugsOf(record.formerSlugs)].map((slug) => slug.trim().toLowerCase()),
    ),
  );

/** The first of `slugs` another record already answers to, if any. */
export const slugHeldByOther = (records: readonly Slugged[], exceptId: string, slugs: readonly string[]) => {
  const taken = slugsTakenBy(records, exceptId);
  return slugs.find((slug) => taken.has(slug.trim().toLowerCase()));
};

/**
 * The other-language names of a record, each with its slug. A slug the write names is kept as given (the caller
 * refuses one another record holds). A language whose slug is already stored keeps it, even when its name changes, so a
 * published URL stays (as the Czech slug does). A new name gets the first free slug derived from it, free of the slugs
 * other records hold (`taken`); the record's own slugs never count, so English and Slovak names that are equal share
 * one slug. A name with no letters or digits derives it from the record's Czech slug (`fallbackBase`).
 */
export const withLocalizedSlugs = (
  next: LocalizedNames,
  previous: LocalizedNames | undefined,
  taken: ReadonlySet<string>,
  fallbackBase: string,
): LocalizedNames =>
  Object.fromEntries(
    TRANSLATED_LOCALES.flatMap((locale) => {
      const entry = next[locale];
      if (entry === undefined) {
        return [];
      }
      const slug =
        entry.slug ??
        previous?.[locale]?.slug ??
        firstFreeSlug(slugBase(entry.name) === '' ? fallbackBase : slugBase(entry.name), taken);
      return [[locale, { name: entry.name, slug }] as const];
    }),
  );

/** The slug prefixes a write may collide on: each new other-language name's derived base. */
export const localizedSlugPrefixes = (
  localized: Partial<Record<TranslatedLocale, { readonly name: string; readonly slug?: string } | null>> | undefined,
): string[] =>
  TRANSLATED_LOCALES.flatMap((locale) => {
    const entry = localized?.[locale];
    if (entry === undefined || entry === null) {
      return [];
    }
    return [entry.slug ?? slugBase(entry.name)].filter((prefix) => prefix !== '');
  });
