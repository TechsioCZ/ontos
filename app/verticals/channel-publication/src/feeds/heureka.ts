import { Result } from 'effect';

import { conditionRefusal, assembleFields, fieldRule, formatPrice, isCzech, isOneSoldUnit } from './fields.ts';
import type { FieldMatrixRow, RecipientFormat } from './format.ts';
import { element } from './xml.ts';

/*
 * Heureka: the basic XML feed, `SHOP` with one `SHOPITEM` per sold product (#1732). Read on 2026-12-11 from
 * https://sluzby.heureka.cz/napoveda/xml-feed/ (the specification page).
 *
 * Meanings kept from the specification: UTF-8, upper-case tag names; at most 500 000 items and one feed URL per
 * registration, so an overflow is reported and never truncated or split; `ITEM_ID` is permanent, unique, at most 36
 * characters of letters, digits, `/`, `_` and `-`; `PRICE_VAT` is the final price with VAT, at most two decimals, for one
 * sold product and without a quantity discount; `URL` is unique per product, at most 300 characters; non-sellable,
 * unavailable and sold-out items are excluded from the basic feed; `DELIVERY_DATE` is whole days to dispatch and absent
 * means "information in the shop"; delivery is a recipient setting unless an owner supplies it, so no `DELIVERY` block is
 * produced; a changed image needs a changed `IMGURL`.
 *
 * Language: heureka.cz requires the shop and the feed data in Czech and prices in CZK (read on 2026-12-12 from
 * https://sluzby.heureka.cz/napoveda/registrace-eshopu/). heureka.sk is another service with its own rules, which were
 * not read, so no other language is served.
 *
 * Decision: an offer whose smallest permitted quantity is not exactly one unit (`isOneSoldUnit`; the Unit is free text, so none is special-cased) is ineligible, because
 * the specification wants the price of one sold product and a price is never divided. A mandatory purchase of several
 * loose pieces is no pack. The specification does not state a minimum order quantity; this is the safe reading.
 */

export const HEUREKA_MAX_ITEMS = 500_000;

const FIELD_MATRIX: readonly FieldMatrixRow[] = [
  {
    note: 'at most 36 characters; the D27 offer external id, not a SKU',
    requirement: 'REQUIRED',
    source: 'D27 offer external id (issue 1729)',
    tag: 'ITEM_ID',
  },
  {
    note: "at most 200 characters; the Catalog name, never truncated; manufacturer and code in the name are the Catalog's own",
    requirement: 'REQUIRED',
    source: 'Catalog name',
    tag: 'PRODUCTNAME',
  },
  {
    note: 'VAT-inclusive price of one sold unit, dot decimal, at most two decimals',
    requirement: 'REQUIRED',
    source: 'Pricing and Tax public price',
    tag: 'PRICE_VAT',
  },
  {
    note: 'at most 300 characters; unique exact offer address',
    requirement: 'REQUIRED',
    source: 'Storefront Addresses offer address',
    tag: 'URL',
  },
  {
    note: 'strongly recommended; at most 255 characters; omitted when no public image is granted',
    requirement: 'OPTIONAL',
    source: 'Core Media public image',
    tag: 'IMGURL',
  },
  {
    note: 'further published images of the same Selection, each at most 255 characters',
    requirement: 'OPTIONAL',
    source: 'Core Media public image',
    tag: 'IMGURL_ALTERNATIVE',
  },
  {
    note: 'the approved or the Catalog description, omitted when neither',
    requirement: 'OPTIONAL',
    source: 'Approved Content text of the application, else Catalog description',
    tag: 'DESCRIPTION',
  },
  { note: 'the Catalog brand; no placeholder', requirement: 'OPTIONAL', source: 'Catalog brand', tag: 'MANUFACTURER' },
  {
    note: 'EAN-13 only, from an owner-confirmed GTIN with a valid check digit',
    requirement: 'CONDITIONAL',
    source: 'Catalog identifier',
    tag: 'EAN',
  },
  {
    note: "full path in the Heureka tree, from the Tenant's mapping or the offer exception",
    requirement: 'OPTIONAL',
    source: 'Tenant category mapping',
    tag: 'CATEGORYTEXT',
  },
  {
    note: 'whole days to dispatch, only with owner dispatch evidence; never derived from availability',
    requirement: 'OPTIONAL',
    source: 'Dispatch owner',
    tag: 'DELIVERY_DATE',
  },
  {
    note: 'delivery is a Heureka administration setting of the Tenant',
    requirement: 'NOT_MAPPED',
    source: 'Tenant account setting',
    tag: 'DELIVERY',
  },
  {
    note: 'groups clothing variants only and needs variant attributes that no port carries',
    requirement: 'NOT_MAPPED',
    source: 'none',
    tag: 'ITEMGROUP_ID',
  },
  {
    note: 'needs structured Catalog parameters that no port carries',
    requirement: 'NOT_MAPPED',
    source: 'none',
    tag: 'PARAM',
  },
];

export const heurekaFormat: RecipientFormat = {
  document: (items) => element('SHOP', ...items),
  documentation: {
    readOn: '2026-12-11',
    urls: ['https://sluzby.heureka.cz/napoveda/xml-feed/', 'https://sluzby.heureka.cz/napoveda/registrace-eshopu/'],
  },
  fieldMatrix: FIELD_MATRIX,
  mapOffer: ({ address, commercial, descriptive, identity }, categories) => {
    if (commercial.availability === 'UNAVAILABLE') {
      return Result.fail({
        detail: 'the basic Heureka feed excludes unavailable items and has no truthful state for them',
        reason: 'AVAILABILITY_NOT_REPRESENTABLE',
      });
    }
    const condition = conditionRefusal(descriptive.condition);
    if (condition !== undefined) {
      return Result.fail(condition);
    }
    if (!isOneSoldUnit(commercial.quantity)) {
      return Result.fail({
        detail: `the smallest permitted quantity is ${commercial.quantity.amount} ${commercial.quantity.unit}; the price of one sold product cannot be derived by division`,
        reason: 'MINIMUM_QUANTITY_ABOVE_ONE_PIECE',
      });
    }
    const ean = descriptive.gtin?.length === 13 ? descriptive.gtin : undefined;
    const eanNotes =
      descriptive.gtin !== undefined && ean === undefined
        ? [{ field: 'EAN', reason: 'Heureka takes EAN-13 only; this GTIN has another length and is not published' }]
        : [];
    return Result.flatMap(formatPrice(commercial.grossAmount), (price) =>
      Result.map(
        assembleFields([
          { raw: identity.externalId, rule: fieldRule('ITEM_ID', true, 36, /^[A-Za-z0-9/_-]+$/u), tag: 'ITEM_ID' },
          { raw: descriptive.name, rule: fieldRule('PRODUCTNAME', true, 200), tag: 'PRODUCTNAME' },
          { raw: descriptive.description, rule: fieldRule('DESCRIPTION', false), tag: 'DESCRIPTION' },
          { raw: address.url, rule: fieldRule('URL', true, 300), tag: 'URL' },
          { raw: descriptive.imageUrl, rule: fieldRule('IMGURL', false, 255, /^\S+$/u), tag: 'IMGURL' },
          ...(descriptive.additionalImageUrls ?? []).map((raw) => ({
            raw,
            rule: fieldRule('IMGURL_ALTERNATIVE', false, 255, /^\S+$/u),
            tag: 'IMGURL_ALTERNATIVE',
          })),
          { raw: price, rule: fieldRule('PRICE_VAT', true, undefined, /^\d+\.\d{2}$/u), tag: 'PRICE_VAT' },
          { raw: descriptive.brand, rule: fieldRule('MANUFACTURER', false), tag: 'MANUFACTURER' },
          { raw: ean, rule: fieldRule('EAN', false, 13, /^\d{13}$/u), tag: 'EAN' },
          { raw: categories[0], rule: fieldRule('CATEGORYTEXT', false), tag: 'CATEGORYTEXT' },
          {
            raw: commercial.dispatchDays === undefined ? undefined : String(commercial.dispatchDays),
            rule: fieldRule('DELIVERY_DATE', false, undefined, /^\d+$/u),
            tag: 'DELIVERY_DATE',
          },
        ]),
        ({ elements, notes }) => ({ element: element('SHOPITEM', ...elements), notes: [...notes, ...eanNotes] }),
      ),
    );
  },
  maxItems: HEUREKA_MAX_ITEMS,
  needs: { descriptionRequired: false, dispatch: 'TOLERANT', imageRequired: false },
  output: 'HEUREKA',
  refuseContext: ({ language }) =>
    isCzech(language) ? undefined : 'heureka.cz takes Czech feed data; this target is not a Czech language target',
};
