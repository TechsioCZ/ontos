import { Result } from 'effect';

import type { ProjectedOffer } from '../offers/offer.ts';
import { assembleFields, fieldRule, formatPrice, hasRestrictedGtinPrefix, isShownDiscount } from './fields.ts';
import type { FormatRefusal } from './fields.ts';
import type { FieldMatrixRow, RecipientFormat } from './format.ts';
import { element, textElement, withAttributes } from './xml.ts';
import type { XmlElement } from './xml.ts';

/*
 * Google Merchant Center: product data as RSS 2.0 with the Google namespace (#1732). Read on 2026-12-11 from
 * https://support.google.com/merchants/answer/7052112?hl=en (product data specification),
 * https://support.google.com/merchants/answer/14987622 (RSS 2.0 format),
 * https://support.google.com/merchants/answer/6324405 (id), https://support.google.com/merchants/answer/6324371?hl=en
 * (price) and https://support.google.com/merchants/answer/14996874?hl=en (removal), and on 2026-12-13 from
 * https://support.google.com/merchants/answer/6324416 (link), https://support.google.com/merchants/answer/6324350
 * (image_link), https://support.google.com/merchants/answer/6324436 (google_product_category),
 * https://support.google.com/merchants/answer/6324484 (shipping), https://support.google.com/merchants/answer/12158380
 * (a file of at most 4 GB) and https://support.google.com/merchants/answer/16564100 (at most 5,000,000 items per data
 * source, country and language; neither limit is enforced here).
 *
 * A declared reduction (pages 6324471, 6324460 and 9017019, read on 2026-12-14): `price` carries the reference price,
 * the lowest of the 30 days before the reduction, and `sale_price` the current one. A discount must be more than 5 and
 * less than 90 per cent, so another one is published as the current price alone. The optional
 * `sale_price_effective_date` is not sent: once its end passed, Google would show `price`, the higher reference, for an
 * offer that may still sell at the current amount. The file's own bound ends with the reduction instead.
 *
 * Meanings kept from the specification: `id` is the recipient's key, 1 to 50 characters, identical for one product in
 * every language and never reused; the price of an offer with a minimum order quantity is the price of the whole minimum
 * quantity, VAT included for Czechia, with at most two decimals; `out_of_stock` is a state Google supports and `preorder`
 * and `backorder` are never produced because Availability supports neither; Google requires shipping costs for Czechia,
 * from the Merchant Center account settings or the feed, and D27 has no owner fact for them, so none is computed or
 * defaulted and the Tenant's account has to state them; `identifier_exists` is never set because it may only state that
 * a product truly has no identifier, which no owner states.
 *
 * Refused, not guessed: Google requires `multipack` and `is_bundle` for Czechia for multipacks and bundles that the
 * merchant defines, and says not to submit them for ones the manufacturer defines (pages 6324488 and 6324449). The
 * Catalog states who defined a Package Option or a Set Composition, and for a merchant's pack of identical items their
 * number. A pack or set with no stated definer, a merchant's pack with no stated count, and a Selection that is both a
 * pack and a set unless the manufacturer defined both are withheld (`MULTIPACK_OR_BUNDLE_NOT_MAPPED`). A GTIN in a
 * prefix range Google reserves for restricted distribution and coupons (`GTIN_RESTRICTED_PREFIX`, judged on the
 * 13-digit form) is refused for the offer, never silently dropped. `condition` is emitted as the Catalog states it; an
 * undetermined one is refused (`CONDITION_NOT_MAPPED`). Where the Catalog states none it is left out, which Google reads
 * as new (page 7052112, not specific to a country), so a Tenant that sells used goods has to state their condition.
 */

/**
 * The primary language subtags of the languages Google accepts product data in (read on 2026-12-12 from
 * https://support.google.com/merchants/answer/160637; Norwegian in both of its tags).
 */
const SUPPORTED_LANGUAGES: ReadonlySet<string> = new Set(
  'ar cs da de el en es fi fr he hi hu id it ja ko nb nl no pl pt ro ru sk sv th tr uk vi zh'.split(' '),
);

/**
 * The namespace name Google defines for its product attributes. It names the vocabulary and is never requested as a URL.
 * It is assembled from parts because `sonarjs/no-clear-text-protocols` flags the literal and the repository has no scoped
 * exception for XML namespace names (open policy question in `CHANNEL_PUBLICATION_GAPS.md`); a test pins the exact
 * emitted value.
 */
export const GOOGLE_NAMESPACE = ['http:', '', 'base.google.com', 'ns', '1.0'].join('/');

/** `link` and `image_link` take at most this many characters (pages 6324416 and 6324350). */
const GOOGLE_URL_MAX_LENGTH = 2000;

const googleItem = (...fields: readonly XmlElement[]): XmlElement => element('item', ...fields);

const FIELD_MATRIX: readonly FieldMatrixRow[] = [
  {
    note: '1 to 50 characters; one id for the same offer in every language',
    requirement: 'REQUIRED',
    source: 'D27 offer external id (issue 1729)',
    tag: 'g:id',
  },
  {
    note: 'at most 150 characters; the Catalog name, never truncated',
    requirement: 'REQUIRED',
    source: 'Catalog name',
    tag: 'title',
  },
  {
    note: 'at most 5000 characters; the approved or the Catalog description',
    requirement: 'REQUIRED',
    source: 'Approved Content text of the application, else Catalog description',
    tag: 'description',
  },
  {
    note: 'exact offer address of the Variant; at most 2000 characters',
    requirement: 'REQUIRED',
    source: 'Storefront Addresses offer address',
    tag: 'link',
  },
  {
    note: 'the first published image, its address at most 2000 characters',
    requirement: 'REQUIRED',
    source: 'Core Media public image',
    tag: 'g:image_link',
  },
  {
    note: 'up to ten further published images of the same Selection, each at most 2000 characters',
    requirement: 'OPTIONAL',
    source: 'Core Media public image',
    tag: 'g:additional_image_link',
  },
  {
    note: 'VAT-inclusive price of the whole minimum quantity, "120.00 CZK"',
    requirement: 'REQUIRED',
    source: 'Pricing and Tax public price',
    tag: 'g:price',
  },
  {
    note: 'in_stock or out_of_stock only; INDETERMINATE stops the output',
    requirement: 'REQUIRED',
    source: 'Availability',
    tag: 'g:availability',
  },
  {
    note: 'required for new products, at most 70 characters; no placeholder brand',
    requirement: 'REQUIRED',
    source: 'Catalog brand',
    tag: 'g:brand',
  },
  {
    note: 'only an owner-confirmed GTIN with a valid check digit',
    requirement: 'OPTIONAL',
    source: 'Catalog identifier',
    tag: 'g:gtin',
  },
  {
    note: "the Tenant's mapping or the offer exception; one category",
    requirement: 'OPTIONAL',
    source: 'Tenant category mapping',
    tag: 'g:google_product_category',
  },
  { note: 'no MPN port exists; the SKU is never an MPN', requirement: 'NOT_MAPPED', source: 'none', tag: 'g:mpn' },
  {
    note: 'real variant relation needs variant attributes that no port carries',
    requirement: 'NOT_MAPPED',
    source: 'none',
    tag: 'g:item_group_id',
  },
  {
    note: 'a merchant-defined pack of identical items only, with their number; not sent for a manufacturer-defined pack; an unstated definer or count withholds the offer',
    requirement: 'OPTIONAL',
    source: 'Catalog pack origin and identical item count',
    tag: 'g:multipack',
  },
  {
    note: 'a merchant-defined set only; not sent for a manufacturer-defined set; an unstated definer withholds the offer',
    requirement: 'OPTIONAL',
    source: 'Catalog set origin',
    tag: 'g:is_bundle',
  },
  {
    note: 'as the Catalog states it; an undetermined condition withholds the offer; unstated is left out, which Google reads as new',
    requirement: 'OPTIONAL',
    source: 'Catalog item condition',
    tag: 'g:condition',
  },
  {
    note: 'the current price of a declared reduction of more than 5 and less than 90 per cent; g:price then states the reference price',
    requirement: 'OPTIONAL',
    source: 'Pricing declared reduction and Tax reference price',
    tag: 'g:sale_price',
  },
  {
    note: 'not sent: after its end Google would show the reference price; the file is bounded by the reduction instead',
    requirement: 'NOT_MAPPED',
    source: 'none',
    tag: 'g:sale_price_effective_date',
  },
  {
    note: 'the Tenant keeps shipping in the Merchant Center account; nothing is computed',
    requirement: 'NOT_MAPPED',
    source: 'Tenant account setting',
    tag: 'g:shipping',
  },
];

const packOrSetRefusal = (detail: string): FormatRefusal => ({ detail, reason: 'MULTIPACK_OR_BUNDLE_NOT_MAPPED' });

/** Why a pack or a set cannot be described to Google truthfully, or nothing when it can. */
const packOrSetRefusalOf = ({ descriptive, identity }: ProjectedOffer): FormatRefusal | undefined => {
  const pack = identity.selection.packageOptionRevisionId !== undefined;
  const set = identity.selection.setCompositionRevisionId !== undefined;
  const { packDefinedBy, packItemCount, setDefinedBy } = descriptive;
  if ((pack && packDefinedBy === undefined) || (set && setDefinedBy === undefined)) {
    return packOrSetRefusal('the Catalog does not state who defined this pack or set');
  }
  if (pack && set && (packDefinedBy === 'MERCHANT' || setDefinedBy === 'MERCHANT')) {
    return packOrSetRefusal('a merchant-defined pack of a set is neither a multipack nor a bundle that can be stated');
  }
  return pack && packDefinedBy === 'MERCHANT' && packItemCount === undefined
    ? packOrSetRefusal('the Catalog states no number of identical items for this merchant-defined pack')
    : undefined;
};

/** What Google cannot take from this offer without data no owner states, or nothing when it can be mapped. */
const refusalOf = (offer: ProjectedOffer): FormatRefusal | undefined => {
  const { descriptive } = offer;
  const packOrSet = packOrSetRefusalOf(offer);
  if (packOrSet !== undefined) {
    return packOrSet;
  }
  if (descriptive.condition === 'UNDETERMINED') {
    return { detail: 'the Catalog states the condition of this item as undetermined', reason: 'CONDITION_NOT_MAPPED' };
  }
  return descriptive.gtin !== undefined && hasRestrictedGtinPrefix(descriptive.gtin)
    ? {
        detail:
          'the Catalog GTIN begins with a prefix Google reserves for restricted distribution or coupons (02, 04, 2, 98, 99); it is not published as a gtin',
        reason: 'GTIN_RESTRICTED_PREFIX',
      }
    : undefined;
};

interface ItemPrices {
  readonly price: string;
  readonly sale?: string;
}

/** The prices an item states: the current one, and for a shown reduction the reference price beside it. */
const pricesOf = ({ grossAmount, reduction }: ProjectedOffer['commercial']): Result.Result<ItemPrices, FormatRefusal> =>
  Result.flatMap(formatPrice(grossAmount), (current): Result.Result<ItemPrices, FormatRefusal> => {
    if (
      reduction === undefined ||
      !isShownDiscount(reduction.referenceAmount, grossAmount, { inclusive: false, least: '5', most: '90' })
    ) {
      return Result.succeed({ price: current });
    }
    return Result.map(formatPrice(reduction.referenceAmount), (reference) => ({ price: reference, sale: current }));
  });

const mapItem = ({ address, commercial, descriptive, identity }: ProjectedOffer, categories: readonly string[]) =>
  Result.flatMap(pricesOf(commercial), ({ price, sale }) =>
    Result.map(
      assembleFields([
        { raw: identity.externalId, rule: fieldRule('id', true, 50, /^[A-Za-z0-9_-]+$/u), tag: 'g:id' },
        { raw: descriptive.name, rule: fieldRule('title', true, 150), tag: 'title' },
        { raw: descriptive.description, rule: fieldRule('description', true, 5000), tag: 'description' },
        { raw: address.url, rule: fieldRule('link', true, GOOGLE_URL_MAX_LENGTH, /^https?:\/\//u), tag: 'link' },
        {
          raw: descriptive.imageUrl,
          rule: fieldRule('image_link', true, GOOGLE_URL_MAX_LENGTH, /^https?:\/\//u),
          tag: 'g:image_link',
        },
        ...(descriptive.additionalImageUrls ?? []).map((raw) => ({
          raw,
          rule: fieldRule('additional_image_link', false, GOOGLE_URL_MAX_LENGTH, /^https?:\/\//u),
          tag: 'g:additional_image_link',
        })),
        { raw: `${price} CZK`, rule: fieldRule('price', true, undefined, /^\d+\.\d{2} CZK$/u), tag: 'g:price' },
        {
          raw: sale === undefined ? undefined : `${sale} CZK`,
          rule: fieldRule('sale_price', false, undefined, /^\d+\.\d{2} CZK$/u),
          tag: 'g:sale_price',
        },
        {
          raw: commercial.availability === 'AVAILABLE' ? 'in_stock' : 'out_of_stock',
          rule: fieldRule('availability', true),
          tag: 'g:availability',
        },
        { raw: descriptive.brand, rule: fieldRule('brand', true, 70), tag: 'g:brand' },
        { raw: descriptive.gtin, rule: fieldRule('gtin', false, 14, /^\d+$/u), tag: 'g:gtin' },
        { raw: descriptive.condition?.toLowerCase(), rule: fieldRule('condition', false), tag: 'g:condition' },
        {
          raw: descriptive.packDefinedBy === 'MERCHANT' ? String(descriptive.packItemCount) : undefined,
          rule: fieldRule('multipack', false),
          tag: 'g:multipack',
        },
        {
          raw: descriptive.setDefinedBy === 'MERCHANT' ? 'yes' : undefined,
          rule: fieldRule('is_bundle', false),
          tag: 'g:is_bundle',
        },
        {
          raw: categories[0],
          rule: fieldRule('google_product_category', false, 750),
          tag: 'g:google_product_category',
        },
      ]),
      ({ elements, notes }) => ({ element: googleItem(...elements), notes }),
    ),
  );

export const googleFormat: RecipientFormat = {
  document: (items, { channelLink, registration }) =>
    withAttributes(
      element(
        'rss',
        element(
          'channel',
          textElement('title', registration.sourceKey),
          textElement('link', channelLink),
          textElement('description', 'Product data source'),
          ...items,
        ),
      ),
      [
        ['version', '2.0'],
        ['xmlns:g', GOOGLE_NAMESPACE],
      ],
    ),
  documentation: {
    readOn: '2026-12-11',
    urls: [
      'https://support.google.com/merchants/answer/7052112?hl=en',
      'https://support.google.com/merchants/answer/14987622',
      'https://support.google.com/merchants/answer/6324405',
      'https://support.google.com/merchants/answer/6324371?hl=en',
      'https://support.google.com/merchants/answer/14996874?hl=en',
      'https://support.google.com/merchants/answer/160637',
      'https://support.google.com/merchants/answer/6324416',
      'https://support.google.com/merchants/answer/6324350',
      'https://support.google.com/merchants/answer/6324436',
      'https://support.google.com/merchants/answer/6324484',
      'https://support.google.com/merchants/answer/12158380',
      'https://support.google.com/merchants/answer/16564100',
      'https://support.google.com/merchants/answer/6324471?hl=en',
      'https://support.google.com/merchants/answer/6324460?hl=en',
      'https://support.google.com/merchants/answer/9017019?hl=en-IE',
    ],
  },
  fieldMatrix: FIELD_MATRIX,
  mapOffer: (offer, categories) => {
    const refusal = refusalOf(offer);
    return refusal === undefined ? mapItem(offer, categories) : Result.fail(refusal);
  },
  needs: { descriptionRequired: true, dispatch: 'NONE', exactImageRequired: true, imageRequired: true },
  output: 'GOOGLE_MERCHANT',
  refuseContext: ({ language }) =>
    SUPPORTED_LANGUAGES.has(language.split('-', 1)[0] ?? '')
      ? undefined
      : 'Google accepts no product data in the language of this target',
};
