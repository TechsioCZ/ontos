// Storefront projections: the public product shape, which variants a search names and the customer-safe order status.
import type { StorefrontOrderStatus } from '@app/merchandise-storefront-contracts/storefront-records';
import type { Order, OrderStatus, ProductRecord } from '@app/merchandise-storefront-contracts/merchandise-model';

import { foldSearchText, holdsWords, technicalSearchText } from '@app/merchandise-storefront-contracts/search-text';
import type { SearchQuery } from '@app/merchandise-storefront-contracts/search-text';
import { descriptionParagraphsOf } from '@app/merchandise-storefront-contracts/storefront-seo';
import { Option } from 'effect';

export const DEFAULT_STOREFRONT_PAGE_SIZE = 24;

const customerStatusLabels = {
  CANCELLED: 'Stornovaná',
  CONFIRMED: 'Zpracovává se',
  DELIVERED: 'Dokončená',
  NEW: 'Nová',
  PACKING: 'Připravená k předání',
  SHIPPED: 'Předáno dopravci',
} satisfies Readonly<Record<OrderStatus, string>>;

type SearchFields = Pick<ProductRecord, 'name' | 'parameters' | 'description' | 'localized'>;
type SearchLeaf = SearchFields & {
  readonly attributes?: string;
  readonly id: string;
  readonly sku: Option.Option<string>;
};

/**
 * Keeps fields apart in one fold: no step of the fold reads across it, as none reads past the end of a text. Half a
 * surrogate pair, which UTF-8 cannot carry, so no stored field holds it.
 */
const FIELD_SEPARATOR = '\uD800';
/** The separator alone: by code point, for U+10000 to U+103FF begin with the same half. */
const FIELD_SEPARATORS = /\uD800/gu;
const searchableText = (fields: SearchFields, sku: string, extra?: string) =>
  technicalSearchText(
    [
      fields.name,
      fields.localized?.en?.name,
      fields.localized?.sk?.name,
      sku,
      fields.description,
      extra,
      ...(fields.parameters ?? []).map(({ label, unit, value }) => `${label} ${value} ${unit}`),
    ].join(FIELD_SEPARATOR),
  ).replaceAll(FIELD_SEPARATORS, ' ');

/** Each leaf must satisfy every term not already covered by its parent. */
export const attributeStorefrontSearch = <Row extends SearchLeaf>(
  product: SearchFields & Pick<ProductRecord, 'sku' | 'shortDescription'>,
  rows: readonly Row[],
  { literal, words }: SearchQuery,
) => {
  const parent = searchableText(product, product.sku, product.shortDescription);
  const remaining = words.filter((word) => !parent.includes(word));
  const productMatches = remaining.length === 0;
  const exact: Row[] = [];
  const matching: Row[] = [];
  for (const row of rows) {
    const sku = Option.getOrElse(row.sku, () => `${product.sku}-${row.id}`);
    if (foldSearchText(sku) === literal) {
      exact.push(row);
    } else if (!productMatches) {
      const text = searchableText(row, sku, row.attributes);
      if (holdsWords(text, remaining)) {
        matching.push(row);
      }
    }
  }
  return { attributed: exact.length > 0 ? exact : matching, productMatches };
};

/**
 * Public shape of one product: no raw variants/price, content or photo history, former slugs or name ownership; derived
 * paragraphs + gallery.
 */
export const toStorefrontProduct = (record: ProductRecord, fields: 'card' | 'full'): ProductRecord => {
  const {
    contentHistory: _history,
    formerSlugs: _former,
    photoLibrary: _library,
    sourceLocales: _owned,
    variants: _rawVariants,
    ...rest
  } = record;
  let gallery: string[] = [];
  if (record.images !== undefined && record.images.length > 0) {
    gallery = [...record.images];
  } else if (record.imageSrc !== undefined && record.imageSrc !== '') {
    gallery = [record.imageSrc];
  }
  const descriptionParagraphs = descriptionParagraphsOf(record.description);
  const full: ProductRecord = {
    ...rest,
    descriptionParagraphs,
    gallery,
    priceHistory: [],
  };
  if (record.variantRecords !== undefined) {
    // A variant linked through Symmy names its main Catalog variant, so the storefront can price it for its customer.
    const catalogVariants = new Map(
      (record.variants ?? []).flatMap((raw) =>
        raw.catalogVariantId === undefined ? [] : [[raw.id, raw.catalogVariantId] as const],
      ),
    );
    Object.assign(full, {
      variantRecords: record.variantRecords.map((variant) => {
        const catalogVariantId = catalogVariants.get(variant.id);
        const projected: typeof variant = { ...variant, priceHistory: [] };
        if (catalogVariantId !== undefined) {
          Object.assign(projected, { catalogVariantId });
        }
        return projected;
      }),
    });
  }
  if (fields === 'full') {
    return full;
  }
  const { description: _d, descriptionParagraphs: _p, parameters: _pa, variantRecords: _v, ...card } = full;
  return card;
};

/** Customer-safe status of one storefront order (no contact, address, lines or totals). */
export const storefrontStatusOf = (order: Order): StorefrontOrderStatus => {
  const documents = (order.erpState?.documents ?? []).flatMap(({ file, kind, number }) =>
    file === undefined ? [] : [{ file: { byteSize: file.byteSize, filename: file.filename }, kind, number }],
  );
  const base = {
    id: order.id,
    number: order.number,
    status: order.status,
    statusLabel: customerStatusLabels[order.status],
    updatedAt: order.updatedAt,
  } satisfies Omit<StorefrontOrderStatus, 'documents' | 'payment'>;
  const { shipping } = order;
  const amountMinor = shipping?.priceMinor === 0 ? shipping.fromMinor : shipping?.priceMinor;
  const receipt: StorefrontOrderStatus =
    shipping?.method === 'TOPTRANS' && amountMinor !== undefined
      ? {
          ...base,
          toptrans: { amountMinor, currency: order.market?.currency ?? 'CZK', pending: shipping.priceMinor === 0 },
        }
      : base;
  const status = documents.length === 0 ? receipt : { ...receipt, documents };
  return order.payment === undefined
    ? status
    : {
        ...status,
        payment: {
          label: order.payment.label,
          method: order.payment.method,
          status: order.payment.status ?? 'UNPAID',
        },
      };
};
