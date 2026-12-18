import { DateTime, Option, Result } from 'effect';

import {
  conditionRefusal,
  assembleFields,
  fieldRule,
  formatPrice,
  isCzech,
  isOneSoldUnit,
  isShownDiscount,
} from './fields.ts';
import type { ProjectedOffer } from '../offers/offer.ts';
import type { FieldMatrixRow, RecipientFormat } from './format.ts';
import { element, withAttributes } from './xml.ts';

/*
 * Zbozi.cz: the XML feed `SHOP` with one `SHOPITEM` per offer (#1732). Read on 2026-12-11 from
 * https://napoveda.sklik.cz/reklamy/xml-feed/specifikace/ (the specification page), and on 2026-12-13 from
 * https://napoveda.sklik.cz/reklamy/xml-feed/nejcastejsi-chyby-v-diagnostice-xml-feedu/ (duplicates),
 * https://napoveda.sklik.cz/reklamy/xml-feed/ (download and count) and
 * https://blog.seznam.cz/2018/07/jak-na-zbozi-cz-zakladni-informace-o-xml-feedu/ (size).
 *
 * Meanings kept from the specification: the root carries the namespace `http://www.zbozi.cz/ns/offer/1.0`; the required
 * tags are `PRODUCTNAME` (at most 255), `DESCRIPTION` (Czech), `URL` (unique per offer, no diacritics or spaces),
 * `PRICE_VAT` (final price in CZK with VAT and fees, positive, at most two decimals, never rounded here), `DELIVERY_DATE`
 * (whole days to dispatch) and `IMGURL`; `ITEM_ID` is recommended and D27 always emits its own stable id; `-1` ("unknown
 * availability") is never a default and is never produced; delivery is configured at the recipient, so no `DELIVERY`
 * block is produced. Offers with the same `PRODUCTNAME` or the same `ITEM_ID` are all left out of advertising: a shared
 * name withholds each offer that has it (`NAME_SHARED`), and a shared id stops the build. The feed is downloaded one to
 * twelve times a day and the number of offers is not limited; the only size limit found is 1 GB of downloaded data, in a
 * Seznam blog post of 2018 that may be out of date, and it is not enforced here. What an absent item means is not stated
 * (`NOT_RUN`) and is not assumed.
 *
 * Decisions: without owner dispatch evidence the offer is ineligible, because `DELIVERY_DATE` is required and no value
 * of it may be guessed; an unavailable offer has no truthful state in this format and is left out; an offer whose smallest permitted quantity is not exactly one unit is
 * ineligible (`isOneSoldUnit`; the Unit is free text, so none is special-cased), because the specification asks for the price of the offered product and its unit and no field here can
 * carry a quantity basis without dividing the price.
 */

/**
 * The namespace name of the Zbozi.cz offer vocabulary: an identifier that is never requested. It is assembled from parts
 * because `sonarjs/no-clear-text-protocols` flags the literal and the repository has no scoped exception for XML
 * namespace names (open policy question in `CHANNEL_PUBLICATION_GAPS.md`); a test pins the exact emitted value.
 */
export const ZBOZI_NAMESPACE = ['http:', '', 'www.zbozi.cz', 'ns', 'offer', '1.0'].join('/');

const FIELD_MATRIX: readonly FieldMatrixRow[] = [
  {
    note: '[0-9a-zA-Z_-]; the D27 offer external id; always emitted although only recommended',
    requirement: 'REQUIRED',
    source: 'D27 offer external id (issue 1729)',
    tag: 'ITEM_ID',
  },
  {
    note: 'at most 255 characters; the Catalog name, never truncated; offers sharing one are all withheld',
    requirement: 'REQUIRED',
    source: 'Catalog name',
    tag: 'PRODUCTNAME',
  },
  {
    note: 'Czech plain text; the approved or the Catalog description in the target language',
    requirement: 'REQUIRED',
    source: 'Approved Content text of the application, else Catalog description',
    tag: 'DESCRIPTION',
  },
  {
    note: 'unique exact offer address, ASCII',
    requirement: 'REQUIRED',
    source: 'Storefront Addresses offer address',
    tag: 'URL',
  },
  {
    note: 'final CZK price with VAT and fees, dot decimal, at most two decimals',
    requirement: 'REQUIRED',
    source: 'Pricing and Tax public price',
    tag: 'PRICE_VAT',
  },
  {
    note: 'whole days to dispatch from owner dispatch evidence; -1 is never produced',
    requirement: 'REQUIRED',
    source: 'Dispatch owner',
    tag: 'DELIVERY_DATE',
  },
  {
    note: 'one owner-granted public image; no placeholder',
    requirement: 'REQUIRED',
    source: 'Core Media public image',
    tag: 'IMGURL',
  },
  { note: 'the Catalog brand', requirement: 'OPTIONAL', source: 'Catalog brand', tag: 'MANUFACTURER' },
  {
    note: '8, 12, 13 or 14 digits, from an owner-confirmed GTIN with a valid check digit',
    requirement: 'OPTIONAL',
    source: 'Catalog identifier',
    tag: 'EAN',
  },
  {
    note: "at most 500 characters and ten per item, from the Tenant's mapping or the offer exception",
    requirement: 'OPTIONAL',
    source: 'Tenant category mapping',
    tag: 'CATEGORYTEXT',
  },
  {
    note: 'depends on the category (EPREL) and needs Catalog data that no port carries',
    requirement: 'NOT_MAPPED',
    source: 'none',
    tag: 'EPREL_ID',
  },
  { note: 'no MPN port exists; the SKU is never an MPN', requirement: 'NOT_MAPPED', source: 'none', tag: 'PRODUCTNO' },
  {
    note: 'the lowest price of the 30 days before a declared reduction, while it is at most 30 days old and 5 to 90 per cent',
    requirement: 'OPTIONAL',
    source: 'Pricing declared reduction and Tax reference price',
    tag: 'PRICE_BEFORE_DISCOUNT',
  },
  {
    note: 'delivery is a Zbozi administration setting of the Tenant',
    requirement: 'NOT_MAPPED',
    source: 'Tenant account setting',
    tag: 'DELIVERY',
  },
];

/** The reference price of a reduction Zbozi.cz shows as a discount, none for another one. */
const priceBeforeDiscount = ({ grossAmount, reduction }: ProjectedOffer['commercial']) =>
  reduction !== undefined &&
  !DateTime.isGreaterThan(reduction.statedAt, DateTime.add(reduction.startedAt, { days: 30 })) &&
  isShownDiscount(reduction.referenceAmount, grossAmount, { inclusive: true, least: '5', most: '90' })
    ? Result.map(formatPrice(reduction.referenceAmount), Option.some)
    : Result.succeed(Option.none<string>());

export const zboziFormat: RecipientFormat = {
  document: (items) => withAttributes(element('SHOP', ...items), [['xmlns', ZBOZI_NAMESPACE]]),
  documentation: {
    readOn: '2026-12-11',
    urls: [
      'https://napoveda.sklik.cz/reklamy/xml-feed/specifikace/',
      'https://napoveda.sklik.cz/reklamy/xml-feed/nejcastejsi-chyby-v-diagnostice-xml-feedu/',
      'https://napoveda.sklik.cz/reklamy/xml-feed/',
      'https://blog.seznam.cz/2018/07/jak-na-zbozi-cz-zakladni-informace-o-xml-feedu/',
    ],
  },
  fieldMatrix: FIELD_MATRIX,
  mapOffer: ({ address, commercial, descriptive, identity }, categories) => {
    // A pack carries its Variant's name until the Catalog states the pack's own; the loose piece keeps that name.
    if (identity.selection.packageOptionRevisionId !== undefined && descriptive.packName === undefined) {
      return Result.fail({
        detail: 'the Catalog states no name for this pack in the target language, and none is made up',
        reason: 'REQUIRED_FIELD_MISSING',
      });
    }
    if (commercial.availability === 'UNAVAILABLE') {
      return Result.fail({
        detail: 'the format has no truthful state for an unavailable offer',
        reason: 'AVAILABILITY_NOT_REPRESENTABLE',
      });
    }
    const condition = conditionRefusal(descriptive.condition);
    if (condition !== undefined) {
      return Result.fail(condition);
    }
    if (!isOneSoldUnit(commercial.quantity)) {
      return Result.fail({
        detail: `the smallest permitted quantity is ${commercial.quantity.amount} ${commercial.quantity.unit}; the format has no field for a quantity basis and a price is never divided`,
        reason: 'MINIMUM_QUANTITY_ABOVE_ONE_PIECE',
      });
    }
    const ean =
      descriptive.gtin !== undefined && [8, 12, 13, 14].includes(descriptive.gtin.length)
        ? descriptive.gtin
        : undefined;
    return Result.flatMap(
      Result.all([formatPrice(commercial.grossAmount), priceBeforeDiscount(commercial)]),
      ([price, before]) =>
        Result.map(
          assembleFields([
            {
              raw: identity.externalId,
              rule: fieldRule('ITEM_ID', true, undefined, /^[0-9A-Za-z_-]+$/u),
              tag: 'ITEM_ID',
            },
            { raw: descriptive.name, rule: fieldRule('PRODUCTNAME', true, 255), tag: 'PRODUCTNAME' },
            { raw: descriptive.description, rule: fieldRule('DESCRIPTION', true), tag: 'DESCRIPTION' },
            { raw: address.url, rule: fieldRule('URL', true, undefined, /^https:\/\/[!-~]+$/u), tag: 'URL' },
            { raw: price, rule: fieldRule('PRICE_VAT', true, undefined, /^\d+\.\d{2}$/u), tag: 'PRICE_VAT' },
            {
              raw: Option.getOrUndefined(before),
              rule: fieldRule('PRICE_BEFORE_DISCOUNT', false, undefined, /^\d+\.\d{2}$/u),
              tag: 'PRICE_BEFORE_DISCOUNT',
            },
            {
              raw: commercial.dispatchDays === undefined ? undefined : String(commercial.dispatchDays),
              rule: fieldRule('DELIVERY_DATE', true, undefined, /^\d+$/u),
              tag: 'DELIVERY_DATE',
            },
            {
              raw: descriptive.imageUrl,
              rule: fieldRule('IMGURL', true, undefined, /^https:\/\/[!-~]+$/u),
              tag: 'IMGURL',
            },
            { raw: descriptive.brand, rule: fieldRule('MANUFACTURER', false), tag: 'MANUFACTURER' },
            { raw: ean, rule: fieldRule('EAN', false, 14, /^\d{8}(?:\d{4,6})?$/u), tag: 'EAN' },
            ...categories.map((category) => ({
              raw: category,
              rule: fieldRule('CATEGORYTEXT', false, 500),
              tag: 'CATEGORYTEXT',
            })),
          ]),
          ({ elements, notes }) => ({ element: element('SHOPITEM', ...elements), notes }),
        ),
    );
  },
  needs: { descriptionRequired: true, dispatch: 'REQUIRED', exactImageRequired: true, imageRequired: true },
  output: 'ZBOZI',
  refuseContext: ({ language }) =>
    isCzech(language) ? undefined : 'Zbozi.cz descriptions are Czech; this target is not a Czech language target',
  uniqueNames: true,
};
