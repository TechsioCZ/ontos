// The draft of the "E-shop a obrázky" tab and the commands one Uložit sends for it.
import { TRANSLATED_LOCALES } from '@app/merchandise-storefront-contracts/localized-names';
import type { LocalizedNames, TranslatedLocale } from '@app/merchandise-storefront-contracts/localized-names';
import { Predicate } from 'effect';
import type { ProductPatch } from '../../../../../shared/actions/apply-command.ts';
import type { ProductRecord } from '../../../../../shared/apis/records.ts';
import type { ProductCommand } from './products-api.ts';

export interface EshopDraft {
  /** The gallery in the order the e-shop shows it; the first picture is the main one. */
  readonly images: readonly string[];
  /** The English and Slovak name and address; '' means the product has none in that language (Czech shows). */
  readonly nameEn: string;
  readonly nameSk: string;
  readonly published: boolean;
  readonly slug: string;
  readonly slugEn: string;
  readonly slugSk: string;
  /** Listed as a main catalogue item; false keeps it out of Akros/ŠroubShop lists while "Jen hlavní produkty" is on. */
  readonly sourceBaseProduct: boolean;
  readonly stockTracked: boolean;
}

export const slugInvalidOf = (slug: string) => slug.trim() !== '' && !/^[a-z0-9-]{1,120}$/u.test(slug.trim());

export const eshopDraftOf = (product: ProductRecord): EshopDraft => ({
  images: product.images ?? [],
  nameEn: product.localized?.en?.name ?? '',
  nameSk: product.localized?.sk?.name ?? '',
  published: product.published !== false,
  slug: product.slug ?? '',
  slugEn: product.localized?.en?.slug ?? '',
  slugSk: product.localized?.sk?.slug ?? '',
  sourceBaseProduct: product.sourceBaseProduct !== false,
  stockTracked: product.stockTracked !== false,
});

const localizedFields = { en: ['nameEn', 'slugEn'], sk: ['nameSk', 'slugSk'] } as const;

const languageNames = { en: 'angličtině', sk: 'slovenštině' } as const;

/** The one line under a name the ERP owns (`product.sourceLocales`): staff cannot edit it here. */
export const sourceOwnedNameText = (locale: TranslatedLocale) =>
  `Název a adresu v ${languageNames[locale]} spravuje ERP (Symmy), změňte je tam.`;

/**
 * The other-language names the draft holds: a language with a name, its address as typed (none: the server derives it
 * from the name). A language whose name is cleared is dropped.
 */
export const localizedNamesOf = (value: EshopDraft): LocalizedNames =>
  Object.fromEntries(
    TRANSLATED_LOCALES.flatMap((locale) => {
      const [nameField, slugField] = localizedFields[locale];
      const name = value[nameField].trim();
      const slug = value[slugField].trim();
      if (name === '') {
        return [];
      }
      return [[locale, slug === '' ? { name } : { name, slug }] as const];
    }),
  );

export const editableSlugsOf = (value: EshopDraft, showTranslations: boolean) =>
  showTranslations ? [value.slug, value.slugEn, value.slugSk] : [value.slug];

/** The slug the server refused as taken: the first editable one not already stored. */
export const unsavedSlugOf = (
  product: ProductRecord,
  value: EshopDraft,
  showTranslations: boolean,
): string | undefined => {
  const stored = new Set([product.slug, product.localized?.en?.slug, product.localized?.sk?.slug]);
  return editableSlugsOf(value, showTranslations)
    .map((slug) => slug.trim())
    .find((slug) => slug !== '' && !stored.has(slug));
};

const localizedChanged = (value: EshopDraft, confirmed: EshopDraft) =>
  TRANSLATED_LOCALES.some((locale) =>
    localizedFields[locale].some((field) => value[field].trim() !== confirmed[field].trim()),
  );

export const sameImages = (left: readonly string[], right: readonly string[]) =>
  left.length === right.length && left.every((image, index) => image === right[index]);

/** What one save sends: only the parts of the draft that differ from the version the server confirmed. */
export const eshopCommandsOf = (
  productId: ProductRecord['id'],
  value: EshopDraft,
  confirmed: EshopDraft,
  showTranslations: boolean,
): readonly ProductCommand[] => {
  const commands: ProductCommand[] = [];
  // A draft restored across a deployment can still contain edits to now-hidden fields.
  const translationsChanged = showTranslations && localizedChanged(value, confirmed);
  const settingsChanged =
    translationsChanged ||
    value.published !== confirmed.published ||
    value.slug !== confirmed.slug ||
    value.stockTracked !== confirmed.stockTracked ||
    value.sourceBaseProduct !== confirmed.sourceBaseProduct;
  if (settingsChanged) {
    // Only a changed visibility is sent: a row off sale for want of a price keeps what staff last chose for it.
    const tracked = { stockTracked: value.stockTracked } satisfies ProductPatch;
    const settings: ProductPatch =
      value.published === confirmed.published ? tracked : { ...tracked, published: value.published };
    const slugged: ProductPatch = value.slug.trim() === '' ? settings : { ...settings, slug: value.slug.trim() };
    const named: ProductPatch = translationsChanged ? { ...slugged, localized: localizedNamesOf(value) } : slugged;
    const patch: ProductPatch =
      value.sourceBaseProduct === confirmed.sourceBaseProduct
        ? named
        : { ...named, sourceBaseProduct: value.sourceBaseProduct };
    commands.push({ _tag: 'UpdateProduct', id: productId, patch });
  }
  if (!sameImages(value.images, confirmed.images)) {
    commands.push({ _tag: 'ChangeProductImages', change: { _tag: 'Set', images: value.images }, id: productId });
  }
  return commands;
};

/**
 * What the server has when the settings of one save went through and its gallery was refused: the draft's settings
 * with the confirmed gallery. A retry then sends the gallery alone.
 */
export const eshopPartlyConfirmed = (
  value: EshopDraft,
  confirmed: EshopDraft,
  sent: readonly ProductCommand[],
): EshopDraft => (sent.some(Predicate.isTagged('UpdateProduct')) ? { ...value, images: confirmed.images } : confirmed);
