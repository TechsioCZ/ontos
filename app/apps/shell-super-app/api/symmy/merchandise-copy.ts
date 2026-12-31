import type { SymmyCopyRecoveryRequest } from '@app/symmy-integration/api/symmy-copy-recovery';
import { executeSymmyCopyRecoveryWithAuthorization } from '@app/symmy-integration/api/symmy-copy-recovery/client';
import { computeCanonicalValueHash } from '@app/core-runtime/actions/canonical-value-hash';
import { CatalogSourceCorrelationSchema } from '@app/catalog/domain/catalog-source-correlation';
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
} from '@app/merchandise/contracts/import-source-catalog';
import { CatalogPagePricesApi, CatalogPagePricesRequestSchema } from '@app/pricing-contracts/catalog-page-prices';
import { exactHundredthsOf } from '@app/pricing-contracts/domain/exact-decimal';
import { makeGovernedEffectBffClient } from '@app/shared-contracts/client-runtime';
import type { SymmyKeptPriceTier, SymmyProductRows } from '@app/symmy-integration/symmy-internal-contracts';
import { SymmyJobStatusRequestSchema } from '@app/symmy-integration/api/symmy-job-status';
import { executeSymmyJobStatusWithAuthorization } from '@app/symmy-integration/api/symmy-job-status/client';
import { SymmyVariantSalesTermsRequestSchema } from '@app/symmy-integration/api/symmy-variant-sales-terms';
import { executeSymmyVariantSalesTermsWithAuthorization } from '@app/symmy-integration/api/symmy-variant-sales-terms/client';
import {
  Array as EffectArray,
  BigDecimal,
  Cause,
  Clock,
  Console,
  Context,
  Duration,
  Effect,
  Exit,
  Function as Fn,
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

// Every product the ERP connector Symmy holds in main Catalog is mirrored into demo.merchandise as an ordinary row of
// "Produkty" (and of the shop catalogue) with the mark "Importováno přes Symmy". The copy reads only the owners'
// accepted current state, never a request body: Catalog's source product page, Pricing's CURRENT base (no-group) net
// price of each Variant (catalog-page-prices), Inventory's CURRENT on-hand (catalog-variant-on-hand-page) and the sales
// terms the ERP stated for each Variant, which the Symmy integration keeps (symmy-variant-sales-terms), and
// writes through merchandise's source-catalog import (UpsertSourceProduct), which compares with the stored row: an
// unchanged product changes nothing. It runs beside the Symmy API, never inside a response: a failing copy is logged
// and retried, and no Symmy response, status code or job result depends on it.
// A products import or a stock import copies only the products it names, once their owners hold them (targeted
// copies, below); full sweeps of every product after product and price reads, at most one a minute, are the safety net.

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

/**
 * Pricing's current base net price (minor units) and Inventory's current on-hand of one Catalog Variant, when known. A
 * null price is one the shop cannot sell exactly (more than two decimals): the upsert takes the product off sale.
 */
export interface SymmyVariantFigures {
  readonly discountsExcluded?: boolean;
  /** Minimum in the sales unit, independently of the order step and the physical pack. */
  readonly minimumQuantity?: string | null;
  /** The ERP's order multiple (decimal text), or null when it states none; absent when it stated nothing. */
  readonly orderMultiple?: string | null;
  /** The ERP's pieces per pack (decimal text), or null when it states none; absent when it stated nothing. */
  readonly packageQuantity?: string | null;
  readonly priceNetMinor?: number | null;
  /** The ERP's quantity breaks of the shop's base price table; absent when it stated none. */
  readonly priceTiers?: readonly SymmyKeptPriceTier[];
  readonly stockObservations?: Readonly<Record<string, string>>;
  /** Keep Inventory's decimal text until the native Merchandise command boundary validates it. */
  readonly stockOnHand?: string;
  readonly stockUnit?: string;
  /** The shop unit the ERP's unit code maps to; absent when the ERP states no mapped unit (the shop keeps its own). */
  readonly unit?: string;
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
 * Whether the ERP stated a tier whose amount is not exact hundredths: it is never rounded, the product goes off sale
 * through the base price's PRICE_PRECISION rule and the tiers are cleared.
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
    Term in 'discountsExcluded' | 'minimumQuantity' | 'orderMultiple' | 'packageQuantity' | 'priceTiers' | 'unit'
  ]?: UpsertCommand['variants'][number][Term];
};

/** The ERP's sales terms of one Variant as the command carries them; a term never stated is left out (kept). */
const salesTermsFieldsOf = ({
  discountsExcluded,
  minimumQuantity,
  orderMultiple,
  packageQuantity,
  priceTiers,
  unit,
}: SymmyVariantFigures) => {
  const fields: SalesTermsFields = {};
  if (discountsExcluded !== undefined) {
    fields.discountsExcluded = discountsExcluded;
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
  if (priceTiers !== undefined) {
    fields.priceTiers = hasImpreciseTier(priceTiers) ? [] : priceTiersOf(priceTiers);
  }
  if (unit !== undefined) {
    fields.unit = unit;
  }
  return fields;
};

/**
 * The UpsertSourceProduct command of one Catalog product, or undefined when it has no source-correlated Variant
 * or a known Inventory balance cannot be represented by Merchandise.
 * A Variant without a known price sends none: the upsert keeps the stored price (and a never-priced row unpublished).
 * A Variant whose price the shop cannot hold exactly sends null: the upsert takes the product off sale.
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
    const { priceNetMinor, stockObservations, stockOnHand } = variantFigures;
    const fields = { ...variantFieldsOf(item, variant, name, sku), ...salesTermsFieldsOf(variantFigures) };
    const exactPriceNetMinor = hasImpreciseTier(variantFigures.priceTiers) ? null : priceNetMinor;
    const priced = exactPriceNetMinor === undefined ? fields : { ...fields, priceNetMinor: exactPriceNetMinor };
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
/** Every source product of the scope, or with `sourceRecordIds` only the products those records name. */
const readSourceProducts = (
  scope: SymmySourceReadScope,
  admission: SymmyIngressAdmission,
  sourceRecordIds?: readonly string[],
) =>
  Effect.suspend(() => {
    const selection = sourceRecordIds === undefined ? {} : { sourceRecordIds };
    let cursor: SourcePageState = { done: false, offset: 0, products: [] };
    return Effect.whileLoop({
      body: () =>
        projectSymmySourceProducts(
          scope,
          { ...selection, limit: PAGE, offset: cursor.offset },
          admission,
          newRequestIdentifier(admission),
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
/** The codes one Catalog read names: with every prefix, the most source records it accepts (600). */
const CODES_PER_READ = 100;
const isSourceRecordId = Schema.is(CatalogSourceCorrelationSchema.fields.recordId);

/**
 * The source products named by one of the codes (the product's own source value or that of one of its Variants), each
 * once and whole. A code too long for a source record id names none: `products/batch` keeps such a record by its digest.
 */
const readNamedSourceProducts = (
  scope: SymmySourceReadScope,
  admission: SymmyIngressAdmission,
  codes: ReadonlySet<string>,
) =>
  Effect.forEach(
    EffectArray.chunksOf(
      [...codes].flatMap((code) =>
        SOURCE_RECORD_PREFIXES.flatMap((prefix) => (isSourceRecordId(`${prefix}${code}`) ? [`${prefix}${code}`] : [])),
      ),
      CODES_PER_READ * SOURCE_RECORD_PREFIXES.length,
    ),
    (sourceRecordIds) => readSourceProducts(scope, admission, sourceRecordIds),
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
    { baseUrl: assertion.apiBaseUrl, compositionRevision: assertion.compositionRevision },
  );
  const { scopes } = yield* client.externalPriceSourceScopes.execute({ payload: {} });
  return scopes.length === 1 ? (scopes[0] ?? null) : null;
});

/**
 * The net price in haléře of each Variant Pricing priced in the currency, by Catalog Variant id: exact, never rounded.
 * A price with more than two decimals (`0.364`) is null, a price the shop cannot sell (PRICE_PRECISION); a Variant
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

/** Pricing's current no-group net price of each Variant of one page, by Catalog Variant id (absent: no price). */
const readPricePage = Effect.fn('SymmyMerchandiseCopy.pricePage')(function* pricePage(
  admission: SymmyIngressAdmission,
  legalEntityId: string,
  key: NonNullable<Effect.Success<ReturnType<typeof readPriceKey>>>,
  items: readonly { readonly productRef: CatalogRef; readonly variantRef: CatalogRef }[],
) {
  const payload = yield* Schema.decodeUnknownEffect(CatalogPagePricesRequestSchema)({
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
    { baseUrl: assertion.apiBaseUrl, compositionRevision: assertion.compositionRevision },
  );
  const answer = yield* client.catalogPagePrices.execute({ payload });
  if (!Predicate.isTagged(answer, 'CATALOG_PAGE_PRICED')) {
    yield* Console.error(`${LOG} catalog-page-prices answered ${answer._tag}`);
    return yield* Effect.fail(symmyUnavailableProblem);
  }
  const found = answer.prices.flatMap((price) =>
    Predicate.isTagged(price, 'PRICE_FOUND')
      ? [{ ...price.priceRevision.monetaryAmount, variantId: price.catalogSelection.variantRef.resourceId }]
      : [],
  );
  return symmyNetPricesOf(found, key.currencyCode);
});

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
    { baseUrl: assertion.apiBaseUrl, compositionRevision: assertion.compositionRevision },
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
  variantIds: readonly string[],
) {
  const assertion = yield* acquireSymmyReadAssertion(admission, INTEGRATION_AUDIENCE);
  const payload = yield* Schema.decodeUnknownEffect(SymmyVariantSalesTermsRequestSchema)({ variantIds });
  const answer = yield* executeSymmyVariantSalesTermsWithAuthorization(
    payload,
    `Bearer ${Redacted.value(assertion.assertion)}`,
    yield* newRequestIdentifier(admission),
    { baseUrl: assertion.apiBaseUrl, compositionRevision: assertion.compositionRevision },
  );
  const terms = new Map<string, SymmyVariantFigures>();
  for (const { salesTerms, variantId } of answer.items) {
    terms.set(variantId, salesTerms);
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

/**
 * The current price, on-hand and ERP sales terms of every Variant of the products, read page by page (a page's three
 * reads at once). A product whose price page failed is left out of the answer (`skipped`): it is not copied in this
 * run rather than sent without a price. Without a price key every product is copied without a price (the upsert keeps
 * stored prices); without an Inventory source, or when an on-hand page fails, its Variants' stock stays untouched;
 * when a sales terms page fails, its Variants' order rules stay as the shop has them. A product any of whose pages
 * failed is `incomplete`: a targeted copy copies it again.
 */
const readVariantFigures = Effect.fn('SymmyMerchandiseCopy.figures')(function* collectFigures(
  admission: SymmyIngressAdmission,
  legalEntityId: string,
  products: SourceProducts,
  key: Effect.Success<ReturnType<typeof readPriceKey>>,
  source: NonNullable<RouteContext['inventorySource']> | null,
) {
  const refs = products.flatMap((item) =>
    item.variantSources.map((variant) => ({
      productId: item.product.productRef.resourceId,
      productRef: item.product.productRef,
      variantRef: variantRefOf(item.product.productRef.tenantId, variant.variantId),
    })),
  );
  const figures = new Map<string, SymmyVariantFigures>();
  const incomplete = new Set<string>();
  const skipped = new Set<string>();
  const pages = yield* Effect.forEach(
    EffectArray.chunksOf(refs, VARIANT_PAGE),
    Effect.fn('SymmyMerchandiseCopy.figuresPage')(function* figuresPage(page) {
      const [prices, onHand, terms] = yield* Effect.all(
        [
          key === null
            ? Effect.succeed(new Map<string, number | null>())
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
      for (const [variantId, priceNetMinor] of prices ?? []) {
        figures.set(variantId, { ...figures.get(variantId), priceNetMinor });
      }
      for (const [variantId, stock] of onHand ?? []) {
        figures.set(variantId, { ...figures.get(variantId), ...stock });
      }
      for (const [variantId, term] of terms ?? []) {
        figures.set(variantId, { ...figures.get(variantId), ...term });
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

const upsert = Effect.fn('SymmyMerchandiseCopy.upsert')(function* upsertOne(
  scope: SymmySourceReadScope & { readonly legalEntityId: string },
  admission: SymmyIngressAdmission,
  command: NonNullable<ReturnType<typeof symmyUpsertSourceProductCommand>>,
  runId: string,
) {
  if (admission.acquireOwnerAssertion === undefined) {
    return yield* Effect.fail(symmyUnavailableProblem);
  }
  const sourceRequestDigest = computeCanonicalValueHash(command);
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
  // One key per copy run and command: a retry inside the run is the owner's replay, while a later run always reaches
  // the upsert (which answers UNCHANGED without writing), so a return to an earlier value (A → B → A) is applied.
  const idempotencyInput = yield* Schema.encodeEffect(Schema.String.pipe(Schema.Array, Schema.fromJsonString))([
    yield* symmyDemoCatalogScopeIdentity(scope),
    'merchandise-copy-v2',
    runId,
    sourceRequestDigest,
  ]).pipe(Effect.catchTag('SchemaError', () => Effect.fail(symmyUnavailableProblem)));
  const idempotencyKey = yield* symmyDemoCatalogDigest(idempotencyInput);
  const result = yield* executeImportSourceCatalogWithAuthorization(
    payload,
    `Bearer ${Redacted.value(assertion.assertion)}`,
    yield* newRequestIdentifier(admission),
    { baseUrl, compositionRevision: assertion.compositionRevision, idempotencyKey },
  );
  // The import's result names what the upsert did (sourceUpsert.outcome); an older owner answers without it.
  const answer = 'sourceUpsert' in result ? result.sourceUpsert : undefined;
  return { outcome: answer?.outcome ?? 'APPLIED', reason: answer?.reason };
});

/**
 * The source codes a products import names, product by product in request order: the product's identifier, each
 * Variant's identifier and SKU.
 */
export const symmyProductBatchCodes = (products: SymmyProductRows): readonly (readonly string[])[] =>
  products.map((product) => [
    ...(product.identifier === undefined ? [] : [product.identifier.value]),
    ...product.variants.flatMap((variant) => [
      ...(variant.identifier === undefined ? [] : [variant.identifier.value]),
      ...(variant.sku === undefined ? [] : [variant.sku]),
    ]),
  ]);

/** What proves a copy's calls: a Symmy request's admission and its services. */
interface Credentials {
  readonly admission: SymmyIngressAdmission;
  /** The services of the request (the owner relay's fetch among them). */
  readonly context: Context.Context<never>;
}

/** One product of a watched job: its codes and its place among the job's products. */
interface WatchedProduct {
  readonly codes: readonly string[];
  /** How many of its accepted effects a copy already followed. */
  copied: number;
  readonly index: number;
}

/** A products job whose products are not all copied yet. */
interface WatchedJob {
  /** The accepted effects of `products` the last status read found. */
  accepted: number;
  /** Its status is not read before this time (epoch ms): a job that stands still is asked less and less often. */
  checkAt: number;
  /** Those of the import's request; the company's newest once they stop working. */
  credentials: Credentials;
  readonly jobId: string;
  /** When a status read last found it further than before, or first read it (epoch ms); null before the first read. */
  movedAt: number | null;
  /** The products still to copy: one leaves when it was queued for a copy after all its effects settled. */
  products: readonly WatchedProduct[];
  /** How many status reads in a row found it standing still. */
  rests: number;
  readonly until: number;
}

/** One product (or stock item) waiting for its targeted copy: every code that names it stays in the same run. */
interface QueuedProduct {
  /** Not copied before this time (epoch ms): when a failed copy of it is due again. */
  readonly at: number;
  readonly codes: ReadonlySet<string>;
  readonly tries: number;
}

/**
 * What the copies of one company hold. There is one per company of an enrolled route, for as long as the process runs;
 * its jobs leave as they settle and its queue holds each product once, however many imports name it.
 */
interface Company {
  /** Opened by an owner commit of the company or a new job: the watched jobs may have moved on. */
  readonly changed: Latch.Latch;
  /** The newest request that named products of the company. */
  credentials: Credentials;
  /** How many runs in a row failed as a whole; the next one starts at `retryAt` (epoch ms), or with new credentials. */
  failures: number;
  following: boolean;
  readonly jobs: Map<string, WatchedJob>;
  /** "tenant|legal entity". */
  readonly key: string;
  readonly legalEntityId: string;
  readonly queue: Map<string, QueuedProduct>;
  retryAt: number;
  readonly tenantId: string;
}

interface CopyProcessState {
  readonly companies: Map<string, Company>;
  following: boolean;
  readonly full: { readonly eligibleAt: Map<string, number>; running: boolean };
  readonly recovered: Set<string>;
  startedAt?: number;
  /** `wake` is opened when a product is queued or a company's credentials are renewed. */
  readonly targeted: { running: boolean; readonly wake: Latch.Latch };
  /** When the newest targeted copy of each Catalog product began reading its figures (epoch ms). */
  readonly targetedFiguresAt: Map<string, number>;
}
export const makeSymmyCopyProcess = (): Ref.Ref<CopyProcessState> =>
  Ref.makeUnsafe<CopyProcessState>({
    companies: new Map(),
    following: false,
    full: { eligibleAt: new Map(), running: false },
    recovered: new Set(),
    targeted: { running: false, wake: Latch.makeUnsafe() },
    targetedFiguresAt: new Map(),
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
 * What one copy writes, read from the owners: the products (every one, or with `only` those named by one of the
 * codes) and the current figures of their Variants. Null when the route is not enrolled for the merchandise
 * import or has no company.
 */
const readCopyPlan = Effect.fn('SymmyMerchandiseCopy.read')(function* readPlan(
  admission: SymmyIngressAdmission,
  only: ReadonlySet<string> | undefined,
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
      only === undefined ? readSourceProducts(read, admission) : readNamedSourceProducts(read, admission, only),
      readPriceKey(admission, legalEntityId).pipe(orLogged('price key unreadable, no prices sent', 'unread')),
    ],
    { concurrency: 2 },
  );
  const figuresAt = yield* Clock.currentTimeMillis;
  const { targetedFiguresAt } = yield* copyProcessState;
  if (only !== undefined) {
    for (const item of products) {
      targetedFiguresAt.set(item.product.productRef.resourceId, figuresAt);
    }
  }
  const figures = yield* readVariantFigures(admission, legalEntityId, products, key === 'unread' ? null : key, source);
  const incomplete =
    key === 'unread' ? new Set(products.map((item) => item.product.productRef.resourceId)) : figures.incomplete;
  return { ...figures, figuresAt, incomplete, legalEntityId, products, tenantId: write.tenantId };
});

/** The codes of a run that name the product: the source values of its record and of its Variants' records. */
const codesNaming = (item: SourceProduct, only: ReadonlySet<string> = new Set()): readonly string[] =>
  [item.source_record_id, ...item.variantSources.map((variant) => variant.source_record_id)].flatMap((recordId) =>
    SOURCE_RECORD_PREFIXES.flatMap((prefix) => {
      const code = recordId.startsWith(prefix) ? recordId.slice(prefix.length) : undefined;
      return code !== undefined && only.has(code) ? [code] : [];
    }),
  );

/**
 * Merchandise writes of a targeted run in flight at once. Merchandise applies a company's writes one after another, so
 * this overlaps only the proof and transport of each, within half of its request pool. A full sweep writes one by one.
 */
const TARGETED_WRITES = 4;

// An unknown price still allows a stock update. Null means excess precision and takes the row off sale.
const unpricedCode = (code: string, command: UpsertCommand | undefined) => {
  if (command === undefined) {
    return code;
  }
  if (command.variants.some((variant) => variant.priceNetMinor === null)) {
    return `${code}:PRICE_PRECISION`;
  }
  return command.variants.some((variant) => variant.priceNetMinor === undefined) ? code : undefined;
};

/**
 * One copy run; `failed` names the codes of a targeted run whose products did not reach the shop whole, and
 * `failedForThemselves` counts the writes that failed for their product and not for the run. It selects its
 * routes as a run of its own: the request whose admission it uses can still be admitting other units. Every call,
 * and so every write, is proved with the route its owner holds then: a retired route or import stops the run's writes.
 */
const copyProducts = Effect.fn('SymmyMerchandiseCopy.run')(function* copyRun(
  admission: SymmyIngressAdmission,
  only?: ReadonlySet<string>,
) {
  const startedAt = yield* Clock.currentTimeMillis;
  const plan = yield* readCopyPlan(admission, only);
  if (plan === null) {
    return { failed: [], failedForThemselves: 0, result: { skipped: 'not_enrolled' } } as const;
  }
  const { figures, figuresAt, incomplete, legalEntityId, priced, products, skipped, stocked, tenantId } = plan;
  const readMs = (yield* Clock.currentTimeMillis) - startedAt;
  // The writes are proved with the products import route, selected now: still enrolled, still the same company.
  const write = yield* selectRoute(admission, 'productsBatch');
  if (write.tenantId !== tenantId || write.legalEntityId !== legalEntityId || !enrolledForImport(write)) {
    return { failed: [], failedForThemselves: 0, result: { skipped: 'not_enrolled' } } as const;
  }
  const { targetedFiguresAt } = yield* copyProcessState;
  const outcomes = new Map<string, number>([
    ['CREATED', 0],
    ['UPDATED', 0],
    ['UNCHANGED', 0],
    ['REFUSED', 0],
  ]);
  const failed: string[] = [];
  let failedForThemselves = 0;
  const refused: string[] = [];
  const identityRefusals: { readonly reason: SourceSkuRefusal; readonly sourceRecordId: string }[] = [];
  const unpriced: string[] = [];
  const runId = yield* newRequestIdentifier(admission);
  yield* Effect.forEach(
    products,
    Effect.fn('SymmyMerchandiseCopy.copyOne')(function* copyOne(item) {
      const code = symmySourceCode(item.source_record_id);
      // A full sweep never writes over a targeted copy that read the owners after it did: those figures are newer.
      const targetedAt = targetedFiguresAt.get(item.product.productRef.resourceId);
      if (only === undefined && targetedAt !== undefined && targetedAt >= figuresAt) {
        outcomes.set('SUPERSEDED', (outcomes.get('SUPERSEDED') ?? 0) + 1);
        return;
      }
      const identityRefusal = sourceSkuRefusal(item);
      if (identityRefusal !== undefined) {
        identityRefusals.push({ reason: identityRefusal, sourceRecordId: item.source_record_id });
        refused.push(`${code}:${identityRefusal}`);
        outcomes.set('REFUSED', (outcomes.get('REFUSED') ?? 0) + 1);
        yield* Console.error(`${LOG} ${item.source_record_id} refused: ${identityRefusal}`);
        return;
      }
      // Partial updates can keep known terms of the same record, never inherit them across an ERP handover.
      const partial = incomplete.has(item.product.productRef.resourceId);
      if (partial && item.variantSources[0]?.sourceContinuation !== undefined) {
        failed.push(...codesNaming(item, only));
        outcomes.set('SKIPPED', (outcomes.get('SKIPPED') ?? 0) + 1);
        return;
      }
      const command = skipped.has(item.product.productRef.resourceId)
        ? undefined
        : symmyUpsertSourceProductCommand(item, figures);
      const withoutPrice = unpricedCode(code, command);
      if (withoutPrice !== undefined) {
        unpriced.push(withoutPrice);
      }
      const result =
        command === undefined
          ? { outcome: 'SKIPPED', reason: null }
          : yield* upsert({ ...write, legalEntityId }, admission, command, runId).pipe(
              Effect.tapError((error) =>
                Effect.sync(() => {
                  failedForThemselves += failsForItsProduct(error) ? 1 : 0;
                }),
              ),
              orLogged(`${item.source_record_id} failed`, { outcome: 'FAILED', reason: null }),
            );
      outcomes.set(result.outcome, (outcomes.get(result.outcome) ?? 0) + 1);
      if (result.outcome === 'FAILED' || partial) {
        failed.push(...codesNaming(item, only));
      }
      if (result.outcome === 'REFUSED') {
        refused.push(`${code}:${result.reason ?? 'unknown'}`);
      }
    }),
    { concurrency: only === undefined ? 1 : TARGETED_WRITES, discard: true },
  );
  const run = only === undefined ? 'full' : `targeted=[${[...only].slice(0, 20).join(', ')}]`;
  const ms = (yield* Clock.currentTimeMillis) - startedAt;
  const summary = yield* Schema.encodeEffect(
    Schema.fromJsonString(Schema.Record(Schema.String, Schema.Union([Schema.Number, Schema.Boolean]))),
  )({ ...Object.fromEntries(outcomes), priced, stocked }).pipe(
    Effect.catchTag('SchemaError', () => Effect.fail(symmyUnavailableProblem)),
  );
  yield* Console.log(
    `${LOG} company=${legalEntityId} ${run} products=${String(products.length)} ms=${String(ms)} read=${String(readMs)}` +
      ` ${summary}` +
      ` refused=[${refused.join(', ')}] withoutPrice=[${unpriced.join(', ')}]`,
  );
  const result = { outcomes: Object.fromEntries(outcomes) } as const;
  return {
    failed,
    failedForThemselves,
    result: identityRefusals.length === 0 ? result : { ...result, identityRefusals },
  };
}, asSymmyBackgroundRun);

/**
 * Copies the source-correlated Catalog products of the admitted Symmy route into the route's company's
 * demo.merchandise store, with Pricing's current base net price and Inventory's current on-hand of each Variant:
 * every product (a full sweep), or with `only` the products named by one of those source codes (a targeted copy).
 * A route not enrolled for the merchandise import (or without a company) copies nothing. Answers the count per
 * outcome; one product's failure is logged and the others still run.
 */
export const copySymmyProductsToMerchandise = (admission: SymmyIngressAdmission, only?: ReadonlySet<string>) =>
  copyProducts(admission, only).pipe(Effect.map(({ result }) => result));

/**
 * Targeted copies: only the products a Symmy import names, queued per company once their owners hold them (a products
 * job) or the import answers (stock), with no pause in front and never queued behind a full sweep. One run at a time
 * per process, each over at most RUN_CODES codes of one company, the companies in turn and each one's oldest products
 * first: a run reads its figures right before it writes them, and nothing that is queued later can hold back what
 * was queued earlier. A product named again while a run copies it is queued again, so its newest figures always
 * follow. A run is never cut short.
 *
 * A run is proved with the company's newest request, whose key is verified again on every owner call. A run that
 * fails as a whole (a revoked key, another release, an owner out of reach) keeps its products queued and runs again
 * after a growing pause, or at once with the next request of the company; a product that fails alone, or misses a
 * figure an owner did not answer, is copied again the same way, MAX_TRIES times in all (about ten minutes), and is then
 * named in the log for the next full sweep. A run Merchandise answered did not fail as a whole, even when it took none
 * of the products: each of them failed alone, and none of them holds back the company's other products.
 */
const RUN_CODES = CODES_PER_READ;
const MAX_TRIES = 8;
/** 5 s, doubled by each failure in a row, at most 5 minutes. */
const retryPause = (failures: number) => Math.min(300_000, 5000 * 2 ** (failures - 1));

/** Queues products for the company's next runs; one already waiting keeps its place. */
const queueProducts = (company: Company, products: readonly (readonly string[])[], at = 0, tries = 0) => {
  for (const codes of products) {
    const [key] = codes;
    if (key !== undefined) {
      const waiting = company.queue.get(key);
      company.queue.set(key, {
        at: Math.min(at, waiting?.at ?? at),
        codes: new Set([...(waiting?.codes ?? []), ...codes]),
        tries: Math.min(tries, waiting?.tries ?? tries),
      });
    }
  }
};

/** When the company's next run is due (epoch ms): never when nothing is queued. */
const nextRunAt = ({ queue, retryAt }: Company) => {
  let at = Infinity;
  for (const product of queue.values()) {
    at = Math.min(at, product.at);
  }
  return Math.max(at, retryAt);
};

/** Takes the oldest products that are due out of the queue: whole products, together at most RUN_CODES codes. */
const takeProducts = ({ queue }: Company, now: number): readonly QueuedProduct[] => {
  const taken: QueuedProduct[] = [];
  let codes = 0;
  for (const [key, product] of queue) {
    if (product.at <= now) {
      codes += product.codes.size;
      if (taken.length > 0 && codes > RUN_CODES) {
        break;
      }
      queue.delete(key);
      taken.push(product);
    }
  }
  return taken;
};

/** One run over the company's oldest queued products. Never fails: what did not reach the shop is queued again. */
const copyQueued = Effect.fn('SymmyMerchandiseCopy.copyQueued')(function* copyQueuedProducts(
  company: Company,
  startedAt: number,
) {
  const { credentials } = company;
  const taken = takeProducts(company, startedAt);
  const only = new Set(taken.flatMap(({ codes }) => [...codes]));
  const exit = yield* copyProducts(credentials.admission, only).pipe(
    Effect.flatMap(({ failed, failedForThemselves, result }) => {
      if ('skipped' in result) {
        return Effect.die('the products import route is no longer enrolled for the shop');
      }
      const { FAILED = 0, ...others } = result.outcomes;
      return FAILED > 1 && failedForThemselves === 0 && Object.values(others).every((count) => count === 0)
        ? Effect.die('Merchandise took none of its products')
        : Effect.succeed(new Set(failed));
    }),
    Effect.provideContext(credentials.context),
    Effect.exit,
  );
  const now = yield* Clock.currentTimeMillis;
  if (Exit.isFailure(exit)) {
    for (const { at, codes, tries } of taken) {
      queueProducts(company, [[...codes]], at, tries);
    }
    // Credentials that arrived meanwhile are tried at once.
    if (company.credentials === credentials) {
      company.failures += 1;
      company.retryAt = now + retryPause(company.failures);
    }
    yield* Console.error(
      `${LOG} targeted copy of ${company.key} failed ${String(company.failures)} times in a row, ` +
        `${String(company.queue.size)} products stay queued: ${describe(exit.cause)}`,
    );
    return;
  }
  company.failures = 0;
  const abandoned: string[] = [];
  for (const { codes, tries } of taken) {
    if ([...codes].some((code) => exit.value.has(code))) {
      if (tries + 1 < MAX_TRIES) {
        queueProducts(company, [[...codes]], now + retryPause(tries + 1), tries + 1);
      } else {
        abandoned.push(...[...codes].slice(0, 1));
      }
    }
  }
  if (abandoned.length > 0) {
    yield* Console.error(
      `${LOG} not copied whole after ${String(MAX_TRIES)} tries, left to the next import or full sweep: ` +
        `[${abandoned.join(', ')}]`,
    );
  }
});

/** The next run, or the wait for the one due next; false when nothing is queued. */
const copyNext = Effect.fn('SymmyMerchandiseCopy.next')(function* copyNextCompany() {
  const { companies, targeted } = yield* copyProcessState;
  // Closed before the queues are read: a product queued after that opens it again.
  yield* targeted.wake.close;
  const now = yield* Clock.currentTimeMillis;
  let next: { readonly at: number; readonly company: Company } | undefined;
  for (const company of companies.values()) {
    const at = Math.max(now, nextRunAt(company));
    if (at !== Infinity && (next === undefined || at < next.at)) {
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
  yield* copyQueued(next.company, now);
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
  const key = `${tenantId}|${legalEntityId}`;
  const known = companies.get(key);
  const credentials: Credentials = { admission, context: yield* Effect.context() };
  if (known !== undefined) {
    known.credentials = credentials;
    known.failures = 0;
    known.retryAt = 0;
    return Option.some(known);
  }
  const company: Company = {
    changed: Latch.makeUnsafe(),
    credentials,
    failures: 0,
    following: false,
    jobs: new Map(),
    key,
    legalEntityId,
    queue: new Map(),
    retryAt: 0,
    tenantId,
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
    if (companies.values().some(({ failures }) => failures > 0)) {
      yield* companyOf(admission);
      yield* startTargeted;
    }
  }).pipe(Effect.onExit(logCopyExit('credentials not renewed')), Effect.forkDetach, Effect.asVoid);

// A busy sender can read continuously during rollout. The first read only starts the quiet period;
// no timer or pending admission can start a sweep. A failed run consumes its slot too.
const FULL_INTERVAL_MS = Duration.toMillis(Duration.hours(24));
export const scheduleSymmyMerchandiseCopy = (admission: SymmyIngressAdmission): Effect.Effect<void> =>
  Effect.gen(function* scheduleFullCopy() {
    const write = yield* selectRoute(admission, 'productsBatch');
    if (write.legalEntityId === undefined || !enrolledForImport(write)) {
      return;
    }
    const key = `${String(write.tenantId)}|${String(write.legalEntityId)}`;
    const { full } = yield* copyProcessState;
    const now = yield* Clock.currentTimeMillis;
    const eligible = full.eligibleAt.get(key);
    if (eligible === undefined) {
      full.eligibleAt.set(key, now + FULL_INTERVAL_MS);
      return;
    }
    if (full.running || now < eligible) {
      return;
    }
    full.eligibleAt.set(key, now + FULL_INTERVAL_MS);
    full.running = true;
    yield* copySymmyProductsToMerchandise(admission).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          full.running = false;
        }),
      ),
    );
  }).pipe(Effect.onExit(logCopyExit('full copy failed')), Effect.forkDetach, Effect.asVoid);

/**
 * The products jobs of accepted products imports, watched per company. The products of a job are copied once each, when
 * the job's status says every effect of the product settled: the copy then reads everything the job wrote, and
 * nothing of a job still in the queue is read or written. A commit names its company and never its job, and a job
 * settles its effect only after the owner's commit, so commits (and new jobs) only wake the watch, which reads the
 * statuses of the jobs that can have moved: the executor takes jobs in the order they were admitted, so it reads
 * oldest first and stops at the first ones still queued. While a job runs it reads again after a pause of 1 to 5
 * seconds that grows with the number of jobs, however many commits arrive.
 *
 * A job that stands still (an owner out of reach, a price that waits for its start) has the products that did
 * change copied as they are, and is asked again after a growing pause. A job whose status stays unreadable holds
 * nothing back either: its products are copied each time it is asked in vain.
 */
const STATUS_READS_AT_ONCE = 4;
/** The most job statuses one look at a company's jobs reads. */
const STATUS_READS = 16;
const STATUS_WAIT = '10 seconds';
/** Without a commit (its notification can be lost) the jobs are looked at this often. */
const IDLE_CHECK_MS = 30_000;
/** A job that did not move for this long stands still, running or at the head of the queue. */
const STILL_MS = 15_000;
/**
 * How long a job is watched. It normally leaves when its products are copied; the bound only has to outlast every job
 * that can still settle: its executor retries for up to 24.6 hours (60 attempts, at most 30 minutes apart) and lets a
 * price wait 24 hours. A job past it is named in the log and left to the full sweep.
 */
const WATCH_MS = Duration.toMillis(Duration.hours(26));
/** The longest pause before a job that stands still, and one whose status cannot be read, is asked again. */
const LONGEST_REST = Duration.toMillis(Duration.minutes(1));
const LONGEST_UNREADABLE_REST = Duration.toMillis(Duration.hours(1));
/** A status that cannot be read this many times in a row no longer holds the job's products back. */
const UNREADABLE_READS = 3;
const checkPause = (jobs: number) => Math.min(5000, 1000 * Math.max(1, Math.ceil(jobs / STATUS_READS_AT_ONCE)));

type JobStatus = Effect.Success<ReturnType<typeof executeSymmyJobStatusWithAuthorization>>;
type JobEffects = NonNullable<JobStatus['items']>[number]['effects'];
const ACCEPTED: ReadonlySet<string> = new Set(['accepted_change', 'accepted_no_change', 'duplicate']);
/** An effect that can still change its owner: not answered yet, or an owner out of reach that is asked again. */
const OPEN: ReadonlySet<string> = new Set(['executing', 'indeterminate', 'unavailable', 'waiting']);
const acceptedOf = (effects: JobEffects | undefined) =>
  effects?.filter(({ status }) => ACCEPTED.has(status)).length ?? 0;

/** The job poll's own read (GET /jobs/{id}), with the integration's unscoped assertion. */
const readJobStatus = Effect.fn('SymmyMerchandiseCopy.jobStatus')(function* jobStatus(
  jobId: string,
  { admission }: Credentials,
) {
  if (admission.acquireOwnerAssertion === undefined) {
    return yield* Effect.fail(symmyUnavailableProblem);
  }
  const payload = yield* Schema.decodeUnknownEffect(SymmyJobStatusRequestSchema)({ jobId });
  const assertion = yield* admission.acquireOwnerAssertion({ audience: INTEGRATION_AUDIENCE });
  const baseUrl = yield* resolveSymmyOwnerReleaseBase(assertion.apiBaseUrl, INTEGRATION_AUDIENCE);
  return yield* executeSymmyJobStatusWithAuthorization(
    payload,
    `Bearer ${Redacted.value(assertion.assertion)}`,
    yield* newRequestIdentifier(admission),
    { baseUrl, compositionRevision: assertion.compositionRevision },
  );
});

/** The job is asked again after a pause of 2 s, doubled each time in a row. */
const restJob = (job: WatchedJob, now: number, longest = LONGEST_REST) => {
  job.rests += 1;
  job.checkAt = now + Math.min(longest, 2000 * 2 ** (job.rests - 1));
};

/** Notes how far a status read found the job; whether it stands still. */
const noteProgress = (job: WatchedJob, accepted: number, now: number) => {
  if (job.movedAt === null || accepted !== job.accepted) {
    job.accepted = accepted;
    job.movedAt = now;
    job.rests = 0;
  }
  const still = now - job.movedAt >= STILL_MS;
  if (still) {
    restJob(job, now);
  }
  return still;
};

/**
 * Queues the products of a started job that are due: those whose every effect settled leave the job, and when the job
 * stands still those with something new are queued as they are and stay. The status names the job's products in request
 * order, and that of a request's first job those of the whole request, its own first.
 */
const queueSettled = (company: Company, job: WatchedJob, status: JobStatus, now: number) => {
  const items = status.items ?? [];
  const completed = status.phase.startsWith('completed');
  const progressOf = (products: readonly WatchedProduct[]) =>
    products.reduce((count, { index }) => count + acceptedOf(items[index]?.effects), 0);
  const still = noteProgress(job, progressOf(job.products), now);
  const open: WatchedProduct[] = [];
  for (const product of job.products) {
    const effects = items[product.index]?.effects;
    const news = acceptedOf(effects);
    if (
      completed ||
      (status.phase !== 'blocked' && effects !== undefined && effects.every((effect) => !OPEN.has(effect.status)))
    ) {
      queueProducts(company, [product.codes]);
    } else {
      if (still && news > product.copied) {
        queueProducts(company, [product.codes]);
        product.copied = news;
      }
      open.push(product);
    }
  }
  job.accepted = progressOf(open);
  job.products = open;
};

/** Reads the status of one job and queues what it says is due. Never fails. */
const checkJob = Effect.fn('SymmyMerchandiseCopy.checkJob')(function* checkWatchedJob(
  company: Company,
  job: WatchedJob,
) {
  const { credentials } = job;
  const exit = yield* readJobStatus(job.jobId, credentials).pipe(
    Effect.timeout(STATUS_WAIT),
    Effect.provideContext(credentials.context),
    Effect.exit,
  );
  const now = yield* Clock.currentTimeMillis;
  if (Exit.isFailure(exit)) {
    job.credentials = company.credentials;
    restJob(job, now, LONGEST_UNREADABLE_REST);
    const copied = job.rests >= UNREADABLE_READS;
    if (copied) {
      queueProducts(
        company,
        job.products.map(({ codes }) => codes),
      );
    }
    yield* Console.error(
      `${LOG} job ${job.jobId} status unreadable, asked again; its ${String(job.products.length)} products ` +
        `${copied ? 'are copied as they are' : 'wait'}: ${describe(exit.cause)}`,
    );
    return 'resting' as const;
  }
  const status = exit.value;
  if (status.phase === 'admitted') {
    noteProgress(job, 0, now);
    return 'queued' as const;
  }
  queueSettled(company, job, status, now);
  if (job.products.length === 0) {
    company.jobs.delete(job.jobId);
  }
  return job.products.length > 0 && job.checkAt <= now ? ('running' as const) : ('resting' as const);
});

/** Looks at the company's jobs that can have moved; whether one of them is running. */
const checkJobs = Effect.fn('SymmyMerchandiseCopy.checkJobs')(function* checkWatchedJobs(company: Company) {
  const now = yield* Clock.currentTimeMillis;
  yield* Effect.forEach(
    [...company.jobs.values()].filter(({ until }) => until <= now),
    (job) => {
      company.jobs.delete(job.jobId);
      return Console.error(
        `${LOG} job ${job.jobId} did not settle while it was watched, ${String(job.products.length)} products are ` +
          'left to the next import or full sweep',
      );
    },
    { concurrency: 1, discard: true },
  );
  const due = [...company.jobs.values()].filter(({ checkAt }) => checkAt <= now).slice(0, STATUS_READS);
  let queued = false;
  let running = false;
  yield* Effect.forEach(
    EffectArray.chunksOf(due, STATUS_READS_AT_ONCE),
    Effect.fnUntraced(function* checkOldest(jobs) {
      if (queued) {
        return;
      }
      const found = yield* Effect.forEach(jobs, (job) => checkJob(company, job), { concurrency: STATUS_READS_AT_ONCE });
      queued = found.includes('queued');
      running ||= found.includes('running');
    }),
    { concurrency: 1, discard: true },
  );
  if (company.queue.size > 0) {
    yield* startTargeted;
  }
  return running;
});

/** How long to wait for a commit: at most until the first job that stands still is asked again. */
const idleWait = ({ jobs }: Company, now: number) => {
  let wait = IDLE_CHECK_MS;
  for (const { checkAt } of jobs.values()) {
    if (checkAt > now) {
      wait = Math.min(wait, checkAt - now);
    }
  }
  return wait;
};

/** Follows the company's jobs until none is left. */
const followJobs = (company: Company): Effect.Effect<void> =>
  Effect.suspend(() => {
    let running = false;
    return Effect.whileLoop({
      body: Effect.fnUntraced(function* followOnce() {
        if (!running) {
          const now = yield* Clock.currentTimeMillis;
          yield* company.changed.await.pipe(Effect.timeoutOption(idleWait(company, now)));
        }
        yield* company.changed.close;
        running = yield* checkJobs(company);
        yield* Effect.sleep(checkPause(company.jobs.size));
      }),
      step: Fn.constVoid,
      while: () => {
        company.following = company.jobs.size > 0;
        return company.following;
      },
    });
  }).pipe(
    Effect.onExit((exit) => {
      if (Exit.isFailure(exit)) {
        company.following = false;
      }
      return logCopyExit('watch of the products jobs stopped; the next commit starts it again')(exit);
    }),
  );

/** The company's jobs may have moved: they are looked at now, or right after the pause of the last look. */
const wakeJobs = Effect.fn('SymmyMerchandiseCopy.wakeJobs')(function* wakeWatchedJobs(company: Company) {
  if (company.jobs.size === 0) {
    return;
  }
  yield* company.changed.open;
  if (!company.following) {
    company.following = true;
    yield* Effect.forkDetach(followJobs(company));
  }
});

/** Re-prove the company on every page, outside the request's route selection. */
const readRecoveryPage = Effect.fn('SymmyMerchandiseCopy.recoveryPage')(function* readRecoveryPage(
  admission: SymmyIngressAdmission,
  company: Company,
  input: SymmyCopyRecoveryRequest,
) {
  const route = yield* selectRoute(admission, 'productsBatch');
  if (
    admission.acquireOwnerAssertion === undefined ||
    !enrolledForImport(route) ||
    route.tenantId !== company.tenantId ||
    route.legalEntityId !== company.legalEntityId
  ) {
    return yield* Effect.fail(symmyUnavailableProblem);
  }
  const assertion = yield* admission.acquireOwnerAssertion({
    audience: INTEGRATION_AUDIENCE,
    legalEntityId: company.legalEntityId,
  });
  const baseUrl = yield* resolveSymmyOwnerReleaseBase(assertion.apiBaseUrl, INTEGRATION_AUDIENCE);
  return yield* executeSymmyCopyRecoveryWithAuthorization(
    input,
    `Bearer ${Redacted.value(assertion.assertion)}`,
    yield* newRequestIdentifier(admission),
    { baseUrl, compositionRevision: assertion.compositionRevision },
  );
});

/** A page can end in the middle of a job. Merge rather than replacing an import already being watched. */
const recoverPages = Effect.fn('SymmyMerchandiseCopy.recoverPages')(function* recoverPages(
  company: Company,
  credentials: Credentials,
  startedAt: number,
) {
  let input: SymmyCopyRecoveryRequest = { startedAt };
  let more = true;
  yield* Effect.whileLoop({
    body: Effect.fnUntraced(function* recoverPage() {
      const { items } = yield* readRecoveryPage(credentials.admission, company, input).pipe(
        asSymmyBackgroundRun,
        Effect.timeout(STATUS_WAIT),
        Effect.tapError(() => Console.error(`${LOG} recovery page unavailable`)),
        Effect.retry({ schedule: Schedule.exponential('1 second'), times: 7 }),
      );
      const until = (yield* Clock.currentTimeMillis) + WATCH_MS;
      for (const { codes, id, index, route, settledAt } of items) {
        if (route === 'productsBatch' && Option.isNone(settledAt)) {
          const existing = company.jobs.get(id);
          const product = { codes, copied: 0, index };
          if (existing === undefined) {
            company.jobs.set(id, {
              accepted: 0,
              checkAt: 0,
              credentials,
              jobId: id,
              movedAt: null,
              products: [product],
              rests: 0,
              until,
            });
          } else if (!existing.products.some((entry) => entry.index === index)) {
            existing.products = [...existing.products, product];
          }
        }
      }
      queueProducts(
        company,
        items.map(({ codes }) => codes),
      );
      yield* startTargeted;
      yield* wakeJobs(company);
      return items.length === 200 ? items.at(-1) : undefined;
    }),
    step: (last: SymmyCopyRecoveryRequest['after']) => {
      more = last !== undefined;
      if (last !== undefined) {
        input = { after: { id: last.id, index: last.index, route: last.route }, startedAt };
      }
    },
    while: () => more,
  });
});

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
    yield* recoverPages(
      company,
      { admission, context: yield* Effect.context() },
      process.startedAt ?? (yield* Clock.currentTimeMillis),
    ).pipe(
      // The next verified request starts it again: an owner that is busy after a restart must not end the catch-up.
      Effect.onError(() => Effect.sync(() => process.recovered.delete(company.key))),
    );
  }).pipe(Effect.onExit(logCopyExit('interrupted copies not recovered')), Effect.forkDetach, Effect.asVoid);

const OWNER_MODULES: ReadonlySet<string> = new Set([CATALOG_MODULE_ID, 'commerce.inventory', 'commerce.pricing']);

/** A committed change: a Catalog, Pricing or Inventory commit of a company wakes the watch of its jobs. */
const wakeOnOwnerCommit = (change: LiveChange): Effect.Effect<void> =>
  change.moduleKeys.some((key) => OWNER_MODULES.has(key))
    ? Effect.gen(function* wakeCommitted() {
        const { companies } = yield* copyProcessState;
        const concerned = [...companies.values()].filter(
          ({ legalEntityId, tenantId }) =>
            tenantId === change.tenantId && (change.legalEntityId === null || change.legalEntityId === legalEntityId),
        );
        yield* Effect.forEach(concerned, wakeJobs, { concurrency: 1, discard: true });
      })
    : Effect.void;

/** Every watched job is due now, however long it stood still. */
const wakeAll = Effect.gen(function* wakeAllCompanies() {
  const { companies } = yield* copyProcessState;
  for (const { jobs } of companies.values()) {
    for (const job of jobs.values()) {
      job.checkAt = 0;
    }
  }
  yield* Effect.forEach([...companies.values()], wakeJobs, { concurrency: 1, discard: true });
});

/**
 * Feeds every committed change to the watched jobs for as long as the Shell runs; after a lost change tail (changes
 * may have been missed) every open job is looked at again.
 */
export const SymmyMerchandiseCopyLive = Layer.effectDiscard(
  Effect.gen(function* followOwnerCommits() {
    const hub = yield* LiveChangeHub;
    const process = yield* copyProcessState;
    process.startedAt ??= yield* Clock.currentTimeMillis;
    // One follower per process: another Shell runtime of the process (the root route handler) adds none, so a commit
    // wakes the watch once.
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
      yield* Effect.forkScoped(hub.follow({ publish: wakeOnOwnerCommit, resetAll: wakeAll }));
    }
  }),
);

/**
 * After an accepted products import: its job is watched and its products (their codes, in request order) are copied as
 * they settle, whether or not anyone polls the job. Never fails and never waits.
 */
export const copySymmyProductsOnCommit = (
  admission: SymmyIngressAdmission,
  jobId: string,
  products: readonly (readonly string[])[],
): Effect.Effect<void> =>
  Effect.gen(function* watchImport() {
    const watched = products.flatMap((codes, index) => (codes.length === 0 ? [] : [{ codes, copied: 0, index }]));
    if (watched.length === 0) {
      return;
    }
    const until = (yield* Clock.currentTimeMillis) + WATCH_MS;
    const company = yield* companyOf(admission);
    if (Option.isNone(company)) {
      return;
    }
    const { credentials, jobs } = company.value;
    jobs.set(jobId, {
      accepted: 0,
      checkAt: 0,
      credentials,
      jobId,
      movedAt: null,
      products: watched,
      rests: 0,
      until,
    });
    yield* wakeJobs(company.value);
  }).pipe(
    Effect.onExit(logCopyExit(`job ${jobId} is not watched, its products are left to the next import or full sweep`)),
    Effect.forkDetach,
    Effect.asVoid,
  );

/**
 * After a job poll found a products job completed: its products not copied since they settled are queued at once, and
 * every other watched job is looked at again (the first job of a request answers for all of them). Never fails and
 * never waits.
 */
export const copySymmyJobOnCompleted = (jobId: string): Effect.Effect<void> =>
  Effect.gen(function* copyCompletedJob() {
    const { companies } = yield* copyProcessState;
    for (const company of companies.values()) {
      const job = company.jobs.get(jobId);
      if (job !== undefined) {
        queueProducts(
          company,
          job.products.map(({ codes }) => codes),
        );
        company.jobs.delete(jobId);
      }
    }
    yield* startTargeted;
    yield* wakeAll;
  }).pipe(Effect.onExit(logCopyExit(`job ${jobId} was not copied`)), Effect.forkDetach, Effect.asVoid);

/** After an accepted stock import: the products of its items are queued at once. Never fails and never waits. */
export const copySymmyStockToMerchandise = (
  admission: SymmyIngressAdmission,
  itemKeys: readonly string[],
): Effect.Effect<void> =>
  Effect.gen(function* copyStock() {
    if (itemKeys.length === 0) {
      return;
    }
    const company = yield* companyOf(admission);
    if (Option.isSome(company)) {
      queueProducts(
        company.value,
        itemKeys.map((itemKey) => [itemKey]),
      );
      yield* startTargeted;
    }
  }).pipe(
    Effect.onExit(
      logCopyExit(`stock of ${String(itemKeys.length)} items was not copied, left to the next import or full sweep`),
    ),
    Effect.forkDetach,
    Effect.asVoid,
  );
