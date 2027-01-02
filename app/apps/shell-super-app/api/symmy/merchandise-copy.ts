import { END_UNKNOWN_REASON, IMPRECISE_REASON, UNPRICED_REASON } from '@app/symmy-integration/api/symmy-copy-recovery';
import type { SymmyCopyRecoveryResponse } from '@app/symmy-integration/api/symmy-copy-recovery';
import { executeSymmyCopyRecoveryWithAuthorization } from '@app/symmy-integration/api/symmy-copy-recovery/client';
import type { RecordSymmyCopiesPayloadSchema } from '@app/symmy-integration/api/record-symmy-copies-action';
import { executeRecordSymmyCopiesWithAuthorization } from '@app/symmy-integration/api/record-symmy-copies-action/client';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';
import { computeCanonicalValueHash } from '@app/core-runtime/actions/canonical-value-hash';
import { CatalogSourceCorrelationSchema } from '@app/catalog/domain/catalog-source-correlation';
import { ProductUuidSchema } from '@app/catalog/domain/product';
import { normalizeSku } from '@app/catalog/domain/commercial-code';
import type { LiveChange } from '@app/core-runtime/live/change-notification';
import { executeImportSourceCatalogWithAuthorization } from '@app/merchandise/apis/import-source-catalog-action/client';
import type { CatalogVariantStockPosition } from '@app/inventory/api/catalog-variant-on-hand-page';
import {
  CatalogVariantOnHandPageApi,
  CatalogVariantOnHandPageRequestSchema,
} from '@app/inventory/api/catalog-variant-on-hand-page';
import {
  ImportSourceCatalogPayloadSchema,
  QUANTITY_DECIMAL_PLACES,
  SOURCE_UPSERT_GROUP_PRODUCTS,
  SOURCE_UPSERT_GROUP_VARIANTS,
} from '@app/merchandise/contracts/import-source-catalog';
import { CatalogPagePricesApi, CatalogPagePricesRequestSchema } from '@app/pricing-contracts/catalog-page-prices';
import type { CatalogPageBaseState } from '@app/pricing-contracts/catalog-page-prices';
import { exactHundredthsOf } from '@app/pricing-contracts/domain/exact-decimal';
import { makeGovernedEffectBffClient } from '@app/shared-contracts/client-runtime';
import type { SymmyKeptPriceTier } from '@app/symmy-integration/symmy-internal-contracts';
import {
  SymmyVariantSalesTermsApi,
  SymmyVariantSalesTermsRequestSchema,
} from '@app/symmy-integration/api/symmy-variant-sales-terms';
import {
  Array as EffectArray,
  BigDecimal,
  Cause,
  Clock,
  Console,
  Context,
  DateTime,
  Duration,
  Effect,
  Exit,
  Function as EffectFunction,
  Latch,
  Layer,
  Match,
  Option,
  Predicate,
  Redacted,
  Ref,
  Schedule,
  Schema,
} from 'effect';
import { HttpClientError } from 'effect/http';
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';
import { LiveChangeHub } from '../live-changes/hub.ts';
import { asSymmyBackgroundRun } from './admission-unit.ts';
import { symmyUnavailableProblem } from './contract.ts';
import { symmyDemoCatalogDigest, symmyDemoCatalogScopeIdentity } from './demo-catalog-identity.ts';
import { resolveSymmyOwnerReleaseBase } from './owner-release-transport.ts';
import { acquireSymmyReadAssertion, projectSymmySourceProducts } from './source-read-projections.ts';
import type { SymmySourceReadScope } from './source-read-projections.ts';
import type { SymmyIngressAdmission } from './transport.ts';
import { withWholeReply } from './whole-reply.ts';

// Every product the ERP connector Symmy holds in main Catalog is mirrored into demo.merchandise as an ordinary row of
// "Produkty" (and of the shop catalogue) with the mark "Importováno přes Symmy". The copy reads only the owners'
// accepted current state, never a request body: Catalog's source product page, Pricing's CURRENT base (no-group) net
// price of each Variant (catalog-page-prices), Inventory's CURRENT on-hand (catalog-variant-on-hand-page) and the sales
// terms the ERP stated for each Variant, which the Symmy integration keeps (symmy-variant-sales-terms), and
// writes through merchandise's source-catalog import (UpsertSourceProduct, or UpsertSourceProducts for a small group),
// which compares with the stored row: an unchanged product changes nothing. It runs beside the Symmy API, never inside a
// response: a failing copy is logged and retried, and no Symmy response, status code or job result depends on it.
// What an accepted products import changed is recorded by the Symmy integration in the transaction that settles it, and
// stays recorded until a copy brought it to the shop (targeted copies, below). A copy of every product, at most one a
// day, is recorded product by product the same way.

const LOG = '[symmy-merchandise-copy]';
const PAGE = 100;
const CATALOG_MODULE_ID = 'commerce.catalog';
/** The Symmy integration's own reads (job status, kept sales terms) are proved for this audience. */
const INTEGRATION_AUDIENCE = 'symmy-integration';
const importOperation = {
  entrypointKey: 'demo.merchandise.import-source-catalog',
  moduleId: 'demo.merchandise',
  schemaVersion: '1',
} as const;

type SourceProducts = Effect.Success<ReturnType<typeof projectSymmySourceProducts>>['products'];
type SourceProduct = SourceProducts[number];
type UpsertCommand = Extract<
  typeof ImportSourceCatalogPayloadSchema.Encoded.command,
  { readonly _tag: 'UpsertSourceProduct' }
>;

/** The source code after the record kind and key name: `product:erpId:AKROS-10001` → `AKROS-10001`. */
export const symmySourceCode = (sourceRecordId: string): string =>
  sourceRecordId.slice(sourceRecordId.lastIndexOf(':') + 1).trim();

type PriceSource = NonNullable<UpsertCommand['variants'][number]['priceSource']>;
type TermsStatedAt = NonNullable<UpsertCommand['variants'][number]['termsStatedAt']>;

/**
 * Pricing's current base net price (minor units) and Inventory's current on-hand of one Catalog Variant, when known. A
 * null price is one the shop cannot sell exactly (more than two decimals): the upsert takes the product off sale.
 */
export interface SymmyVariantFigures {
  readonly discountsExcluded?: boolean;
  /** The ERP's length of one piece in millimetres (decimal text), or null when it states none; absent when not stated. */
  readonly lengthMm?: string | null;
  /** Minimum in the sales unit, independently of the order step and the physical pack. */
  readonly minimumQuantity?: string | null;
  /** When the price changes next by itself, as Pricing has it scheduled. */
  readonly nextPriceChangeAt?: NonNullable<CatalogPageBaseState['nextChangeAt']>;
  /** The ERP's order multiple (decimal text), or null when it states none; absent when it stated nothing. */
  readonly orderMultiple?: string | null;
  /** The ERP's pieces per pack (decimal text), or null when it states none; absent when it stated nothing. */
  readonly packageQuantity?: string | null;
  readonly priceNetMinor?: number | null;
  /** Pricing proved that the Variant had a price under the company's price key, and has none now. */
  readonly priceRemoved?: true;
  /** Which price of Pricing the price, or its removal, is of, and when Pricing said so on its database's clock. */
  readonly priceSource?: PriceSource;
  /** The ERP's quantity breaks of the shop's base price table; absent when it stated none. */
  readonly priceTiers?: readonly SymmyKeptPriceTier[];
  /** The product's SEO texts as the ERP stated them last, null for the automatic one, and when it did. */
  readonly seoDescription?: string | null;
  readonly seoDescriptionStatedAt?: TermsStatedAt;
  readonly seoTitle?: string | null;
  readonly seoTitleStatedAt?: TermsStatedAt;
  readonly stockObservations?: Readonly<Record<string, string>>;
  /** Keep Inventory's decimal text until the native Merchandise command boundary validates it. */
  readonly stockOnHand?: string;
  readonly stockUnit?: string;
  /** When the ERP last stated the sales terms and quantity breaks. */
  readonly termsStatedAt?: TermsStatedAt;
  /** The ERP's sales terms could not be read: that none are here does not say that it stated none. */
  readonly termsUnread?: true;
  /** The shop unit the ERP's unit code maps to; absent when the ERP states no mapped unit (the shop keeps its own). */
  readonly unit?: string;
  /** The ERP's grams per sales unit (decimal text), or null when it states none; absent when it stated nothing. */
  readonly weightGrams?: string | null;
}

/**
 * The shop name of one of several Variants: its Czech source name. A Variant is always shown under its product, so a
 * name that repeats the product's name ("Vrut … A2 4 x 40") keeps only what tells the Variant apart ("4 x 40"). The SKU
 * stays the Variant's code beside it. A product with one Variant is the Variant itself and sends no Variant name.
 */
export const symmyVariantName = (productName: string, sourceName: string | undefined): string | undefined => {
  const full = sourceName?.trim() ?? '';
  const rest =
    productName !== '' && full.startsWith(productName)
      ? full.slice(productName.length).replace(/^[\s,;:–-]+/u, '')
      : full;
  const name = (rest === '' ? full : rest).slice(0, 100).trim();
  return name === '' ? undefined : name;
};

/** Convert Inventory's exact amount only when the native Merchandise quantity retains it unchanged. */
const merchandiseStockOf = (stockOnHand: string): Option.Option<number> => {
  const amount = BigDecimal.fromString(stockOnHand);
  const total = Number(stockOnHand);
  return Option.isSome(amount) &&
    Number.isFinite(total) &&
    total >= 0 &&
    BigDecimal.normalize(amount.value).scale <= QUANTITY_DECIMAL_PLACES &&
    BigDecimal.equals(amount.value, BigDecimal.fromNumberUnsafe(total))
    ? Option.some(total)
    : Option.none();
};

const SourceSkuRefusalSchema = Schema.Literals([
  'MISSING_VARIANT_SKU',
  'VARIANT_SKU_NOT_REPRESENTABLE',
  'AMBIGUOUS_VARIANT_SKU',
]);
type SourceSkuRefusal = typeof SourceSkuRefusalSchema.Type;

/** Identity is supplied only by Current Catalog SKU assignments, never by the shape of a source-record key. */
const sourceSkuRefusal = (item: SourceProduct): SourceSkuRefusal | undefined => {
  const skus = item.variantSources.flatMap(({ sku }) => (sku === undefined ? [] : [sku]));
  if (skus.length === 0 || skus.length !== item.variantSources.length || skus.some((sku) => sku.trim() === '')) {
    return 'MISSING_VARIANT_SKU';
  }
  if (skus.some((sku) => sku.length > 64 || sku !== sku.trim())) {
    return 'VARIANT_SKU_NOT_REPRESENTABLE';
  }
  if (
    (item.variantSources.some((variant) => variant.sourceContinuation !== undefined) &&
      (item.variantSources.length !== 1 || item.product.variants.length !== 1)) ||
    new Set(skus.map(normalizeSku)).size !== skus.length ||
    new Set(item.variantSources.map(({ variantId }) => variantId)).size !== skus.length
  ) {
    return 'AMBIGUOUS_VARIANT_SKU';
  }
  return undefined;
};

const isCzech = (locale: string) => /^cs(?:-|$)/iu.test(locale);
const czechName = (localizedNames: SourceProduct['localizedNames'] | undefined) =>
  localizedNames?.find(({ locale }) => isCzech(locale))?.name;

/**
 * The shop description the ERP owns. A current Czech locale decides it: its text, or '' (cleared) when it holds no
 * description. Without one, Catalog's creation description; without that, undefined, so the shop row keeps its own text
 * (a shop product linked by SKU keeps a description staff wrote).
 */
const sourceDescriptionOf = (item: SourceProduct): string | undefined => {
  const czech = item.localizedDescriptions.find(({ locale }) => isCzech(locale));
  if (czech !== undefined) {
    return (czech.description ?? '').trim().slice(0, 20_000);
  }
  const created = item.product.description?.trim() ?? '';
  return created === '' ? undefined : created.slice(0, 20_000);
};

/** The shop languages besides Czech, as the source-catalog import names them. */
type TranslatedLocale = keyof NonNullable<UpsertCommand['localized']>;
const TRANSLATED_LOCALES = ['en', 'sk'] as const satisfies readonly TranslatedLocale[];

/** Catalog's name in one shop language (`en` also matches `en-GB`), trimmed to what the shop stores. */
const nameIn = (localizedNames: SourceProduct['localizedNames'] | undefined, locale: string, maximum: number) => {
  const name = localizedNames
    ?.find((entry) => entry.locale.toLowerCase().split('-')[0] === locale)
    ?.name.trim()
    .slice(0, maximum)
    .trim();
  return name === undefined || name === '' ? undefined : name;
};

/**
 * The shop's other languages as Catalog names them (the ERP sends them through Symmy as `localized`): only the
 * languages it holds, never a translation. Undefined when it holds none.
 */
const otherLanguageNames = <A>(
  localizedNames: SourceProduct['localizedNames'] | undefined,
  nameOf: (name: string, locale: TranslatedLocale) => A,
  maximum: number,
): Partial<Record<TranslatedLocale, A>> | undefined => {
  const entries = TRANSLATED_LOCALES.flatMap((locale) => {
    const name = nameIn(localizedNames, locale, maximum);
    return name === undefined ? [] : [[locale, nameOf(name, locale)] as const];
  });
  return entries.length === 0 ? undefined : Object.fromEntries(entries);
};

/**
 * A Variant's names in the other languages: like the Czech one, only what tells it apart from its product's name in
 * that language. A product with one Variant is the Variant itself and sends none.
 */
const variantNamesIn = (item: SourceProduct, variant: SourceProduct['variantSources'][number]) =>
  item.variantSources.length > 1
    ? otherLanguageNames(
        variant.localizedNames,
        (variantText, locale) => ({
          name: symmyVariantName(nameIn(item.localizedNames, locale, 200) ?? '', variantText) ?? variantText,
        }),
        // The whole source name: symmyVariantName keeps at most 100 characters of what tells the Variant apart.
        240,
      )
    : undefined;

/** A Variant's identity and names: a product with one Variant is the Variant itself and names none. */
const variantFieldsOf = (
  item: SourceProduct,
  variant: SourceProduct['variantSources'][number],
  productName: string,
  sku: string,
) => {
  const catalogVariantId = variant.variantId;
  const name =
    item.variantSources.length > 1 ? symmyVariantName(productName, czechName(variant.localizedNames)) : undefined;
  const localized = variantNamesIn(item, variant);
  const named = name === undefined ? { catalogVariantId, sku } : { catalogVariantId, name, sku };
  return localized === undefined ? named : { ...named, localized };
};

/** A sales term the ERP stated: a decimal text of at most six places, which a number holds exactly enough. */
const termNumber = (text: string | null) => (text === null ? null : Number(text));

/**
 * Whether the ERP stated a tier whose amount is not exact hundredths: it is never rounded. The shop keeps its last good
 * price and tiers, and the product is reported by the base price's PRICE_PRECISION rule.
 */
const variantFiguresOf = (figures: ReadonlyMap<string, SymmyVariantFigures>, id: string) => {
  const value = figures.get(id) ?? {};
  return value.stockUnit !== undefined && value.unit !== undefined && value.stockUnit !== value.unit
    ? undefined
    : value;
};
const hasImpreciseTier = (priceTiers: readonly SymmyKeptPriceTier[] | undefined): boolean =>
  priceTiers?.some((tier) => tier.priceNetMinor === undefined) === true;

/** The ERP's exact quantity tiers as the command carries them; an empty list states the ERP has none. */
const priceTiersOf = (priceTiers: readonly SymmyKeptPriceTier[]) =>
  priceTiers.flatMap((tier) =>
    tier.priceNetMinor === undefined
      ? []
      : [{ minimumQuantity: Number(tier.minimumQuantity), priceNetMinor: tier.priceNetMinor }],
  );

/** The sales terms an UpsertSourceProduct Variant carries. */
type SalesTermsFields = {
  -readonly [
    Term in
      | 'discountsExcluded'
      | 'lengthMm'
      | 'minimumQuantity'
      | 'orderMultiple'
      | 'packageQuantity'
      | 'priceTiers'
      | 'seoDescription'
      | 'seoTitle'
      | 'termsStatedAt'
      | 'termsUnread'
      | 'unit'
      | 'weightGrams'
  ]?: UpsertCommand['variants'][number][Term];
};

/** The ERP's sales terms of one Variant as the command carries them; a term never stated is left out (kept). */
const salesTermsFieldsOf = ({
  discountsExcluded,
  lengthMm,
  minimumQuantity,
  orderMultiple,
  packageQuantity,
  priceTiers,
  seoDescription,
  seoDescriptionStatedAt,
  seoTitle,
  seoTitleStatedAt,
  termsStatedAt,
  termsUnread,
  unit,
  weightGrams,
}: SymmyVariantFigures) => {
  const fields: SalesTermsFields = {};
  if (discountsExcluded !== undefined) {
    fields.discountsExcluded = discountsExcluded;
  }
  if (lengthMm !== undefined) {
    // The shop keeps whole millimetres; rounded up, a piece never looks shorter than it is.
    fields.lengthMm = lengthMm === null ? null : Math.ceil(Number(lengthMm));
  }
  if (minimumQuantity !== undefined) {
    fields.minimumQuantity = termNumber(minimumQuantity);
  }
  if (orderMultiple !== undefined) {
    fields.orderMultiple = termNumber(orderMultiple);
  }
  if (packageQuantity !== undefined) {
    fields.packageQuantity = termNumber(packageQuantity);
  }
  if (priceTiers !== undefined && !hasImpreciseTier(priceTiers)) {
    fields.priceTiers = priceTiersOf(priceTiers);
  }
  if (seoDescription !== undefined && seoDescriptionStatedAt !== undefined) {
    fields.seoDescription = { statedAt: seoDescriptionStatedAt, text: seoDescription };
  }
  if (seoTitle !== undefined && seoTitleStatedAt !== undefined) {
    fields.seoTitle = { statedAt: seoTitleStatedAt, text: seoTitle };
  }
  if (termsStatedAt !== undefined) {
    fields.termsStatedAt = termsStatedAt;
  }
  if (termsUnread !== undefined) {
    fields.termsUnread = termsUnread;
  }
  if (unit !== undefined) {
    fields.unit = unit;
  }
  if (weightGrams !== undefined) {
    fields.weightGrams = termNumber(weightGrams);
  }
  return fields;
};

type PriceFields = {
  -readonly [Field in 'priceNetMinor' | 'priceRemoved' | 'priceSource']?: UpsertCommand['variants'][number][Field];
};

/** The price of one Variant as the command carries it: an exact one, null when the shop cannot hold it, or removed. */
const priceFieldsOf = ({ priceNetMinor, priceRemoved, priceSource, priceTiers }: SymmyVariantFigures) => {
  const fields: PriceFields = {};
  const exact = hasImpreciseTier(priceTiers) ? null : priceNetMinor;
  if (exact !== undefined) {
    fields.priceNetMinor = exact;
  }
  if (priceRemoved !== undefined) {
    fields.priceRemoved = priceRemoved;
  }
  if (priceSource !== undefined) {
    fields.priceSource = priceSource;
  }
  return fields;
};

/**
 * The UpsertSourceProduct command of one Catalog product, or undefined when it has no source-correlated Variant
 * or a known Inventory balance cannot be represented by Merchandise.
 * A Variant without a known price sends none: the upsert keeps the stored price (and a never-priced row unpublished).
 * A Variant whose price the shop cannot hold exactly sends null: the upsert keeps the last good one. The product goes
 * off sale when Pricing ended the very price the row stores.
 */
export const symmyUpsertSourceProductCommand = (
  item: SourceProduct,
  figures: ReadonlyMap<string, SymmyVariantFigures> = new Map(),
): UpsertCommand | undefined => {
  const erpCode = symmySourceCode(item.source_record_id).slice(0, 64);
  // Catalog's creation name is immutable; the shop displays the Current Czech localized product name.
  const name = (czechName(item.localizedNames) ?? item.product.name ?? '').trim().slice(0, 200);
  if (sourceSkuRefusal(item) !== undefined) {
    return undefined;
  }
  const variants: UpsertCommand['variants'][number][] = [];
  for (const variant of item.variantSources) {
    const { sku } = variant;
    if (sku === undefined) {
      return undefined;
    }
    const catalogVariantId = variant.variantId;
    const variantFigures = variantFiguresOf(figures, catalogVariantId);
    // Never relabel an existing piece balance as metres when the card changes its sales unit.
    if (variantFigures === undefined) {
      return undefined;
    }
    const { stockObservations, stockOnHand } = variantFigures;
    const fields = { ...variantFieldsOf(item, variant, name, sku), ...salesTermsFieldsOf(variantFigures) };
    const priced = { ...fields, ...priceFieldsOf(variantFigures) };
    if (stockOnHand === undefined) {
      variants.push(priced);
    } else {
      const total = merchandiseStockOf(stockOnHand);
      if (Option.isNone(total)) {
        // A known owner balance must not become a different native number or an apparent unknown/zero stock.
        return undefined;
      }
      const stocked = { ...priced, stockOnHand: total.value };
      variants.push(stockObservations === undefined ? stocked : { ...stocked, stockObservations });
    }
  }
  if (erpCode === '' || name === '' || variants.length === 0) {
    return undefined;
  }
  const description = sourceDescriptionOf(item);
  const localized = otherLanguageNames(item.localizedNames, (productName) => ({ name: productName }), 200);
  const unnamed: UpsertCommand = {
    _tag: 'UpsertSourceProduct',
    catalogProductId: item.product.productRef.resourceId,
    erpCode,
    lifecycle: item.product.lifecycle,
    name,
    sourceRecordId: item.source_record_id,
    // A shop product staff unlinked from Symmy links again only once the ERP changed the product after the unlink.
    sourceUpdatedAt: item.product.updatedAt,
    variants,
  };
  const continuation = item.variantSources[0]?.sourceContinuation;
  if (continuation !== undefined) {
    Object.assign(unnamed, { sourceContinuation: continuation });
  }
  const command: UpsertCommand = localized === undefined ? unnamed : { ...unnamed, localized };
  return description === undefined ? command : { ...command, description };
};

const newRequestIdentifier = (admission: SymmyIngressAdmission) =>
  admission.newRequestIdentifier ?? Effect.fail(symmyUnavailableProblem);

interface SourcePageState {
  readonly done: boolean;
  readonly offset: number;
  readonly products: SourceProduct[];
}
/** The source products the selection names, by a source record or by their Catalog id. */
const readSourceProducts = (
  scope: SymmySourceReadScope,
  admission: SymmyIngressAdmission,
  selection: { readonly productIds?: readonly string[]; readonly sourceRecordIds?: readonly string[] },
) =>
  Effect.suspend(() => {
    let cursor: SourcePageState = { done: false, offset: 0, products: [] };
    return Effect.whileLoop({
      body: () =>
        projectSymmySourceProducts(
          scope,
          { ...selection, limit: PAGE, offset: cursor.offset },
          admission,
          newRequestIdentifier(admission),
          withWholeReply,
        ),
      step: (page) => {
        cursor.products.push(...page.products);
        const offset = cursor.offset + page.products.length;
        cursor = { done: page.products.length === 0 || offset >= page.count, offset, products: cursor.products };
      },
      while: () => !cursor.done,
    }).pipe(Effect.map(() => cursor.products));
  });

/** The record kinds and identifier types `products/batch` gives its source records (`product:erpId:AKROS-10001`). */
const SOURCE_RECORD_PREFIXES = [
  'product:erpId:',
  'product:ean:',
  'product:sku:',
  'variant:variantId:',
  'variant:ean:',
  'variant:sku:',
] as const;
const isSourceRecordId = Schema.is(CatalogSourceCorrelationSchema.fields.recordId);
/** The record ids `products/batch` gives a source value too long for one: a digest, which is then its own code. */
const isDigestRecordId = (value: string) => /^symmy-(?:product|variant):[0-9a-f]{64}$/u.test(value);
/** A code that looks like such a record id can also be the ERP's own code: it is looked for as both. */
const sourceRecordIdsOf = (code: string): readonly string[] =>
  [...(isDigestRecordId(code) ? [code] : []), ...SOURCE_RECORD_PREFIXES.map((prefix) => `${prefix}${code}`)].flatMap(
    (recordId) => (isSourceRecordId(recordId) ? [recordId] : []),
  );
/**
 * The codes with, for each that no record id can hold, the record ids `recordIdOf` of the product plan keeps it by: so
 * a stock item or product of any code is found, and the products a run copied are matched to what named them.
 */
const withDigests = (codes: readonly string[]): readonly string[] =>
  codes.flatMap((code) => [
    code,
    ...SOURCE_RECORD_PREFIXES.flatMap((prefix) => {
      const recordId = `${prefix}${code}`;
      return isSourceRecordId(recordId)
        ? []
        : [`symmy-${prefix.slice(0, prefix.indexOf(':'))}:${bytesToHex(sha256(utf8ToBytes(recordId)))}`];
    }),
  ]);
/** The codes one Catalog read names: with every prefix, the most source records it accepts (600). */
const CODES_PER_READ = 100;

type CopyRecord = (typeof RecordSymmyCopiesPayloadSchema.Type)['copies'][number];
type SymmyCopyAttempt = NonNullable<CopyRecord['attempt']>;
/** The write to send of a product, and the id of its record when the integration keeps one. */
interface SentWrite {
  readonly attempt: SymmyCopyAttempt;
  readonly sentId?: NonNullable<CopyRecord['sentIds']>[number];
}
/** What a run copies: products named by a source code, and products known by their Catalog id. */
interface Selection {
  readonly codes: ReadonlySet<string>;
  readonly productIds: ReadonlySet<string>;
}

/**
 * The source products named by one of the codes (the product's own source value or that of one of its Variants) or by
 * their id, each once and whole.
 */
const readNamedSourceProducts = (
  scope: SymmySourceReadScope,
  admission: SymmyIngressAdmission,
  { codes, productIds }: Selection,
) =>
  Effect.forEach(
    [
      ...EffectArray.chunksOf(
        [...codes].flatMap(sourceRecordIdsOf),
        CODES_PER_READ * SOURCE_RECORD_PREFIXES.length,
      ).map((sourceRecordIds) => ({ sourceRecordIds })),
      ...EffectArray.chunksOf([...productIds], PAGE).map((ids) => ({ productIds: ids })),
    ],
    (selection) => readSourceProducts(scope, admission, selection),
    { concurrency: 1 },
  ).pipe(
    Effect.map((reads) => [
      ...new Map(reads.flat().map((item) => [item.product.productRef.resourceId, item])).values(),
    ]),
  );

/** Pricing's and Inventory's governed reads answer at most 100 Variants per page. */
const VARIANT_PAGE = 100;
type RouteContext = Effect.Success<ReturnType<NonNullable<SymmyIngressAdmission['acquireRouteAssertion']>>>['route'];
interface CatalogRef {
  readonly moduleId: string;
  readonly resourceId: string;
  readonly resourceType: string;
  readonly tenantId: string;
}
const variantRefOf = (tenantId: string, variantId: string): CatalogRef => ({
  moduleId: CATALOG_MODULE_ID,
  resourceId: variantId,
  resourceType: 'commerce.catalog.variant',
  tenantId,
});

// Pricing publishes no client for this read in a package the Shell may import; its exact HTTP shape, declared here.
const ExternalPriceSourceScopesApi = HttpApi.make('ExternalPriceSourceScopesApi').add(
  HttpApiGroup.make('externalPriceSourceScopes').add(
    HttpApiEndpoint.post('execute', '/reads/external-price-source-scopes', {
      payload: Schema.Struct({}),
      success: Schema.Struct({
        scopes: Schema.Array(
          Schema.Struct({
            channelId: Schema.Literals(['B2C', 'B2B']),
            currencyCode: Schema.String,
            marketId: CatalogPagePricesRequestSchema.fields.marketId,
            unitId: Schema.String.pipe(Schema.brand('CatalogProductUnitId')),
            unitQuantity: Schema.String,
          }),
        ),
      }),
    }),
  ),
);

/** Selects the route the next owner call is proved with (the admission proves owner calls with the LAST selection). */
const selectRoute = Effect.fn('SymmyMerchandiseCopy.selectRoute')(function* selectRoute(
  admission: SymmyIngressAdmission,
  routeKey: 'adminProducts' | 'inventoryStockBatch' | 'productsBatch',
) {
  if (admission.acquireRouteAssertion === undefined) {
    return yield* Effect.fail(symmyUnavailableProblem);
  }
  const selected = yield* admission.acquireRouteAssertion({ routeKey });
  if (selected.compositionRevision !== admission.compositionRevision) {
    return yield* Effect.fail(symmyUnavailableProblem);
  }
  return selected.route;
});

/**
 * The company's one standing base price key, or undefined (then no price is sent and stored prices stay). This read
 * and the two below are proved with the products route (adminProducts) the caller selected.
 */
const readPriceKey = Effect.fn('SymmyMerchandiseCopy.priceKey')(function* priceKey(
  admission: SymmyIngressAdmission,
  legalEntityId: string,
) {
  const assertion = yield* acquireSymmyReadAssertion(admission, 'pricing', legalEntityId);
  const client = yield* makeGovernedEffectBffClient(
    {
      api: ExternalPriceSourceScopesApi,
      credential: Redacted.make(`Bearer ${Redacted.value(assertion.assertion)}`),
      defaultApiPrefix: '/pricing-api',
      requestCorrelation: yield* newRequestIdentifier(admission),
    },
    {
      baseUrl: assertion.apiBaseUrl,
      compositionRevision: assertion.compositionRevision,
      transformClient: withWholeReply,
    },
  );
  const { scopes } = yield* client.externalPriceSourceScopes.execute({ payload: {} });
  return scopes.length === 1 ? (scopes[0] ?? null) : null;
});

/**
 * The net price in haléře of each Variant Pricing priced in the currency, by Catalog Variant id: exact, never rounded.
 * A price with more than two decimals (`0.364`) is null, one the shop cannot take (PRICE_PRECISION); a Variant
 * without a price in the currency is absent.
 */
export const symmyNetPricesOf = (
  found: readonly { readonly amount: string; readonly currencyCode: string; readonly variantId: string }[],
  currencyCode: string,
): ReadonlyMap<string, number | null> =>
  new Map(
    found.flatMap((price) =>
      price.currencyCode === currencyCode ? [[price.variantId, exactHundredthsOf(price.amount) ?? null] as const] : [],
    ),
  );

/**
 * What Pricing says of the no-group price of each Variant of one page, by Catalog Variant id. A Variant is removed only
 * when Pricing proved that this very price key had a price that ended: one without any price under the key, because it
 * never had one or because the company's key changed, states nothing and is reported as unpriced. `unproven` holds those
 * Pricing could not answer for: their price is read again.
 */
const readPricePage = Effect.fn('SymmyMerchandiseCopy.pricePage')(function* pricePage(
  admission: SymmyIngressAdmission,
  legalEntityId: string,
  key: NonNullable<Effect.Success<ReturnType<typeof readPriceKey>>>,
  items: readonly { readonly productRef: CatalogRef; readonly variantRef: CatalogRef }[],
) {
  const payload = yield* Schema.decodeUnknownEffect(CatalogPagePricesRequestSchema)({
    baseStates: true,
    channelId: key.channelId,
    currencyCode: key.currencyCode,
    items: items.map(({ productRef, variantRef }) => ({
      catalogSelection: { productRef, variantRef },
      unitBasis: {
        quantity: key.unitQuantity,
        unitRef: {
          moduleId: CATALOG_MODULE_ID,
          resourceId: key.unitId,
          resourceType: 'commerce.catalog.product-unit',
          tenantId: productRef.tenantId,
        },
      },
    })),
    marketId: key.marketId,
  });
  const assertion = yield* acquireSymmyReadAssertion(admission, 'pricing', legalEntityId);
  const client = yield* makeGovernedEffectBffClient(
    {
      api: CatalogPagePricesApi,
      credential: Redacted.make(`Bearer ${Redacted.value(assertion.assertion)}`),
      defaultApiPrefix: '/pricing-api',
      requestCorrelation: yield* newRequestIdentifier(admission),
    },
    {
      baseUrl: assertion.apiBaseUrl,
      compositionRevision: assertion.compositionRevision,
      transformClient: withWholeReply,
    },
  );
  const answer = yield* client.catalogPagePrices.execute({ payload });
  if (!Predicate.isTagged(answer, 'CATALOG_PAGE_PRICED')) {
    yield* Console.error(`${LOG} catalog-page-prices answered ${answer._tag}`);
    return yield* Effect.fail(symmyUnavailableProblem);
  }
  const found = answer.prices.flatMap((price) =>
    Predicate.isTagged(price, 'PRICE_FOUND')
      ? [
          {
            ...price.priceRevision.monetaryAmount,
            priceId: price.priceRef.resourceId,
            revision: price.priceRevision.revision,
            variantId: price.catalogSelection.variantRef.resourceId,
          },
        ]
      : [],
  );
  const figures = new Map<string, SymmyVariantFigures>();
  const add = (variantId: string, stated: SymmyVariantFigures) =>
    figures.set(variantId, { ...figures.get(variantId), ...stated });
  const observedAt = answer.effectiveAt;
  const priceKey = [key.marketId, key.channelId, key.currencyCode, key.unitId, key.unitQuantity].join('|');
  for (const { ended, nextChangeAt, variantId } of answer.baseStates ?? []) {
    if (nextChangeAt !== undefined) {
      add(variantId, { nextPriceChangeAt: nextChangeAt });
    }
    if (ended !== undefined) {
      add(variantId, { priceRemoved: true, priceSource: { ...ended, observedAt, priceKey } });
    }
  }
  const netPrices = symmyNetPricesOf(found, key.currencyCode);
  for (const { priceId, revision, variantId } of found) {
    const priceNetMinor = netPrices.get(variantId);
    if (priceNetMinor !== undefined) {
      add(variantId, { priceNetMinor, priceSource: { observedAt, priceId, priceKey, revision } });
    }
  }
  const unproven = answer.prices.flatMap((price) =>
    Predicate.isTagged(price, 'PRICING_INDETERMINATE') ? [price.catalogSelection.variantRef.resourceId] : [],
  );
  return { figures, unproven: new Set(unproven) };
});

type PricePage = Effect.Success<ReturnType<typeof readPricePage>>;
const NO_PRICES: PricePage = { figures: new Map(), unproven: new Set() };

/** Each position has its own observation clock. A read, job poll or Catalog edit advances none of them. */
export const symmyStockObservations = (positions: readonly CatalogVariantStockPosition[]) => {
  const observations: Record<string, string> = {};
  for (const { onHand, positionRef } of positions) {
    const at = Match.value(onHand).pipe(
      Match.tag('SOURCE_REPORTED', ({ sourceObservedAt }) => sourceObservedAt),
      Match.tag('OWNER_RECORDED', ({ observedAt }) => observedAt),
      Match.tag('NOT_ESTABLISHED', () => null),
      Match.exhaustive,
    );
    if (at !== null) {
      observations[positionRef.resourceId] = at;
    }
  }
  return observations;
};

/** Inventory's current exact on-hand of each Variant of one page, by Catalog Variant id (absent: not known). */
const readOnHandPage = Effect.fn('SymmyMerchandiseCopy.onHandPage')(function* onHandPage(
  admission: SymmyIngressAdmission,
  legalEntityId: string,
  source: NonNullable<RouteContext['inventorySource']>,
  variantRefs: readonly CatalogRef[],
) {
  const assertion = yield* acquireSymmyReadAssertion(admission, 'inventory', legalEntityId);
  const client = yield* makeGovernedEffectBffClient(
    {
      api: CatalogVariantOnHandPageApi,
      credential: Redacted.make(`Bearer ${Redacted.value(assertion.assertion)}`),
      defaultApiPrefix: '/inventory-api',
      requestCorrelation: yield* newRequestIdentifier(admission),
    },
    {
      baseUrl: assertion.apiBaseUrl,
      compositionRevision: assertion.compositionRevision,
      transformClient: withWholeReply,
    },
  );
  const payload = yield* Schema.decodeUnknownEffect(CatalogVariantOnHandPageRequestSchema)({
    customerConfigurationId: source.customerConfigurationId,
    variantRefs,
  });
  const answer = yield* client.catalogVariantOnHandPage.execute({ payload });
  const units = new Map([
    [source.unitRef.resourceId, 'ks'] as const,
    ...(source.additionalUnits ?? []).map((unit) => [unit.unitRef.resourceId, unit.code] as const),
  ]);
  const onHand = new Map<string, SymmyVariantFigures>();
  for (const item of answer.items) {
    if (item.outcome === 'ON_HAND') {
      const stockUnit = units.get(item.total.unitRef.resourceId);
      if (stockUnit === undefined || item.total.unitRef.tenantId !== source.policyRef.tenantId) {
        continue;
      }
      onHand.set(item.variantRef.resourceId, {
        stockObservations: symmyStockObservations(item.positions),
        stockOnHand: item.total.amount,
        stockUnit,
        unit: stockUnit,
      });
    }
  }
  return onHand;
});

/**
 * The sales terms the ERP stated for each Variant of one page (`products/batch` `packaging`), as the Symmy integration
 * keeps them, by Catalog Variant id: absent for a Variant it stated none for.
 */
const readSalesTermsPage = Effect.fn('SymmyMerchandiseCopy.salesTermsPage')(function* salesTermsPage(
  admission: SymmyIngressAdmission,
  legalEntityId: string,
  variantIds: readonly string[],
) {
  const assertion = yield* acquireSymmyReadAssertion(admission, INTEGRATION_AUDIENCE, legalEntityId);
  const payload = yield* Schema.decodeUnknownEffect(SymmyVariantSalesTermsRequestSchema)({ variantIds });
  const client = yield* makeGovernedEffectBffClient(
    {
      api: SymmyVariantSalesTermsApi,
      credential: Redacted.make(`Bearer ${Redacted.value(assertion.assertion)}`),
      defaultApiPrefix: '/symmy-integration-api',
      requestCorrelation: yield* newRequestIdentifier(admission),
    },
    {
      baseUrl: assertion.apiBaseUrl,
      compositionRevision: assertion.compositionRevision,
      transformClient: withWholeReply,
    },
  );
  const answer = yield* client.symmyVariantSalesTerms.execute({ payload });
  const terms = new Map<string, SymmyVariantFigures>();
  for (const { salesTerms, statedAt, variantId } of answer.items) {
    terms.set(variantId, { ...salesTerms, termsStatedAt: DateTime.formatIso(statedAt) });
  }
  return terms;
});

const describe = (cause: Cause.Cause<unknown>) => Cause.pretty(cause).slice(0, 400);

/** An owner's refusal with its status and body (the refusal code), which an undeclared-status decode error drops. */
const describeRefusal = <Failure>(error: Failure) => {
  const cause = Cause.fail(error);
  const response = HttpClientError.isHttpClientError(error) ? error.response : undefined;
  return response === undefined
    ? cause.pipe(describe, Effect.succeed)
    : response.text.pipe(
        Effect.map((body) => `${String(response.status)} ${body.slice(0, 600)} (${describe(cause).slice(0, 200)})`),
        Effect.orElseSucceed(() => describe(cause)),
      );
};

/**
 * Logs why an owner call did not answer and goes on with `instead`. A defect counts too: Effect's HTTP client dies on
 * some undeclared answers (a gateway's own 502 or 503), and one of those must not end the whole run.
 */
const orLogged = <const Instead>(message: string, instead: Instead) => {
  const log = (text: string) => Console.error(`${LOG} ${message}: ${text}`).pipe(Effect.as(instead));
  return <A, E, R>(call: Effect.Effect<A, E, R>) =>
    call.pipe(
      Effect.matchEffect({
        onFailure: (error) => describeRefusal(error).pipe(Effect.flatMap(log)),
        onSuccess: Effect.succeed,
      }),
      Effect.exit,
      Effect.flatMap((exit) => (Exit.isSuccess(exit) ? Effect.succeed(exit.value) : exit.cause.pipe(describe, log))),
    );
};

/** Every Variant of the products, as Pricing and Inventory are asked for it. */
const variantRefsOf = (products: SourceProducts) =>
  products.flatMap((item) =>
    item.variantSources.map((variant) => ({
      productId: item.product.productRef.resourceId,
      productRef: item.product.productRef,
      variantRef: variantRefOf(item.product.productRef.tenantId, variant.variantId),
    })),
  );

/** When the first price of the product's Variants changes by itself, as Pricing has it scheduled. */
const nextPriceChangeOf = (item: SourceProduct, figures: ReadonlyMap<string, SymmyVariantFigures>) =>
  item.variantSources.flatMap(({ variantId }) => figures.get(variantId)?.nextPriceChangeAt ?? []).toSorted()[0];

/**
 * The current price, on-hand and ERP sales terms of every Variant of the products, read page by page (a page's three
 * reads at once). A product whose price page failed is left out of the answer (`skipped`): it is not copied in this
 * run rather than sent without a price, and stays recorded as failed. Without a price key every product is copied without a price (the upsert keeps
 * stored prices); without an Inventory source, or when an on-hand page fails, its Variants' stock stays untouched;
 * when a sales terms page fails, its Variants' order rules stay as the shop has them, and the shop creates no product. A product any of whose pages
 * failed is `incomplete`: it is copied again.
 */
const readVariantFigures = Effect.fn('SymmyMerchandiseCopy.figures')(function* collectFigures(
  admission: SymmyIngressAdmission,
  legalEntityId: string,
  products: SourceProducts,
  key: Effect.Success<ReturnType<typeof readPriceKey>>,
  source: NonNullable<RouteContext['inventorySource']> | null,
) {
  const refs = variantRefsOf(products);
  const figures = new Map<string, SymmyVariantFigures>();
  const incomplete = new Set<string>();
  const skipped = new Set<string>();
  const pages = yield* Effect.forEach(
    EffectArray.chunksOf(refs, VARIANT_PAGE),
    Effect.fn('SymmyMerchandiseCopy.figuresPage')(function* figuresPage(page) {
      const [prices, onHand, terms] = yield* Effect.all(
        [
          key === null
            ? Effect.succeed(NO_PRICES)
            : readPricePage(admission, legalEntityId, key, page).pipe(
                orLogged(`prices unreadable, ${String(page.length)} variants skipped`, null),
              ),
          source === null
            ? Effect.succeed(new Map<string, SymmyVariantFigures>())
            : readOnHandPage(
                admission,
                legalEntityId,
                source,
                page.map(({ variantRef }) => variantRef),
              ).pipe(orLogged('on-hand unreadable, stock kept', null)),
          readSalesTermsPage(
            admission,
            legalEntityId,
            page.map(({ variantRef }) => variantRef.resourceId),
          ).pipe(orLogged('sales terms unreadable, order rules kept', null)),
        ],
        { concurrency: 3 },
      );
      for (const { productId } of prices === null ? page : []) {
        skipped.add(productId);
      }
      for (const { productId } of prices === null || onHand === null || terms === null ? page : []) {
        incomplete.add(productId);
      }
      const { figures: stated, unproven } = prices ?? NO_PRICES;
      for (const { productId, variantRef } of page) {
        if (unproven.has(variantRef.resourceId)) {
          skipped.add(productId);
          incomplete.add(productId);
        }
      }
      for (const [variantId, price] of stated) {
        figures.set(variantId, { ...figures.get(variantId), ...price });
      }
      for (const [variantId, stock] of onHand ?? []) {
        figures.set(variantId, { ...figures.get(variantId), ...stock });
      }
      for (const [variantId, term] of terms ?? []) {
        figures.set(variantId, { ...figures.get(variantId), ...term });
      }
      for (const { variantRef } of terms === null ? page : []) {
        figures.set(variantRef.resourceId, { ...figures.get(variantRef.resourceId), termsUnread: true });
      }
      return onHand !== null;
    }),
    { concurrency: 1 },
  );
  return { figures, incomplete, priced: key !== null, skipped, stocked: source !== null && pages.every(Boolean) };
});

/**
 * The Inventory configuration of the company's Symmy stock: on the products import route (the same configuration as the
 * stock route's), else on the products read route, else on the stock route (selected for it).
 */
const readInventorySource = Effect.fn('SymmyMerchandiseCopy.inventorySource')(function* inventorySource(
  admission: SymmyIngressAdmission,
  write: RouteContext,
  read: RouteContext,
) {
  const enrolled = write.inventorySource ?? read.inventorySource;
  if (enrolled !== undefined) {
    return enrolled;
  }
  const source = yield* selectRoute(admission, 'inventoryStockBatch').pipe(
    Effect.map((route: RouteContext) => route.inventorySource ?? null),
    Effect.catch((error) =>
      Console.error(`${LOG} Inventory route unavailable: ${describe(Cause.fail(error))}`).pipe(Effect.as(null)),
    ),
  );
  // The reads after this one are proved with the products route again.
  yield* selectRoute(admission, 'adminProducts');
  return source;
});

/**
 * What Merchandise says of a request that is over: it answers the same one no more, or always with the same refusal. The
 * next copy sends a new one. After any other failure the request may still wait or have been taken: it is repeated.
 */
const REQUEST_ENDED: ReadonlySet<unknown> = new Set([
  'action_already_committed',
  'action_approval_required',
  'action_permission_denied',
  'action_policy_denied',
  'action_request_hash_conflict',
]);
const endsItsRequest = (error: Effect.Error<ReturnType<typeof upsert>>): boolean =>
  (Predicate.hasProperty(error, 'code') && REQUEST_ENDED.has(error.code)) ||
  // A commit Core could not confirm: only a new request reaches the shop again, and it changes nothing twice.
  (Predicate.hasProperty(error, 'resolution') && error.resolution === 'RESOLVE_COMMIT');

/** What Merchandise answers when it read a write and this very write is what it cannot take. */
const PRODUCT_REFUSAL_STATUSES: ReadonlySet<unknown> = new Set([400, 409, 413, 422, 500]);

/**
 * Whether a failed write says something about its product: a command its own contract refuses, or Merchandise's answer
 * to it. Refused credentials, another release or an owner out of reach fail every product alike and say nothing.
 */
const failsForItsProduct = (error: Effect.Error<ReturnType<typeof upsert>>): boolean => {
  if (Schema.isSchemaError(error)) {
    return true;
  }
  const answer = HttpClientError.isHttpClientError(error) ? error.response : error;
  return Predicate.hasProperty(answer, 'status') && PRODUCT_REFUSAL_STATUSES.has(answer.status);
};

type CopyScope = SymmySourceReadScope & { readonly legalEntityId: string };

/** Sends one import to Merchandise, proved anew. `kind` and the attempt make its key, with the company. */
const sendImport = Effect.fn('SymmyMerchandiseCopy.sendImport')(function* sendImport(
  scope: CopyScope,
  admission: SymmyIngressAdmission,
  command: typeof ImportSourceCatalogPayloadSchema.Encoded.command,
  kind: 'merchandise-copy-group-v1' | 'merchandise-copy-v2',
  { digest: sourceRequestDigest, id: attemptId }: Pick<SymmyCopyAttempt, 'digest' | 'id'>,
) {
  if (admission.acquireOwnerAssertion === undefined) {
    return yield* Effect.fail(symmyUnavailableProblem);
  }
  const payload = yield* Schema.decodeUnknownEffect(ImportSourceCatalogPayloadSchema)({
    command,
    expectedRevision: 0,
    sourceRequestDigest,
  });
  const assertion = yield* admission.acquireOwnerAssertion({
    audience: 'merchandise',
    legalEntityId: scope.legalEntityId,
  });
  if (assertion.compositionRevision !== admission.compositionRevision) {
    return yield* Effect.fail(symmyUnavailableProblem);
  }
  const baseUrl = yield* resolveSymmyOwnerReleaseBase(assertion.apiBaseUrl, 'merchandise');
  // One key per copy run and command (or group of them): a retry inside the run is the owner's replay, while a later run always reaches
  // the upsert (which answers UNCHANGED without writing), so a return to an earlier value (A → B → A) is applied. Only
  // a write the owner keeps waiting is repeated under its own key.
  const idempotencyInput = yield* Schema.encodeEffect(Schema.String.pipe(Schema.Array, Schema.fromJsonString))([
    yield* symmyDemoCatalogScopeIdentity(scope),
    kind,
    attemptId,
    sourceRequestDigest,
  ]).pipe(Effect.catchTag('SchemaError', () => Effect.fail(symmyUnavailableProblem)));
  const idempotencyKey = yield* symmyDemoCatalogDigest(idempotencyInput);
  // The owner's client hands its options to the transport as they are, with what this copy adds to it.
  const options = {
    baseUrl,
    compositionRevision: assertion.compositionRevision,
    idempotencyKey,
    transformClient: withWholeReply,
  };
  return yield* executeImportSourceCatalogWithAuthorization(
    payload,
    `Bearer ${Redacted.value(assertion.assertion)}`,
    yield* newRequestIdentifier(admission),
    options,
  );
});

type ImportAnswer = Effect.Success<ReturnType<typeof sendImport>>;
type SourceUpserted = NonNullable<Extract<ImportAnswer, { readonly sourceUpsert?: unknown }>['sourceUpsert']>;
/** What the shop did with one product. */
const upsertedOf = (answer: SourceUpserted) => ({
  notApplied: answer.notApplied ?? [],
  outcome: answer.outcome,
  priceEndsUnknown: answer.priceEndsUnknown ?? 0,
  reason: answer.reason,
  // An answer without it, as one an older release gave, shows no stock.
  stockTaken: answer.stockTaken ?? [],
});
/** A product the shop said nothing of, or that nothing was saved of. */
const withoutAnswer = <const Outcome extends 'FAILED' | 'WAITS'>(outcome: Outcome) =>
  ({ notApplied: [], outcome, priceEndsUnknown: 0, reason: null, stockTaken: [] }) as const;

const upsert = Effect.fn('SymmyMerchandiseCopy.upsert')(function* upsertOne(
  scope: CopyScope,
  admission: SymmyIngressAdmission,
  command: UpsertCommand,
  attempt: SymmyCopyAttempt,
) {
  const result = yield* sendImport(scope, admission, command, 'merchandise-copy-v2', attempt);
  const answer = 'sourceUpsert' in result ? result.sourceUpsert : undefined;
  // Without a word of what was done with the product (a proposal waits for a person), the shop did not take it.
  return answer === undefined ? withoutAnswer('WAITS') : upsertedOf(answer);
});

/**
 * Several products in one write of the shop: what it did with each, in their order, or null without one answer for
 * every product. Its key names this run and every write in it; a product that has to be sent again is sent alone.
 */
const upsertGroup = Effect.fn('SymmyMerchandiseCopy.upsertGroup')(function* upsertGroup(
  scope: CopyScope,
  admission: SymmyIngressAdmission,
  products: EffectArray.NonEmptyReadonlyArray<UpsertCommand>,
  attempts: readonly SymmyCopyAttempt[],
  runId: string,
) {
  const result = yield* sendImport(
    scope,
    admission,
    { _tag: 'UpsertSourceProducts', products },
    'merchandise-copy-group-v1',
    { digest: computeCanonicalValueHash(attempts.map(({ digest }) => digest)), id: runId },
  );
  const answers = 'sourceUpserts' in result ? (result.sourceUpserts ?? []) : [];
  return answers.length === products.length &&
    products.every(({ sourceRecordId }, index) => answers[index]?.sourceRecordId === sourceRecordId.trim())
    ? answers
    : null;
});

/** What proves a copy's calls: a Symmy request's admission and its services. */
interface Credentials {
  readonly admission: SymmyIngressAdmission;
  /** The services of the request (the owner relay's fetch among them). */
  readonly context: Context.Context<never>;
}

/** What the Symmy integration last answered about the products of a company the shop does not hold yet. */
interface Ledger {
  /** What the last answer says of its own time, on the database's clock. */
  asOf: (typeof RecordSymmyCopiesPayloadSchema.Type)['readAt'];
  /** When an owner last committed something of the company (epoch ms): the record of it can still be on its way. */
  changedAt: number;
  /** When products no change is known of may be checked again (epoch ms). */
  checkAt: number;
  /** The price counts of the last answer, and when they were last logged (epoch ms). */
  counted: string;
  countedAt: number;
  /** How many products a copy of every product recorded so far. */
  listed: number;
  /** The records that asked for it when it began: one that came later asks for another whole one. */
  listing: CopyRecord['copyIds'];
  /** When it is asked next, and when it was asked last (epoch ms). */
  lookAt: number;
  readAt: number;
  /** How many times in a row it could not be read. */
  unread: number;
}

/**
 * What the copies of one products route hold: one integration in one company. Two integrations of a company hold
 * different products, so neither reads, copies or settles the other's. It stays for as long as the process runs.
 * What is due is recorded by the integration, none of it waits here.
 */
interface Company {
  /** The newest request that named products of the company. */
  credentials: Credentials;
  /** How many runs in a row failed as a whole; the next one starts at `retryAt` (epoch ms), or with new credentials. */
  failures: number;
  /** "tenant|legal entity|products route". */
  readonly key: string;
  readonly ledger: Ledger;
  readonly legalEntityId: string;
  retryAt: number;
  readonly routeId: string;
  readonly tenantId: string;
  /** The names of products runs that failed as a whole sent in vain: the next run takes the others first. */
  readonly untaken: Set<string>;
}

interface CopyProcessState {
  readonly companies: Map<string, Company>;
  following: boolean;
  readonly recovered: Set<string>;
  /** `wake` is opened when an import was accepted, an owner committed or a company's credentials are renewed. */
  readonly targeted: { running: boolean; readonly wake: Latch.Latch };
}
export const makeSymmyCopyProcess = (): Ref.Ref<CopyProcessState> =>
  Ref.makeUnsafe<CopyProcessState>({
    companies: new Map(),
    following: false,
    recovered: new Set(),
    targeted: { running: false, wake: Latch.makeUnsafe() },
  });
export const SymmyCopyProcess = Context.Reference<Ref.Ref<CopyProcessState>>(
  '@app/shell-super-app/symmy/merchandise-copy/process',
  { defaultValue: makeSymmyCopyProcess },
);
const copyProcessState = SymmyCopyProcess.pipe(Effect.flatMap(Ref.get));
const logCopyExit = (message: string) => (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isFailure(exit) ? Console.error(`${LOG} ${message}: ${describe(exit.cause)}`) : Effect.void;

/** The products import route enrolls the merchandise import (the copy's writes). */
const enrolledForImport = (route: RouteContext): boolean =>
  route.allowedOwnerOperations.some(
    (operation) =>
      operation.moduleId === importOperation.moduleId &&
      operation.entrypointKey === importOperation.entrypointKey &&
      operation.schemaVersion === importOperation.schemaVersion,
  );

/**
 * What one copy writes, read from the owners: the products named by one of the codes and the current figures of their
 * Variants. Null when the route is not enrolled for the merchandise import or has no company.
 */
const readCopyPlan = Effect.fn('SymmyMerchandiseCopy.read')(function* readPlan(
  admission: SymmyIngressAdmission,
  only: Selection,
) {
  // The admission proves owner calls with the route selected last: productsBatch (enrollment), then adminProducts for
  // every read (Catalog's products and Pricing's price key at once, then each page's prices and on-hand at once).
  const write = yield* selectRoute(admission, 'productsBatch');
  const { legalEntityId } = write;
  if (legalEntityId === undefined || !enrolledForImport(write)) {
    return null;
  }
  const read = yield* selectRoute(admission, 'adminProducts');
  if (read.tenantId !== write.tenantId) {
    return yield* Effect.fail(symmyUnavailableProblem);
  }
  const source = yield* readInventorySource(admission, write, read);
  const [products, key] = yield* Effect.all(
    [
      readNamedSourceProducts(read, admission, only),
      readPriceKey(admission, legalEntityId).pipe(orLogged('price key unreadable, no prices sent', 'unread')),
    ],
    { concurrency: 2 },
  );
  const figures = yield* readVariantFigures(admission, legalEntityId, products, key === 'unread' ? null : key, source);
  const unpriced =
    key === 'unread' ? new Set(products.map((item) => item.product.productRef.resourceId)) : figures.skipped;
  const incomplete = key === 'unread' ? unpriced : figures.incomplete;
  return { ...figures, incomplete, legalEntityId, products, tenantId: write.tenantId, unpriced };
});

const codesOfRecord = (recordId: string): readonly string[] =>
  isDigestRecordId(recordId)
    ? [recordId]
    : SOURCE_RECORD_PREFIXES.flatMap((prefix) =>
        recordId.startsWith(prefix) && recordId.length > prefix.length ? [recordId.slice(prefix.length)] : [],
      );

/**
 * Every source code that names the product: the source values of its record and of its Variants' records, and a record
 * id that is no value but a digest.
 */
const codesNaming = (item: SourceProduct): readonly string[] => [
  ...new Set(
    [item.source_record_id, ...item.variantSources.map((variant) => variant.source_record_id)].flatMap(codesOfRecord),
  ),
];

/**
 * The codes of the variants whose stock the shop said it holds as the command states it: stock is settled only for them.
 * A code of the product stands for all its variants.
 */
const stockCodesOf = (item: SourceProduct, taken: ReadonlySet<string>) => {
  const missing = item.variantSources.filter(({ variantId }) => !taken.has(variantId));
  const unknown = new Set(
    [...(missing.length === 0 ? [] : [item.source_record_id]), ...missing.map((each) => each.source_record_id)].flatMap(
      codesOfRecord,
    ),
  );
  return codesNaming(item).filter((code) => !unknown.has(code));
};

/**
 * Merchandise writes of a targeted run in flight at once. Merchandise applies a company's writes one after another, so
 * this overlaps only the proof and transport of each, within half of its request pool.
 */
const TARGETED_WRITES = 4;
/**
 * So many products in a row the shop has to take one by one before a run sends it several in one write: until then
 * nothing shows that it answers, and applies what it is sent itself.
 */
const PROVEN_WRITES = 12;
/**
 * So many writes in a row without a word about their product show that the shop answers nobody now: the run ends, and
 * the products it did not come to stay due.
 */
const UNANSWERED_WRITES = 4;

// An unknown price still allows a stock update. Null means excess precision: the row keeps its last good price.
const unpricedCode = (code: string, command: UpsertCommand | undefined) => {
  if (command === undefined) {
    return code;
  }
  if (command.variants.some((variant) => variant.priceNetMinor === null)) {
    return `${code}:PRICE_PRECISION`;
  }
  return command.variants.some((variant) => variant.priceNetMinor === undefined) ? code : undefined;
};

/** A product as the records of what is due name it: by its Catalog id once a copy read it, else by its source codes. */
interface ProductName {
  readonly codes: readonly string[];
  readonly productId: string;
}

/** What a run left of one product: whether the shop holds what the owners held when the run read them. */
interface ProductCopy extends ProductName {
  /** The differing variants by reason. */
  readonly differences?: NonNullable<CopyRecord['differences']>;
  /** The shop is done with the write; without it the same one is sent again. */
  readonly endsWrite?: true;
  /** When a price of the product changes next by itself: the product is due again then. */
  readonly nextPriceChangeAt?: NonNullable<CatalogPageBaseState['nextChangeAt']>;
  readonly outcome: 'COPIED' | 'DIFFERS' | 'FAILED';
  readonly reason?: string;
  /** The write the run sent of the product, whatever came back: the report counts only while that write stands. */
  readonly sentIds?: NonNullable<CopyRecord['sentIds']>;
  /** The codes whose stock the shop took. */
  readonly stockCodes?: readonly string[];
  /** The variants whose price the shop may not show as Pricing holds it. */
  readonly variants: number;
}

/** The command with when Pricing said each of its prices as `timeOf` has it; a price it has no time of keeps its own. */
const observedAs = (
  command: UpsertCommand,
  timeOf: (variantId: string) => PriceSource['observedAt'] | undefined,
): UpsertCommand => ({
  ...command,
  variants: command.variants.map((variant) =>
    variant.priceSource === undefined
      ? variant
      : {
          ...variant,
          priceSource: {
            ...variant.priceSource,
            observedAt: timeOf(variant.catalogVariantId) ?? variant.priceSource.observedAt,
          },
        },
  ),
});

/**
 * The new write of the command. Every read of an unchanged price has a later time, so what the command says is compared
 * without those times. While it says what the unanswered one does that one is sent again, times included: the same key
 * and the same content, which Merchandise answers with what it did with the first.
 */
const attemptOf = (command: UpsertCommand, runId: string): SymmyCopyAttempt => ({
  digest: computeCanonicalValueHash(observedAs(command, () => '')),
  id: runId,
  observedAt: Object.fromEntries(
    command.variants.flatMap(({ catalogVariantId, priceSource }) =>
      priceSource === undefined ? [] : [[catalogVariantId, priceSource.observedAt] as const],
    ),
  ),
});

type Upserted = Effect.Success<ReturnType<typeof upsert>> | ReturnType<typeof withoutAnswer<'FAILED'>>;
/** A write of one product that is ready to go: what is reported of it with and without the shop's answer. */
interface ReadyWrite {
  readonly answered: Omit<ProductCopy, 'outcome' | 'variants'>;
  readonly attempt: SymmyCopyAttempt;
  readonly command: UpsertCommand;
  readonly item: SourceProduct;
  readonly reported: Omit<ProductCopy, 'outcome' | 'variants'>;
}
/** The product whose shop row a command writes: a group writes each row once. */
const rootOf = ({ catalogProductId, sourceContinuation }: UpsertCommand) =>
  sourceContinuation?.rootProductId ?? catalogProductId;
/**
 * A refusal of figures the shop knows newer ones of, or of ones this run could not read whole, is no word on the product
 * as it is now.
 */
const refusalOf = ({ notApplied, reason }: Pick<Upserted, 'notApplied' | 'reason'>, unread: boolean) => {
  if (notApplied.length > 0) {
    return { outcome: 'FAILED', reason: 'OUTDATED' } as const;
  }
  return unread && reason === 'SOURCE_FIGURES_INCOMPLETE'
    ? ({ outcome: 'FAILED', reason: 'UNREADABLE' } as const)
    : ({ outcome: 'DIFFERS', reason: reason ?? 'unknown' } as const);
};

/**
 * What a product is after the shop answered its command. The shop can still hold no price or not the one Pricing holds,
 * each variant for its own reason. What it left out because it knows something newer says nothing of what it holds: the
 * owners are read again, and no record of the product is settled.
 */
const pricedCopy = (
  product: Omit<ProductCopy, 'outcome' | 'variants'>,
  command: UpsertCommand,
  { notApplied, priceEndsUnknown }: Pick<Upserted, 'notApplied' | 'priceEndsUnknown'>,
): ProductCopy => {
  // Without a price there is none to be newer than: that the variant has none is what is reported.
  const unpriced = new Set(
    command.variants.flatMap(({ catalogVariantId, priceNetMinor, priceRemoved }) =>
      priceNetMinor === undefined && priceRemoved !== true ? [catalogVariantId] : [],
    ),
  );
  const outdated = new Set(
    notApplied.flatMap(({ catalogVariantId, figure, reason }) =>
      reason === 'OLDER' || (reason === 'UNDATED' && !(figure === 'PRICE' && unpriced.has(catalogVariantId)))
        ? [catalogVariantId]
        : [],
    ),
  );
  if (outdated.size > 0) {
    return { ...product, outcome: 'FAILED', reason: 'OUTDATED', variants: outdated.size };
  }
  const notStored = new Set(
    notApplied.flatMap(({ catalogVariantId, reason }) =>
      reason === 'NOT_STORED' && command.lifecycle !== 'RETIRED' ? [catalogVariantId] : [],
    ),
  );
  const ended = command.variants.filter(({ priceRemoved }) => priceRemoved === true).length;
  const endUnknown = Math.min(ended, priceEndsUnknown);
  const [first, ...others] = [
    { reason: UNPRICED_REASON, variants: unpriced.size },
    {
      reason: IMPRECISE_REASON,
      variants: command.variants.filter(({ priceNetMinor }) => priceNetMinor === null).length,
    },
    { reason: END_UNKNOWN_REASON, variants: endUnknown },
    { reason: 'PRICE_ENDED', variants: ended - endUnknown },
    { reason: 'NOT_STORED', variants: notStored.size },
  ].filter(({ variants }) => variants > 0);
  return first === undefined
    ? { ...product, outcome: 'COPIED', variants: 0 }
    : {
        ...product,
        differences: [first, ...others],
        outcome: 'DIFFERS',
        variants: [first, ...others].reduce((sum, { variants }) => sum + variants, 0),
      };
};

/**
 * Whether the product is not sent at all: its price could not be read, or a figure of a product that continues another
 * record could not. A partial update can keep known terms of the same record, never inherit them across an ERP handover.
 */
const isWithheld = (
  { product, variantSources }: SourceProduct,
  skipped: ReadonlySet<string>,
  incomplete: ReadonlySet<string>,
): boolean =>
  skipped.has(product.productRef.resourceId) ||
  (incomplete.has(product.productRef.resourceId) && variantSources[0]?.sourceContinuation !== undefined);

/**
 * A write of Merchandise that takes this long is slow (its median is a third of a second); one of several products may
 * take twice as long. So many slow ones in a row show it busy: products that are only checked wait then, and leave their
 * owners to the customers. A single one comes up every few writes while an import runs, and the checks would never end.
 */
const BUSY_WRITE_MS = 2000;
const BUSY_WRITES = 2;
/**
 * What a run that only checks products may ask of Merchandise, whether or not an import runs: so many writes, a repeated
 * one and one of several products alike. Both are read before each write: once so long was written none is begun, and the
 * one under way then is waited for, as long as its transport allows.
 */
const CHECK_WRITES = 20;
const CHECK_WRITING_MS = 20_000;

/**
 * One copy run; `copies` says what it left of each product, and `failedForThemselves` counts the writes that failed for
 * their product and not for the run. It selects its routes as a run of its own: the request whose admission it uses can
 * still be admitting other units. Every call, and so every write, is proved with the route its owner holds then: a
 * retired route or import stops the run's writes. A run that only `checks` products no change is known of writes one at
 * a time and ends once an owner is `busy` or its CHECK_WRITES are made; any run ends when the shop answers nobody (`gaveUp`).
 * `unreached` holds the products it read and did not come to, or that another run has sent since.
 */
const copyProducts = Effect.fn('SymmyMerchandiseCopy.run')(function* copyRun<RecordFailure>(
  admission: SymmyIngressAdmission,
  only: Selection,
  checks: boolean,
  /** The names of the products to send last. */
  last: ReadonlySet<string>,
  /** Keeps writes before the first of them is sent and answers what to send; none of them is sent when that fails. */
  remember: (
    wanted: ReadonlyMap<string, SymmyCopyAttempt>,
  ) => Effect.Effect<ReadonlyMap<string, SentWrite>, RecordFailure>,
) {
  const startedAt = yield* Clock.currentTimeMillis;
  const notEnrolled = {
    answered: false,
    busy: false,
    copies: [],
    failedForThemselves: 0,
    gaveUp: false,
    result: { skipped: 'not_enrolled' },
    unreached: [],
  } as const;
  const plan = yield* readCopyPlan(admission, only);
  if (plan === null) {
    return notEnrolled;
  }
  const { figures, incomplete, legalEntityId, priced, skipped, stocked, tenantId, unpriced } = plan;
  const isLast = (item: SourceProduct) =>
    last.has(item.product.productRef.resourceId) || codesNaming(item).some((code) => last.has(code));
  const products =
    last.size === 0
      ? plan.products
      : [...plan.products.filter((item) => !isLast(item)), ...plan.products.filter(isLast)];
  const readMs = (yield* Clock.currentTimeMillis) - startedAt;
  const runId = yield* newRequestIdentifier(admission);
  const commands = new Map<string, UpsertCommand>();
  for (const item of products) {
    const command = isWithheld(item, skipped, incomplete) ? undefined : symmyUpsertSourceProductCommand(item, figures);
    if (command !== undefined) {
      commands.set(item.product.productRef.resourceId, command);
    }
  }
  const commandFor = (item: SourceProduct | undefined) => commands.get(item?.product.productRef.resourceId ?? '');
  let writes: ReadonlyMap<string, SentWrite> = new Map();
  const keepWrites = Effect.fnUntraced(function* keepWrites(some: readonly SourceProduct[]) {
    const wanted = new Map(
      some.flatMap((item) => {
        const command = commandFor(item);
        return command === undefined ? [] : [[item.product.productRef.resourceId, attemptOf(command, runId)] as const];
      }),
    );
    if (wanted.size > 0) {
      writes = new Map([...writes, ...(yield* remember(wanted))]);
    }
  });
  /** The products before this one have their writes kept: a check keeps only those it can still send. */
  let reserved = checks ? 0 : products.length;
  yield* keepWrites(products.slice(0, reserved));
  // The writes are proved with the products import route, selected now: still enrolled, still the same company.
  const write = yield* selectRoute(admission, 'productsBatch');
  if (write.tenantId !== tenantId || write.legalEntityId !== legalEntityId || !enrolledForImport(write)) {
    return notEnrolled;
  }
  const outcomes = new Map<string, number>([
    ['CREATED', 0],
    ['UPDATED', 0],
    ['UNCHANGED', 0],
    ['REFUSED', 0],
  ]);
  const count = (outcome: string) => outcomes.set(outcome, (outcomes.get(outcome) ?? 0) + 1);
  const pressure = { alone: 0, busy: false, longestMs: 0, slow: 0, writes: 0, writingMs: 0 };
  /** What a write says of the shop: a failed one shows it busy, and so do slow ones in a row. */
  const noteWrite = (isFailed: boolean, ms: number, slowMs: number) => {
    pressure.writes += 1;
    pressure.writingMs += ms;
    pressure.longestMs = Math.max(pressure.longestMs, ms);
    pressure.slow = ms > slowMs ? pressure.slow + 1 : 0;
    pressure.busy ||= isFailed || pressure.slow >= BUSY_WRITES;
  };
  /**
   * Whether the shop said anything of a product, how many it took one by one in a row, and of how many products in a
   * row it has said nothing since.
   */
  const shop = { answered: false, taken: 0, unanswered: 0 };
  const noteAnswer = (isAnswer: boolean, sent = 1) => {
    shop.answered ||= isAnswer;
    shop.unanswered = isAnswer ? 0 : shop.unanswered + sent;
  };
  /** Why the run may begin no other write, or null while it may. */
  const stopReason = () => {
    if (shop.unanswered >= UNANSWERED_WRITES) {
      return 'busy';
    }
    if (!checks) {
      return null;
    }
    if (pressure.slow >= BUSY_WRITES) {
      return 'two_slow';
    }
    if (pressure.busy) {
      return 'busy';
    }
    if (pressure.writes >= CHECK_WRITES) {
      return 'count';
    }
    return pressure.writingMs >= CHECK_WRITING_MS ? 'time' : null;
  };
  const isOver = () => stopReason() !== null;
  const unreached: ProductName[] = [];
  /** What kept the run from a product it read; `done` when nothing did. */
  let stop: 'done' | NonNullable<ReturnType<typeof stopReason>> = 'done';
  /** Leaves the product due as it is when the run may begin no other write. */
  const leavesDue = (named: ProductName) => {
    const reason = stopReason();
    if (reason === null) {
      return false;
    }
    stop = reason;
    unreached.push(named);
    return true;
  };
  let failedForThemselves = 0;
  const refused: string[] = [];
  const identityRefusals: { readonly reason: SourceSkuRefusal; readonly sourceRecordId: string }[] = [];
  const withoutPrice: string[] = [];
  const copied = new Map<string, ProductCopy>();
  const report = (item: SourceProduct, copy: ProductCopy) => {
    copied.set(item.product.productRef.resourceId, copy);
  };
  /** The write of the product, or none: then what is left of it is reported here. */
  const readyWrite = Effect.fnUntraced(function* readyWrite(item: SourceProduct) {
    const { resourceId } = item.product.productRef;
    const named: ProductName = { codes: codesNaming(item), productId: resourceId };
    if (leavesDue(named)) {
      return null;
    }
    const nextPriceChangeAt = nextPriceChangeOf(item, figures);
    const product = nextPriceChangeAt === undefined ? named : { ...named, nextPriceChangeAt };
    const code = symmySourceCode(item.source_record_id);
    const variants = item.variantSources.length;
    const identityRefusal = sourceSkuRefusal(item);
    if (identityRefusal !== undefined) {
      identityRefusals.push({ reason: identityRefusal, sourceRecordId: item.source_record_id });
      refused.push(`${code}:${identityRefusal}`);
      count('REFUSED');
      yield* Console.error(`${LOG} ${item.source_record_id} refused: ${identityRefusal}`);
      report(item, { ...product, outcome: 'DIFFERS', reason: identityRefusal, variants });
      return null;
    }
    if (isWithheld(item, skipped, incomplete)) {
      pressure.busy = true;
      count('SKIPPED');
      report(item, { ...product, outcome: 'FAILED', reason: 'UNREADABLE', variants });
      return null;
    }
    const command = commands.get(resourceId);
    const unpricedName = unpricedCode(code, command);
    if (unpricedName !== undefined) {
      withoutPrice.push(unpricedName);
    }
    if (command === undefined) {
      count('SKIPPED');
      report(item, { ...product, outcome: 'DIFFERS', reason: 'NOT_REPRESENTABLE', variants });
      return null;
    }
    const kept = writes.get(resourceId);
    if (kept === undefined) {
      // Another run sent the product after this one read it: what is due stays due, and the owners are read again.
      unreached.push(named);
      return null;
    }
    const { attempt, sentId } = kept;
    const reported = sentId === undefined ? product : { ...product, sentIds: [sentId] as const };
    const answered = sentId === undefined ? product : { ...reported, endsWrite: true as const };
    return { answered, attempt, command, item, reported } satisfies ReadyWrite;
  });
  /** What the shop's answer, or its silence, leaves of the product. */
  const settle = ({ answered, command, item, reported }: ReadyWrite, result: Upserted, ended: boolean) => {
    const { resourceId } = item.product.productRef;
    const variants = item.variantSources.length;
    count(result.outcome);
    if (result.outcome === 'REFUSED') {
      const refusal = refusalOf(result, incomplete.has(resourceId));
      refused.push(`${symmySourceCode(item.source_record_id)}:${refusal.reason}`);
      report(item, { ...answered, ...refusal, variants });
      return;
    }
    if (result.outcome === 'WAITS' || result.outcome === 'FAILED') {
      report(item, { ...(ended ? answered : reported), outcome: 'FAILED', reason: 'NOT_WRITTEN', variants });
      return;
    }
    const written = { ...answered, stockCodes: stockCodesOf(item, new Set(result.stockTaken)) };
    report(
      item,
      incomplete.has(resourceId)
        ? { ...written, outcome: 'FAILED', reason: 'UNREADABLE', variants: unpriced.has(resourceId) ? variants : 0 }
        : pricedCopy(written, command, result),
    );
  };
  const writeOne = Effect.fn('SymmyMerchandiseCopy.copyOne')(function* writeOne(ready: ReadyWrite) {
    const { attempt, command, item } = ready;
    let ended = false;
    let isAnswer = false;
    const askedAt = yield* Clock.currentTimeMillis;
    const result = yield* upsert(
      { ...write, legalEntityId },
      admission,
      observedAs(command, (variantId) => attempt.observedAt[variantId]),
      attempt,
    ).pipe(
      Effect.tapError((error) =>
        Effect.sync(() => {
          isAnswer = failsForItsProduct(error);
          failedForThemselves += isAnswer ? 1 : 0;
          ended = endsItsRequest(error);
        }),
      ),
      orLogged(`${item.source_record_id} failed`, withoutAnswer('FAILED')),
    );
    noteAnswer(isAnswer || result.outcome !== 'FAILED');
    shop.taken = result.outcome === 'FAILED' || result.outcome === 'WAITS' ? 0 : shop.taken + 1;
    noteWrite(result.outcome === 'FAILED', (yield* Clock.currentTimeMillis) - askedAt, BUSY_WRITE_MS);
    settle(ready, result, ended);
  });
  /**
   * Several products in one write. When the shop refuses the write as a whole, each is sent alone at once, so one
   * product never fails its neighbours; those the run may not write any more stay due, and their kept writes are sent
   * alone by a later run. Such a refusal is of a product and does not show the shop busy. Without an answer for every product none is taken for
   * copied: the shop may hold all of them or none. Their writes are kept, so the next run sends each alone, and the shop
   * compares it with what it holds.
   */
  const writeGroup = Effect.fn('SymmyMerchandiseCopy.copyGroup')(function* writeGroup(
    group: EffectArray.NonEmptyReadonlyArray<ReadyWrite>,
  ) {
    let isAnswer = false;
    const askedAt = yield* Clock.currentTimeMillis;
    const answers = yield* upsertGroup(
      { ...write, legalEntityId },
      admission,
      [group[0].command, ...group.slice(1).map(({ command }) => command)],
      group.map(({ attempt }) => attempt),
      runId,
    ).pipe(
      Effect.tapError((error) =>
        Effect.sync(() => {
          isAnswer = failsForItsProduct(error);
        }),
      ),
      orLogged(`${String(group.length)} products from ${group[0].item.source_record_id} failed together`, 'FAILED'),
    );
    // Every product of a group counts, so a shop that falls silent is sent no more of them than one by one.
    noteAnswer(isAnswer || answers !== 'FAILED', group.length);
    noteWrite(answers === 'FAILED' && !isAnswer, (yield* Clock.currentTimeMillis) - askedAt, 2 * BUSY_WRITE_MS);
    if (answers === 'FAILED' || answers === null) {
      shop.taken = 0;
      if (isAnswer) {
        yield* Effect.forEach(
          group,
          Effect.fnUntraced(function* writeAlone(ready) {
            if (!leavesDue(ready.reported)) {
              pressure.alone += 1;
              yield* writeOne(ready);
            }
          }),
          { concurrency: 1, discard: true },
        );
        return;
      }
      for (const ready of group) {
        settle(ready, withoutAnswer(answers ?? 'WAITS'), false);
      }
      return;
    }
    yield* Effect.forEach(
      group,
      Effect.fnUntraced(function* settleGrouped(ready, index) {
        const answer = answers[index];
        if (answer !== undefined && answer.outcome !== 'FAILED') {
          settle(ready, upsertedOf(answer), false);
          return;
        }
        failedForThemselves += 1;
        yield* Console.error(`${LOG} ${ready.item.source_record_id} failed: ${answer?.message ?? 'no answer'}`);
        settle(ready, withoutAnswer('FAILED'), false);
      }),
      { concurrency: 1, discard: true },
    );
  });
  let position = 0;
  /** A write no run has sent before: a kept one is repeated alone, as the very request it was. */
  const newCommandOf = (item: SourceProduct | undefined) =>
    writes.get(item?.product.productRef.resourceId ?? '')?.attempt.id === runId ? commandFor(item) : undefined;
  /** How many products in a row from there on Merchandise takes in one write, of those with such a command. */
  const togetherFrom = (from: number, commandOf: typeof commandFor): number => {
    const command = commandOf(products[from]);
    if (command === undefined) {
      return 1;
    }
    const roots = new Set([rootOf(command)]);
    let held = command.variants.length;
    let together = 1;
    while (together < SOURCE_UPSERT_GROUP_PRODUCTS) {
      const next = commandOf(products[from + together]);
      held += next?.variants.length ?? 0;
      if (next === undefined || held > SOURCE_UPSERT_GROUP_VARIANTS || roots.has(rootOf(next))) {
        break;
      }
      roots.add(rootOf(next));
      together += 1;
    }
    return together;
  };
  /**
   * How many products the next write takes: one, or as many new ones in a row as Merchandise takes together. A write
   * sent before stays one of one product, and so does every write of a shop that has not shown it takes them.
   */
  const nextTogether = () => (isOver() || shop.taken < PROVEN_WRITES ? 1 : togetherFrom(position, newCommandOf));
  /**
   * Keeps the next writes of a check, no more than the run can still make: of one product each until the shop has shown
   * it takes several. Of a run that is over, none: the rest of its products is only named as not come to.
   */
  const reserveNext = Effect.fnUntraced(function* reserveNext() {
    if (isOver()) {
      reserved = products.length;
      return;
    }
    const isProven = shop.taken >= PROVEN_WRITES;
    let left = Math.min(CHECK_WRITES - pressure.writes, isProven ? CHECK_WRITES : PROVEN_WRITES - shop.taken);
    while (left > 0 && reserved < products.length) {
      left -= commandFor(products[reserved]) === undefined ? 0 : 1;
      reserved += isProven ? togetherFrom(reserved, commandFor) : 1;
    }
    yield* keepWrites(products.slice(position, reserved));
  });
  const copyNext = Effect.fnUntraced(function* copyNext(together: number) {
    const from = position;
    position += together;
    const ready = yield* Effect.forEach(products.slice(from, position), readyWrite, { concurrency: 1 });
    const [head, ...others] = ready.filter(Predicate.isNotNull);
    if (head !== undefined) {
      yield* others.length === 0 ? writeOne(head) : writeGroup([head, ...others]);
    }
  });
  const copyOneByOne = Effect.forEach(
    Array.from({ length: checks ? 1 : TARGETED_WRITES }),
    () =>
      Effect.whileLoop({
        body: () => copyNext(1),
        step: EffectFunction.constVoid,
        while: () => position < reserved && nextTogether() === 1,
      }),
    { concurrency: TARGETED_WRITES, discard: true },
  );
  // A group goes alone, once every single write is answered: never more products are under way than one by one.
  yield* Effect.whileLoop({
    body: () => {
      if (position === reserved) {
        return reserveNext();
      }
      const together = nextTogether();
      return together === 1 ? copyOneByOne : copyNext(together);
    },
    step: EffectFunction.constVoid,
    while: () => position < products.length,
  });
  const ms = (yield* Clock.currentTimeMillis) - startedAt;
  const summary = yield* Schema.encodeEffect(
    Schema.fromJsonString(Schema.Record(Schema.String, Schema.Union([Schema.Number, Schema.Boolean]))),
  )({ ...Object.fromEntries(outcomes), priced, stocked }).pipe(
    Effect.catchTag('SchemaError', () => Effect.fail(symmyUnavailableProblem)),
  );
  yield* Console.log(
    `${LOG} company=${legalEntityId} ${checks ? 'checked' : 'targeted'}=[${[...only.codes, ...only.productIds].slice(0, 20).join(', ')}] products=${String(products.length)}` +
      ` ms=${String(ms)} read=${String(readMs)} ${summary}` +
      ` attempts=${String(pressure.writes)} fallback=${String(pressure.alone)} writeSum=${String(pressure.writingMs)} writeMax=${String(pressure.longestMs)} stop=${stop}` +
      ` refused=[${refused.join(', ')}] withoutPrice=[${withoutPrice.join(', ')}]`,
  );
  const result = { outcomes: Object.fromEntries(outcomes) } as const;
  return {
    answered: shop.answered,
    busy: pressure.busy,
    copies: products.flatMap((item) => copied.get(item.product.productRef.resourceId) ?? []),
    failedForThemselves,
    gaveUp: shop.unanswered >= UNANSWERED_WRITES,
    result: identityRefusals.length === 0 ? result : { ...result, identityRefusals },
    unreached,
  };
}, asSymmyBackgroundRun);

/**
 * Copies the source-correlated Catalog products named by one of the source codes into the demo.merchandise store of the
 * admitted Symmy route's company, with Pricing's current base net price and Inventory's current on-hand of each Variant.
 * A route not enrolled for the merchandise import (or without a company) copies nothing. Answers the count per
 * outcome; one product's failure is logged and the others still run.
 */
export const copySymmyProductsToMerchandise = (admission: SymmyIngressAdmission, only: ReadonlySet<string>) =>
  copyProducts(admission, { codes: only, productIds: new Set() }, false, new Set(), (wanted) =>
    Effect.succeed(new Map([...wanted].map(([productId, attempt]) => [productId, { attempt }]))),
  ).pipe(Effect.map(({ result }) => result));

/**
 * Targeted copies: only the products a Symmy import names, once their owners hold them. The integration records each
 * product with the change itself and answers which are due; a run asks for them first, reads the owners after that, and
 * then records what it left of each. So a change accepted during a run keeps its own record and is copied after it, and
 * a run that ends in an error or a restart leaves its records as they were: they are never given up.
 *
 * One run at a time per process, each over at most RUN_CODES codes of stock and products together (a product of more
 * codes is not cut), the companies in turn. A run is proved with the company's newest request, whose key is verified again on every owner call. A run that
 * fails as a whole (a revoked key, another release, an owner out of reach) runs again after a growing pause, or at once
 * with the next request of the company; a product that fails alone, or misses a figure an owner did not answer, is due
 * again after a pause of its own that grows to an hour, and holds back no other product.
 */
const RUN_CODES = CODES_PER_READ;
/** The most due products and the most due stock a run takes after one that failed as a whole. */
const PROBE_PRODUCTS = 4;
/** 5 s, doubled by each failure in a row, at most 5 minutes. */
const retryPause = (failures: number) => Math.min(300_000, 5000 * 2 ** (failures - 1));
/** Without a commit (its notification can be lost) what is due is asked for this often. */
const IDLE_LOOK_MS = 30_000;
/** While owners commit, what is due is asked for this often: each run then takes what settled meanwhile. */
const BUSY_LOOK_MS = 5000;
/** An effect is recorded as settled this long after its owner's commit at the latest, or the next look finds it. */
const SETTLE_MS = 1000;
/** Unchanged price counts are logged this often, so the log always holds a recent answer. */
const COUNTS_MS = Duration.toMillis(Duration.minutes(10));
const LEDGER_WAIT = '10 seconds';
/** The most due products one answer names. */
const DUE_PAGE = 100;
/** The most copies one call records, the most codes and due records one of them names, and all of a call together. */
const RECORDS = 200;
const RECORD_CODES = 2000;
const RECORD_IDS = 5000;
const CALL_NAMES = 10_000;
/**
 * The record in parts that one call takes each: the last one tells what is left of the product, the others the same. Its
 * write is over only with the last one, or the parts after the first would find it gone.
 */
const recordParts = (copy: CopyRecord): readonly CopyRecord[] => {
  const codes = EffectArray.chunksOf(copy.codes, RECORD_CODES);
  const copyIds = EffectArray.chunksOf(copy.copyIds, RECORD_IDS);
  const { endsWrite, stockCodes, ...rest } = copy;
  const taken = EffectArray.chunksOf(stockCodes ?? [], RECORD_CODES);
  const parts = Math.max(1, codes.length, copyIds.length, taken.length);
  return Array.from({ length: parts }, (_, index) => {
    const named = { ...rest, codes: codes[index] ?? [], copyIds: copyIds[index] ?? [] };
    const part = taken[index] === undefined ? named : { ...named, stockCodes: taken[index] };
    return endsWrite === true && index === parts - 1 ? { ...part, endsWrite } : part;
  });
};
const recordCalls = (copies: readonly CopyRecord[]): readonly (readonly CopyRecord[])[] => {
  const calls: CopyRecord[][] = [];
  let names = 0;
  for (const copy of copies.flatMap(recordParts)) {
    const call = calls.at(-1);
    names += copy.codes.length + copy.copyIds.length;
    if (call === undefined || call.length === RECORDS || names > CALL_NAMES) {
      calls.push([copy]);
      names = copy.codes.length + copy.copyIds.length;
    } else {
      call.push(copy);
    }
  }
  return calls;
};

/** When the company's next run is due (epoch ms). */
const nextRunAt = ({ ledger, retryAt }: Company) => Math.max(ledger.lookAt, retryAt);

/** Proves the company again for every call to its records, outside the request's route selection. */
const ledgerCall = Effect.fn('SymmyMerchandiseCopy.ledgerCall')(function* ledgerCall(
  admission: SymmyIngressAdmission,
  company: Company,
) {
  const route = yield* selectRoute(admission, 'productsBatch');
  if (
    admission.acquireOwnerAssertion === undefined ||
    !enrolledForImport(route) ||
    route.tenantId !== company.tenantId ||
    route.legalEntityId !== company.legalEntityId ||
    route.routeId !== company.routeId
  ) {
    return yield* Effect.fail(symmyUnavailableProblem);
  }
  const assertion = yield* admission.acquireOwnerAssertion({
    audience: INTEGRATION_AUDIENCE,
    legalEntityId: company.legalEntityId,
  });
  const baseUrl = yield* resolveSymmyOwnerReleaseBase(assertion.apiBaseUrl, INTEGRATION_AUDIENCE);
  return {
    credential: `Bearer ${Redacted.value(assertion.assertion)}`,
    options: { baseUrl, compositionRevision: assertion.compositionRevision },
    requestId: yield* newRequestIdentifier(admission),
  };
});

const readLedger = Effect.fn('SymmyMerchandiseCopy.readLedger')(
  function* readLedger(admission: SymmyIngressAdmission, company: Company) {
    const { credential, options, requestId } = yield* ledgerCall(admission, company);
    return yield* executeSymmyCopyRecoveryWithAuthorization({}, credential, requestId, options);
  },
  asSymmyBackgroundRun,
  Effect.timeout(LEDGER_WAIT),
);

const recordCopies = Effect.fn('SymmyMerchandiseCopy.recordCopies')(function* recordCopies(
  admission: SymmyIngressAdmission,
  company: Company,
  copies: readonly CopyRecord[],
) {
  const pages = yield* Effect.forEach(
    recordCalls(copies),
    Effect.fnUntraced(function* recordPage(page) {
      const { credential, options, requestId } = yield* ledgerCall(admission, company);
      const transport = { ...options, idempotencyKey: requestId, transformClient: withWholeReply };
      // Without a whole reply nobody knows whether it was recorded: the run fails, and the next one reads what is due.
      const { sent } = yield* executeRecordSymmyCopiesWithAuthorization(
        { copies: page, readAt: company.ledger.asOf },
        credential,
        requestId,
        transport,
      );
      return sent;
    }),
    { concurrency: 1 },
  );
  return pages.flat();
}, asSymmyBackgroundRun);

/**
 * Whether the shop shows the prices Pricing holds, as the log and the traces always answer it: the variants still due,
 * those whose last copy failed and those the shop holds differently. All are 0 when it does. `unchecked` ones have no
 * known change; a copy of every product has yet to come to them. `unpriced` ones are among the differing: Pricing never
 * held a price of theirs under the company's price key. The shop keeps what it has, so this is a report and not a
 * removal: after a change of the market, unit, channel or currency the prices are still to be entered under the new key.
 * `imprecise` ones have a price of more than two decimals and `endUnknown` ones a price that ended without the shop
 * knowing that it stores that one: both stay on sale at what the shop has, and are reported until Pricing is corrected.
 * `stockFailed` is stock whose copy failed and is tried again; `stockHeld` is stock the shop refused until its source
 * changes (no price, no SKU, a SKU of a product the shop has on its own): nothing of that is tried again meanwhile.
 */
const notePrices = Effect.fn('SymmyMerchandiseCopy.prices')(function* notePrices(
  { key, ledger }: Company,
  {
    differing,
    due,
    endUnknown,
    failed,
    imprecise,
    oldestDueSeconds,
    stockDue,
    stockFailed,
    stockHeld,
    unchecked,
    unfinished,
    unpriced,
  }: SymmyCopyRecoveryResponse['prices'],
  now: number,
) {
  yield* Effect.annotateCurrentSpan({
    differing,
    due,
    endUnknown,
    failed,
    imprecise,
    oldestDueSeconds,
    stockDue,
    stockFailed,
    stockHeld,
    unchecked,
    unfinished,
    unpriced,
  });
  const counted = `due=${String(due)} failed=${String(failed)} differing=${String(differing)} unpriced=${String(unpriced)} imprecise=${String(imprecise)} endUnknown=${String(endUnknown)} stockDue=${String(stockDue)} stockFailed=${String(stockFailed)} stockHeld=${String(stockHeld)}`;
  if (counted !== ledger.counted || now - ledger.countedAt >= COUNTS_MS) {
    ledger.counted = counted;
    ledger.countedAt = now;
    yield* Console.log(
      `${LOG} shop prices of ${key}: ${counted} oldestDueSeconds=${String(oldestDueSeconds)} unchecked=${String(unchecked)} unfinished=${String(unfinished)}`,
    );
    if (unpriced > 0) {
      yield* Console.error(
        `${LOG} configuration of ${key}: ${String(unpriced)} variants never had a price in Pricing under the company's market, unit, channel and currency; the shop was left as it is`,
      );
    }
    if (imprecise > 0) {
      yield* Console.error(
        `${LOG} prices of ${key} to correct: ${String(imprecise)} variants have a price or quantity price of more than two decimals; the shop sells them at the last good price`,
      );
    }
    if (endUnknown > 0) {
      yield* Console.error(
        `${LOG} prices of ${key} to check: a price of ${String(endUnknown)} variants ended in Pricing, and it is not known to be the one the shop sells at; nothing was taken off sale`,
      );
    }
  }
});

type DueProduct = SymmyCopyRecoveryResponse['due'][number];
const isChanged = ({ kind }: DueProduct) => kind === 'CHANGED' || kind === 'STOCK';
interface Due {
  readonly due: readonly DueProduct[];
  /** The records of products their import still works on, to be put off. */
  readonly unfinished: readonly CopyRecord[];
}
const NOTHING_DUE: Due = { due: [], unfinished: [] };
/** The products due now. Never fails: while the records cannot be read, nothing is copied and all of it stays due. */
const readDue = Effect.fn('SymmyMerchandiseCopy.readDue')(function* readDue(company: Company, now: number) {
  const { credentials, ledger } = company;
  if (ledger.lookAt > now) {
    return NOTHING_DUE;
  }
  ledger.readAt = now;
  const exit = yield* readLedger(credentials.admission, company).pipe(Effect.exit);
  if (Exit.isFailure(exit)) {
    ledger.unread += 1;
    ledger.lookAt = now + retryPause(ledger.unread);
    yield* Console.error(
      `${LOG} what is due of ${company.key} could not be read ${String(ledger.unread)} times in a row: ${describe(exit.cause)}`,
    );
    return NOTHING_DUE;
  }
  const { prices } = exit.value;
  ledger.asOf = exit.value.readAt;
  const due = exit.value.due.flatMap((entry) =>
    entry.kind === 'UNFINISHED' ? [] : [{ ...entry, codes: withDigests(entry.codes) }],
  );
  const unfinished = exit.value.due.flatMap(({ copyIds, kind }): CopyRecord[] =>
    kind === 'UNFINISHED' ? [{ codes: [], copyIds, outcome: 'UNFINISHED' }] : [],
  );
  ledger.unread = 0;
  ledger.lookAt = now + (due.some(isChanged) || ledger.changedAt > now - SETTLE_MS ? BUSY_LOOK_MS : IDLE_LOOK_MS);
  yield* notePrices(company, prices, now);
  return { due, unfinished };
});

const SEVERITY = { COPIED: 0, DIFFERS: 1, FAILED: 2 } as const;

const priceChangeOf = (catalogProductId: string, at: string) => ({ at: DateTime.makeUnsafe(at), catalogProductId });

/**
 * What is left of due stock whose products were all answered for: nothing when the shop took it for every one of them,
 * else the reason of the products that refuse it until their source changes, or another try.
 */
const stockRecordOf = (
  copyIds: CopyRecord['copyIds'],
  named: readonly { readonly code: string; readonly copy: ProductCopy }[],
): CopyRecord => {
  const missing = named.flatMap(({ code, copy }) => (copy.stockCodes?.includes(code) === true ? [] : [copy]));
  const [first, ...others] = named.flatMap(({ copy }) => copy.sentIds ?? []);
  const [refused] = missing;
  if (refused === undefined || missing.some(({ outcome }) => outcome !== 'DIFFERS')) {
    return refused === undefined && first !== undefined
      ? { codes: [], copyIds, outcome: 'COPIED', sentIds: [first, ...others] }
      : { codes: [], copyIds, outcome: 'KEPT' };
  }
  const reason = refused.reason ?? refused.differences?.[0].reason ?? 'unknown';
  const held = { codes: [], copyIds, outcome: 'HELD', reason } as const;
  // Only while no other run has sent the product since: that one can have brought the stock.
  return first === undefined ? held : { ...held, sentIds: [first, ...others] };
};

/**
 * What a run records: each product once, with the due records it answers. A due product Catalog does not hold is kept as
 * different; a price of a product this integration does not hold is not its to copy. Stock is settled only by a
 * write the shop said it took it by, for the very item: after any other, also a failed one, its records stay stock:
 * they are due again after a failure, and held when the shop or Catalog refuses the product as it is now, since only a
 * change of its source ends that and the copy of that change brings the stock too. What
 * a write settled counts only while no other run has sent the product since. All of it is said only of a product Catalog was read for: one the run did not come to keeps its records.
 */
const recordsOf = (
  due: readonly DueProduct[],
  { copies, unreached }: { readonly copies: readonly ProductCopy[]; readonly unreached: readonly ProductName[] },
): CopyRecord[] => {
  const waitingIds = new Set(unreached.map(({ productId }) => productId));
  const waitingCodes = new Set(unreached.flatMap(({ codes }) => codes));
  const byCode = new Map<string, ProductCopy[]>();
  for (const copy of copies) {
    for (const code of copy.codes) {
      byCode.set(code, [...(byCode.get(code) ?? []), copy]);
    }
  }
  const answered = new Map<ProductCopy, CopyRecord['copyIds']>();
  /** The stock of products whose copy failed. */
  const stock = new Map<ProductCopy, CopyRecord['copyIds']>();
  const unknown: CopyRecord[] = [];
  for (const { catalogProductId, codes, copyIds, kind } of due) {
    if (catalogProductId === null ? codes.some((code) => waitingCodes.has(code)) : waitingIds.has(catalogProductId)) {
      continue;
    }
    // A record that names several products is settled only when the last of them is.
    const [worst] = (
      catalogProductId === null
        ? codes.flatMap((code) => byCode.get(code) ?? [])
        : copies.filter(({ productId }) => productId === catalogProductId)
    ).toSorted((left, right) => SEVERITY[right.outcome] - SEVERITY[left.outcome]);
    if (worst === undefined) {
      const missing = { codes, copyIds, outcome: 'DIFFERS', reason: 'NOT_IN_CATALOG', variants: 0 } as const;
      const known = catalogProductId === null ? missing : { ...missing, catalogProductId };
      // With no record of its own, only a write that waits asked for it, and it cannot be sent again.
      const left = codes.length > 0 || copyIds.length === 0 ? known : ({ codes, copyIds, outcome: 'COPIED' } as const);
      unknown.push(kind === 'STOCK' ? { codes: [], copyIds, outcome: 'HELD', reason: missing.reason } : left);
    } else if (kind === 'STOCK' && worst.outcome === 'FAILED') {
      stock.set(worst, [...(stock.get(worst) ?? []), ...copyIds]);
    } else if (kind === 'STOCK') {
      const named = codes.flatMap((code) => (byCode.get(code) ?? []).map((copy) => ({ code, copy })));
      unknown.push(stockRecordOf(copyIds, named));
    } else {
      answered.set(worst, [...(answered.get(worst) ?? []), ...copyIds]);
    }
  }
  const known = copies.flatMap((copied): CopyRecord[] => {
    const { nextPriceChangeAt, productId, stockCodes = [], ...left } = copied;
    const named = { ...left, catalogProductId: ProductUuidSchema.make(productId) };
    const copy = stockCodes.length === 0 ? named : { ...named, stockCodes };
    const copyIds = answered.get(copied) ?? [];
    const stockIds = stock.get(copied);
    if (stockIds !== undefined && copyIds.length === 0) {
      // Its stock alone asked for it, and asks for it again: the product needs no failed record beside it.
      const { differences: _differences, reason: _reason, variants: _variants, ...kept } = copy;
      return [{ ...kept, copyIds: stockIds, outcome: 'KEPT' }];
    }
    if (stockIds !== undefined) {
      unknown.push({ codes: [], copyIds: stockIds, outcome: 'KEPT' });
    }
    if (nextPriceChangeAt !== undefined) {
      return [
        {
          ...copy,
          copyIds,
          nextPriceChange: priceChangeOf(productId, nextPriceChangeAt),
        },
      ];
    }
    // Also of a copied product no record asked for: its write is answered and no longer kept.
    return [{ ...copy, copyIds }];
  });
  // A product's record ends its write, so whatever else the write settles comes before it.
  return [...unknown, ...known];
};

/**
 * The most products one run checks that no change is known of: what its writes carry when each takes one product until
 * the shop has shown it takes several, and every other one as many as it takes together.
 */
const CHECKED_PRODUCTS = PROVEN_WRITES + (CHECK_WRITES - PROVEN_WRITES) * SOURCE_UPSERT_GROUP_PRODUCTS;
/** The most pages of products one run lists: a page is two reads and one record. */
const LISTED_PAGES = 5;
/** Between two such runs the owners rest twice as long as the last one took, so a slower owner is asked less. */
const CHECK_REST = 2;
const CHECK_REST_MS = { busy: 60_000, maximum: 300_000, minimum: 5000 } as const;

/** Runs what no change waits for, then leaves the owners to everything else for a while. */
const thenRest = Effect.fn('SymmyMerchandiseCopy.thenRest')(function* thenRest<E, R>(
  company: Company,
  check: Effect.Effect<boolean, E, R>,
) {
  const startedAt = yield* Clock.currentTimeMillis;
  const busy = yield* check;
  const endedAt = yield* Clock.currentTimeMillis;
  const rest = Math.max(CHECK_REST * (endedAt - startedAt), busy ? CHECK_REST_MS.busy : CHECK_REST_MS.minimum);
  company.ledger.checkAt = endedAt + Math.min(rest, CHECK_REST_MS.maximum);
  company.ledger.lookAt = Math.min(company.ledger.lookAt, company.ledger.checkAt);
});

/** When the prices of the products change next by themselves, by Catalog Variant id. */
const readScheduledPrices = Effect.fn('SymmyMerchandiseCopy.scheduledPrices')(function* scheduledPrices(
  admission: SymmyIngressAdmission,
  legalEntityId: string,
  products: SourceProducts,
) {
  const key = yield* readPriceKey(admission, legalEntityId);
  const pages = yield* Effect.forEach(
    key === null ? [] : EffectArray.chunksOf(variantRefsOf(products), VARIANT_PAGE),
    (page) => (key === null ? Effect.succeed(NO_PRICES) : readPricePage(admission, legalEntityId, key, page)),
    { concurrency: 1 },
  );
  return new Map(pages.flatMap(({ figures }) => [...figures]));
});

/**
 * A copy of every product, recorded product by product, one page of it: the runs after it check them behind whatever
 * changes, and go on where they stopped after an error or a restart. The checks take hours, so what Pricing has
 * scheduled is recorded here already: a price that starts or ends meanwhile makes its product due at that instant. The
 * request leaves only when all are recorded; a restart before that lists them from the first page again.
 */
const recordPage = Effect.fn('SymmyMerchandiseCopy.recordPage')(function* recordPage(
  admission: SymmyIngressAdmission,
  company: Company,
  requests: readonly DueProduct[],
) {
  const { ledger } = company;
  if (ledger.listed === 0) {
    ledger.listing = requests.flatMap(({ copyIds }) => copyIds);
  }
  const { count, products, scheduled } = yield* Effect.gen(function* readPage() {
    const read = yield* selectRoute(admission, 'adminProducts');
    const page = yield* projectSymmySourceProducts(
      read,
      { limit: PAGE, offset: ledger.listed },
      admission,
      newRequestIdentifier(admission),
      withWholeReply,
    );
    const prices = yield* readScheduledPrices(admission, company.legalEntityId, page.products).pipe(
      orLogged('scheduled prices unreadable, the page is listed again', null),
    );
    return { ...page, scheduled: prices };
  }).pipe(asSymmyBackgroundRun);
  if (scheduled === null) {
    return 'BUSY' as const;
  }
  const listed = ledger.listed + products.length;
  const every = products.length === 0 || listed >= count;
  const records = products.flatMap((item): CopyRecord[] => {
    const record = {
      catalogProductId: ProductUuidSchema.make(item.product.productRef.resourceId),
      codes: codesNaming(item),
      copyIds: [],
      outcome: 'DUE',
      variants: item.variantSources.length,
    } as const;
    const nextPriceChangeAt = nextPriceChangeOf(item, scheduled);
    return [
      nextPriceChangeAt === undefined
        ? record
        : { ...record, nextPriceChange: priceChangeOf(item.product.productRef.resourceId, nextPriceChangeAt) },
    ];
  });
  if (every) {
    records.push({ codes: [], copyIds: ledger.listing, outcome: 'LISTED' });
  }
  if (records.length > 0) {
    yield* recordCopies(admission, company, records);
  }
  ledger.listed = every ? 0 : listed;
  if (every) {
    yield* Console.log(`${LOG} every product of ${company.key} is to be checked: ${String(listed)}`);
  }
  return every ? ('DONE' as const) : ('MORE' as const);
});

/** The next pages of a copy of every product; answers whether an owner is busy. */
const recordEveryProduct = Effect.fn('SymmyMerchandiseCopy.recordEveryProduct')(function* recordEveryProduct(
  admission: SymmyIngressAdmission,
  company: Company,
  requests: readonly DueProduct[],
) {
  const results: Effect.Success<ReturnType<typeof recordPage>>[] = [];
  yield* Effect.whileLoop({
    body: () => recordPage(admission, company, requests),
    step: (result) => {
      results.push(result);
    },
    while: () => results.length < LISTED_PAGES && results.every((result) => result === 'MORE'),
  });
  return results.includes('BUSY');
});

/**
 * Copies the due products, records what that left of them and answers whether an owner is busy, with the records of
 * `others` it settled too: those of the products it copied, read as due before the owners were.
 */
const copyAndRecord = Effect.fn('SymmyMerchandiseCopy.copyAndRecord')(function* copyAndRecord(
  admission: SymmyIngressAdmission,
  company: Company,
  due: readonly DueProduct[],
  checks: boolean,
  others: readonly DueProduct[] = [],
) {
  const only = {
    codes: new Set(due.flatMap(({ catalogProductId, codes }) => (catalogProductId === null ? codes : []))),
    productIds: new Set(due.flatMap(({ catalogProductId }) => (catalogProductId === null ? [] : [catalogProductId]))),
  };
  const run = yield* copyProducts(
    admission,
    only,
    checks,
    company.untaken,
    Effect.fnUntraced(function* keepWrites(wanted) {
      const sent = yield* recordCopies(
        admission,
        company,
        [...wanted].map(([productId, attempt]) => ({
          attempt,
          catalogProductId: ProductUuidSchema.make(productId),
          codes: [],
          copyIds: [],
          outcome: 'SENT',
        })),
      );
      return new Map<string, SentWrite>(sent.map((write) => [write.catalogProductId, write]));
    }),
  );
  const { failedForThemselves, result } = run;
  if ('skipped' in result) {
    return yield* Effect.die('the products import route is no longer enrolled for the shop');
  }
  const { FAILED = 0, ...taken } = result.outcomes;
  const sentNames = run.copies.flatMap(({ codes, productId }) => [productId, ...codes]);
  if (!checks && FAILED > 1 && failedForThemselves === 0 && Object.values(taken).every((count) => count === 0)) {
    // Nothing is recorded of them, so without this the same few would be sent first, and in vain, by every next run.
    for (const name of sentNames) {
      company.untaken.add(name);
    }
    return yield* Effect.die('Merchandise took none of its products');
  }
  for (const name of sentNames) {
    company.untaken.delete(name);
  }
  // A product no change is known of is checked by this copy only when the shop took all of it.
  const outcomes = new Map(run.copies.map(({ outcome, productId }) => [productId, outcome]));
  const joined = others.filter((entry) => {
    const outcome = entry.catalogProductId === null ? undefined : outcomes.get(entry.catalogProductId);
    return outcome !== undefined && (isChanged(entry) || outcome === 'COPIED');
  });
  const records = recordsOf([...due, ...joined], run);
  const again = records.filter(({ outcome }) => outcome === 'FAILED' || outcome === 'KEPT');
  if (again.length > 0) {
    yield* Console.error(
      `${LOG} not copied whole, due again: [${again
        .flatMap(({ codes }) => codes.slice(0, 1))
        .slice(0, 20)
        .join(', ')}]`,
    );
  }
  if (records.length > 0) {
    yield* recordCopies(admission, company, records);
  }
  if (run.gaveUp) {
    // What the run left of the products is recorded. The rest waits for the next run, after a pause.
    company.failures = run.answered ? 0 : company.failures;
    return yield* Effect.die('Merchandise stopped answering');
  }
  return { busy: run.busy, joined: new Set(joined) };
});

const DUE_KINDS = ['CHANGED', 'STOCK'] as const;
/**
 * What one run copies of what changed, whole products of at most RUN_CODES codes together, at least one of each kind.
 * Stock has its own part of a run, so neither it nor the products wait for all of the other. Records that share a code,
 * as an import's of a product and of its stock, are answered by one copy: taken apart they would write it twice.
 * After a run that failed as a whole a few show whether the shop answers again: first those not sent in vain (`untaken`).
 */
const dueTogether = (due: readonly DueProduct[], untaken: ReadonlySet<string> | null): readonly DueProduct[] => {
  const pages = DUE_KINDS.map((part) => due.filter(({ kind }) => kind === part));
  const most = pages.every((page) => page.length > 0) ? RUN_CODES / 2 : RUN_CODES;
  const codesOf = ({ catalogProductId, codes }: DueProduct) => (catalogProductId === null ? codes : []);
  const byCode = new Map<string, DueProduct[]>();
  for (const entry of pages.flat()) {
    for (const code of codesOf(entry)) {
      byCode.set(code, [...(byCode.get(code) ?? []), entry]);
    }
  }
  const isUntaken = (entry: DueProduct) =>
    [...codesOf(entry), entry.catalogProductId ?? ''].some((name) => untaken?.has(name) === true);
  const taken = new Set<DueProduct>();
  const read = new Set<string>();
  for (const page of pages) {
    const first =
      untaken === null
        ? page
        : page.toSorted((left, right) => Number(isUntaken(left)) - Number(isUntaken(right))).slice(0, PROBE_PRODUCTS);
    let held = 0;
    for (const entry of first.filter((each) => !taken.has(each))) {
      const together = new Set([entry, ...codesOf(entry).flatMap((code) => byCode.get(code) ?? [])]);
      const added = new Set([...together].flatMap((each) => codesOf(each).filter((code) => !read.has(code))));
      const cost = Math.max(1, added.size);
      if (held > 0 && held + cost > most) {
        break;
      }
      held += cost;
      for (const each of together) {
        taken.add(each);
      }
      for (const code of added) {
        read.add(code);
      }
    }
  }
  return due.filter((entry) => taken.has(entry));
};

/** One run: what changed first; else a few pages of a copy of every product, or its next checks. */
const runDue = Effect.fn('SymmyMerchandiseCopy.runDue')(function* runDue(
  company: Company,
  { admission }: Credentials,
  now: number,
) {
  const { failures, ledger, untaken } = company;
  const { due, unfinished } = yield* readDue(company, now);
  if (unfinished.length > 0) {
    // Put off before anything is copied: the next look finds what waits behind them.
    yield* recordCopies(admission, company, unfinished);
    ledger.lookAt = Math.min(ledger.lookAt, now + BUSY_LOOK_MS);
  }
  const named = dueTogether(due, failures === 0 ? null : untaken);
  const changed = due.filter(isChanged);
  if (
    named.length < changed.length ||
    DUE_KINDS.some((part) => changed.filter(({ kind }) => kind === part).length === DUE_PAGE)
  ) {
    // More is due already: it is copied right after this run.
    ledger.lookAt = 0;
  }
  const waiting = !due.every(isChanged);
  if (waiting) {
    ledger.lookAt = Math.min(ledger.lookAt, Math.max(ledger.checkAt, now + BUSY_LOOK_MS));
  }
  let joined: ReadonlySet<DueProduct> = new Set();
  if (named.length > 0) {
    const copied = new Set(named);
    const others = due.filter((entry) => !copied.has(entry));
    ({ joined } = yield* copyAndRecord(admission, company, named, false, others));
  } else if (failures === 0) {
    untaken.clear();
  }
  // While an import keeps changing products the checks still get a turn, once a minute.
  if (waiting && ledger.checkAt <= (named.length > 0 ? now - CHECK_REST_MS.busy : now)) {
    const requests = due.filter(({ kind }) => kind === 'EVERY_PRODUCT');
    yield* thenRest(
      company,
      requests.length > 0
        ? recordEveryProduct(admission, company, requests)
        : copyAndRecord(
            admission,
            company,
            due.filter((entry) => entry.kind === 'UNCHANGED' && !joined.has(entry)).slice(0, CHECKED_PRODUCTS),
            true,
          ).pipe(Effect.map(({ busy }) => busy)),
    );
  }
});

/** One run of the company. Never fails: what did not reach the shop stays recorded. */
const copyDue = Effect.fn('SymmyMerchandiseCopy.copyDue')(function* copyDueProducts(company: Company, now: number) {
  const { credentials } = company;
  const exit = yield* runDue(company, credentials, now).pipe(Effect.provideContext(credentials.context), Effect.exit);
  if (Exit.isSuccess(exit)) {
    company.failures = 0;
    return;
  }
  // Credentials that arrived meanwhile are tried at once.
  if (company.credentials === credentials) {
    company.failures += 1;
    company.retryAt = (yield* Clock.currentTimeMillis) + retryPause(company.failures);
  }
  yield* Console.error(
    `${LOG} targeted copy of ${company.key} failed ${String(company.failures)} times in a row, ` +
      `what is due stays recorded: ${describe(exit.cause)}`,
  );
});

/** The next run, or the wait for the one due next; false when no company copies into the shop. */
const copyNext = Effect.fn('SymmyMerchandiseCopy.next')(function* copyNextCompany() {
  const { companies, targeted } = yield* copyProcessState;
  // Closed before the companies are read: an import accepted after that opens it again.
  yield* targeted.wake.close;
  const now = yield* Clock.currentTimeMillis;
  let next: { readonly at: number; readonly company: Company } | undefined;
  for (const company of companies.values()) {
    const at = Math.max(now, nextRunAt(company));
    if (next === undefined || at < next.at) {
      next = { at, company };
    }
  }
  if (next === undefined) {
    targeted.running = false;
    return false;
  }
  if (next.at > now) {
    yield* targeted.wake.await.pipe(Effect.timeoutOption(next.at - now));
    return true;
  }
  yield* copyDue(next.company, now);
  // Its turn is over: every other company with something due runs before it runs again.
  companies.delete(next.company.key);
  companies.set(next.company.key, next.company);
  return true;
});

const drainTargeted: Effect.Effect<void> = Effect.suspend(() => {
  let more = true;
  return Effect.whileLoop({
    body: copyNext,
    step: (ran) => {
      more = ran;
    },
    while: () => more,
  });
}).pipe(
  Effect.onExit((exit) =>
    Exit.isFailure(exit)
      ? Effect.gen(function* releaseTargetedQueue() {
          const { targeted } = yield* copyProcessState;
          targeted.running = false;
          yield* Console.error(`${LOG} targeted copy stopped; the next import runs it again: ${describe(exit.cause)}`);
        })
      : Effect.void,
  ),
);

/** Runs the targeted copies that are due, unless they run already. */
const startTargeted = Effect.gen(function* startTargetedCopies() {
  const { targeted } = yield* copyProcessState;
  yield* targeted.wake.open;
  if (!targeted.running) {
    targeted.running = true;
    yield* Effect.forkDetach(drainTargeted);
  }
});

/**
 * The company the admitted request copies into, from now on with this request's credentials; none when its route has no
 * company or does not copy into the shop. A request selects its route once, not once per job it became, and again
 * while the route's owner is out of reach (for about two minutes).
 */
const companyOf = Effect.fn('SymmyMerchandiseCopy.company')(function* companyOfRequest(
  admission: SymmyIngressAdmission,
) {
  const { companies } = yield* copyProcessState;
  const current = companies.values().find(({ credentials }) => credentials.admission === admission);
  if (current !== undefined) {
    return Option.some(current);
  }
  const write = yield* selectRoute(admission, 'productsBatch').pipe(
    Effect.retry({ schedule: Schedule.exponential('1 second'), times: 7 }),
    asSymmyBackgroundRun,
  );
  if (write.legalEntityId === undefined || !enrolledForImport(write)) {
    return Option.none<Company>();
  }
  const legalEntityId = String(write.legalEntityId);
  const tenantId = String(write.tenantId);
  const routeId = String(write.routeId);
  const key = `${tenantId}|${legalEntityId}|${routeId}`;
  const known = companies.get(key);
  const credentials: Credentials = { admission, context: yield* Effect.context() };
  if (known !== undefined) {
    known.credentials = credentials;
    known.failures = 0;
    known.retryAt = 0;
    if (known.ledger.unread > 0) {
      known.ledger.unread = 0;
      known.ledger.lookAt = 0;
    }
    return Option.some(known);
  }
  const company: Company = {
    credentials,
    failures: 0,
    key,
    ledger: {
      asOf: 0,
      changedAt: 0,
      checkAt: 0,
      counted: '',
      countedAt: 0,
      listed: 0,
      listing: [],
      lookAt: 0,
      readAt: 0,
      unread: 0,
    },
    legalEntityId,
    retryAt: 0,
    routeId,
    tenantId,
    untaken: new Set(),
  };
  companies.set(key, company);
  return Option.some(company);
});

/**
 * While a company's targeted copies fail, they continue with this request's credentials at once. Never fails and never
 * waits; it does nothing while the copies work.
 */
export const renewSymmyCopyCredentials = (admission: SymmyIngressAdmission): Effect.Effect<void> =>
  Effect.gen(function* renewCredentials() {
    const { companies } = yield* copyProcessState;
    if (companies.values().some(({ failures, ledger }) => failures > 0 || ledger.unread > 0)) {
      yield* companyOf(admission);
      yield* startTargeted;
    }
  }).pipe(Effect.onExit(logCopyExit('credentials not renewed')), Effect.forkDetach, Effect.asVoid);

/** The company's records may have grown: they are asked for soon, and again once the last commit has settled. */
const noteChange = ({ ledger }: Company, now: number) => {
  ledger.changedAt = now;
  ledger.lookAt = Math.min(ledger.lookAt, Math.max(now + SETTLE_MS, ledger.readAt + BUSY_LOOK_MS));
};

/**
 * With the first verified request after a start, whatever it asks for, what the company's records
 * hold due is copied, however long ago it was accepted.
 */
export const recoverSymmyCopies = (admission: SymmyIngressAdmission): Effect.Effect<void> =>
  Effect.gen(function* recoverOnce() {
    const process = yield* copyProcessState;
    const selected = yield* companyOf(admission);
    if (Option.isNone(selected)) {
      return;
    }
    const company = selected.value;
    if (process.recovered.has(company.key)) {
      return;
    }
    process.recovered.add(company.key);
    yield* startTargeted;
  }).pipe(Effect.onExit(logCopyExit('interrupted copies not recovered')), Effect.forkDetach, Effect.asVoid);

const OWNER_MODULES: ReadonlySet<string> = new Set([CATALOG_MODULE_ID, 'commerce.inventory', 'commerce.pricing']);

/** The companies' records are asked for again: soon after a commit of theirs. */
const lookSoon = Effect.fn('SymmyMerchandiseCopy.lookSoon')(function* lookSoon(
  concerns: (company: Company) => boolean = () => true,
) {
  const { companies, targeted } = yield* copyProcessState;
  const now = yield* Clock.currentTimeMillis;
  const concerned = [...companies.values()].filter(concerns);
  for (const company of concerned) {
    noteChange(company, now);
  }
  if (concerned.length > 0) {
    yield* targeted.running ? targeted.wake.open : startTargeted;
  }
});

/** A committed change: a Catalog, Pricing or Inventory commit of a company may have settled an import's effect. */
const wakeOnOwnerCommit = (change: LiveChange): Effect.Effect<void> =>
  change.moduleKeys.some((key) => OWNER_MODULES.has(key))
    ? lookSoon(
        ({ legalEntityId, tenantId }) =>
          tenantId === change.tenantId && (change.legalEntityId === null || change.legalEntityId === legalEntityId),
      )
    : Effect.void;

/**
 * Feeds every committed change to the copies for as long as the Shell runs; after a lost change tail (changes may have
 * been missed) every company's records are asked for again.
 */
export const SymmyMerchandiseCopyLive = Layer.effectDiscard(
  Effect.gen(function* followOwnerCommits() {
    const hub = yield* LiveChangeHub;
    const process = yield* copyProcessState;
    // One follower per process: another Shell runtime of the process (the root route handler) adds none, so a commit
    // wakes the copies once.
    const first = yield* Effect.acquireRelease(
      Effect.sync(() => {
        if (process.following) {
          return false;
        }
        process.following = true;
        return true;
      }),
      (owned) =>
        Effect.sync(() => {
          if (owned) {
            process.following = false;
          }
        }),
    );
    if (first) {
      yield* Effect.forkScoped(hub.follow({ publish: wakeOnOwnerCommit, resetAll: lookSoon() }));
    }
  }),
);

/**
 * After an accepted products import: the company's copies go on with this request's credentials. Its products are
 * recorded as they settle, whether or not anyone polls the job. Never fails and never waits.
 */
export const copySymmyProductsOnCommit = (admission: SymmyIngressAdmission): Effect.Effect<void> =>
  companyOf(admission).pipe(
    Effect.flatMap((company) => (Option.isSome(company) ? startTargeted : Effect.void)),
    Effect.onExit(logCopyExit('credentials of a products import not used')),
    Effect.forkDetach,
    Effect.asVoid,
  );

/** After a job poll found a products job completed: what it changed is copied now. Never fails and never waits. */
export const copySymmyJobOnCompleted: Effect.Effect<void> = lookSoon();

/**
 * After an accepted stock import: the company's records, which hold its items since it was admitted, are asked for at
 * once. Never fails and never waits.
 */
export const copySymmyStockOnAccepted = (admission: SymmyIngressAdmission): Effect.Effect<void> =>
  Effect.gen(function* copyStock() {
    const company = yield* companyOf(admission);
    if (Option.isSome(company)) {
      noteChange(company.value, yield* Clock.currentTimeMillis);
      yield* startTargeted;
    }
  }).pipe(
    Effect.onExit(logCopyExit('accepted stock waits for the next look at the records')),
    Effect.forkDetach,
    Effect.asVoid,
  );
