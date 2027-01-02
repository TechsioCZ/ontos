import { BigDecimal, Option, Result } from 'effect';
import {
  applyStockDelta,
  checkedStockDelta,
  firstOrderableQuantity,
  normalizeQuantity,
} from '@app/merchandise-storefront-contracts/order-quantity';
import { shownGrossOf } from '../../shared/domain/unit-price.ts';
// Stock levels and the derived product/variant record (availability, gross price, stock value). Pure; the
// store keeps the levels as columns, in-memory callers derive them from the movement ledger.
import type { MerchandiseState } from '../../shared/apis/records.ts';
import { isRealVariant } from '@app/merchandise-storefront-contracts/merchandise-model';
import type {
  Availability,
  Product,
  ProductRecord,
  ProductVariant,
  StockMovement,
  VariantRecord,
} from '@app/merchandise-storefront-contracts/merchandise-model';
import { heldRateOf } from './tax-rates.ts';
import type { HeldProductRates, SellableVatRates } from './tax-rates.ts';

/** Stock on hand of one product: the ledger total and each variant's own sum. */
export interface StockLevels {
  readonly total: number;
  readonly variants: ReadonlyMap<string, number>;
}

/** Levels of one product from its ledger movements (other products' movements are ignored). */
export const stockLevelsOf = (movements: readonly StockMovement[], productId: string): StockLevels => {
  let total = 0;
  const variants = new Map<string, number>();
  for (const movement of movements) {
    if (movement.productId !== productId) {
      continue;
    }
    total = applyStockDelta(total, movement.delta);
    if (movement.variantId !== undefined) {
      variants.set(movement.variantId, applyStockDelta(variants.get(movement.variantId) ?? 0, movement.delta));
    }
  }
  return { total, variants };
};

/** Fold the actual ordered writes from each product's baseline; both balances must fit the native number. */
export const foldStockMovements = (
  movements: readonly Pick<StockMovement, 'delta' | 'productId' | 'variantId'>[],
  initial: (productId: string) => StockLevels | undefined,
) => {
  const changes = new Map<string, { total: number; touchedVariants: Set<string>; variants: Map<string, number> }>();
  for (const { delta, productId, variantId } of movements) {
    const previous = changes.get(productId);
    const stock = previous ?? initial(productId);
    const total = checkedStockDelta(stock?.total ?? 0, delta);
    const variant = variantId === undefined ? total : checkedStockDelta(stock?.variants.get(variantId) ?? 0, delta);
    if (Option.isNone(total) || Option.isNone(variant)) {
      return Result.fail('Stock balance cannot be represented at six decimal places');
    }
    if (total.value < 0 || variant.value < 0) {
      return Result.fail('Stock cannot go below zero');
    }
    const variants = previous === undefined ? new Map(stock?.variants) : previous.variants;
    const touchedVariants = previous?.touchedVariants ?? new Set<string>();
    if (variantId !== undefined) {
      variants.set(variantId, variant.value);
      touchedVariants.add(variantId);
    }
    changes.set(productId, { total: total.value, touchedVariants, variants });
  }
  return Result.succeed(changes);
};

export const sumOf = <T>(items: readonly T[], amount: (item: T) => number) => {
  let total = 0;
  for (const item of items) {
    total += amount(item);
  }
  return total;
};

/** Stock on hand is the signed sum of the ledger. Negative values are a bug the command logic must prevent. */
export const stockOnHandOf = (movements: readonly StockMovement[], productId: Product['id']) => {
  let onHand = 0;
  for (const movement of movements) {
    if (movement.productId === productId) {
      onHand = applyStockDelta(onHand, movement.delta);
    }
  }
  return onHand;
};

/** Stock of one variant: the signed sum of its ledger movements. */
export const variantStockOf = (movements: readonly StockMovement[], productId: Product['id'], variantId: string) => {
  let onHand = 0;
  for (const movement of movements) {
    if (movement.productId === productId && movement.variantId === variantId) {
      onHand = applyStockDelta(onHand, movement.delta);
    }
  }
  return onHand;
};

/** The movements of one product, and those of each of its variants, in ledger order. */
export interface ProductLedger {
  readonly movements: readonly StockMovement[];
  /** The movements of the variant, or those that name none. */
  readonly ofVariant: (variantId: StockMovement['variantId']) => readonly StockMovement[];
}

/** The ledger of one product, from one pass over `movements`. */
export const productLedgerOf = (movements: readonly StockMovement[], productId: Product['id']): ProductLedger => {
  const own = movements.filter((movement) => movement.productId === productId);
  const byVariant = Map.groupBy(own, ({ variantId }) => variantId);
  return { movements: own, ofVariant: (variantId) => byVariant.get(variantId) ?? [] };
};

/**
 * Availability for a sellable unit. Untracked stock is UNKNOWN (never silently „skladem“). Stock below the unit's first
 * orderable quantity (its minimum rounded up to whole packages, {@link firstOrderableQuantity}) cannot be bought, so it
 * is OUT_OF_STOCK: 6 pieces of a unit sold in packages of 10 are not „skladem“. Checkout refuses the same quantities.
 */
export const availabilityOf = (input: {
  readonly active: boolean;
  readonly firstOrderable: number;
  readonly stock: number;
  readonly stockTracked: boolean;
  readonly threshold: number;
}): Availability => {
  if (!input.active) {
    return 'OUT_OF_STOCK';
  }
  if (!input.stockTracked) {
    return 'UNKNOWN';
  }
  const stock = normalizeQuantity(input.stock);
  if (stock <= 0 || stock < input.firstOrderable) {
    return 'OUT_OF_STOCK';
  }
  return stock <= input.threshold ? 'LOW_STOCK' : 'IN_STOCK';
};

const availabilityRank = {
  IN_STOCK: 3,
  LOW_STOCK: 2,
  OUT_OF_STOCK: 0,
  UNKNOWN: 1,
} satisfies Readonly<Record<Availability, number>>;

export const realVariantsOf = (product: Product) => (product.variants ?? []).filter(isRealVariant);

/** Whether the Catalog variant waits for its price (`priceHold`). */
const lacksPrice = (hold: Product['priceHold'], catalogVariantId: Product['catalogVariantId']): boolean =>
  catalogVariantId !== undefined && hold?.catalogVariantIds.includes(catalogVariantId) === true;

/** Whether the shop may show and sell a variant of a row with that hold: it is active and has its price. */
export const isOfferedVariant = (
  hold: Product['priceHold'],
  { active, catalogVariantId }: Pick<ProductVariant, 'active' | 'catalogVariantId'>,
): boolean => active !== false && !lacksPrice(hold, catalogVariantId);

/**
 * Whether the shop has a price to sell the product at: that of an offered variant, or its own when it has none. Catalog
 * variants count before their first price comes: a product that became a group never sells at the price it had alone.
 */
export const hasOfferedPrice = (product: Product): boolean => {
  const variants = realVariantsOf(product);
  const isGroup =
    variants.length > 0 || (product.variants ?? []).some(({ catalogVariantId }) => catalogVariantId !== undefined);
  return isGroup
    ? variants.some((variant) => variant.priceMinor > 0 && isOfferedVariant(product.priceHold, variant))
    : product.currentPriceMinor > 0 && !lacksPrice(product.priceHold, product.catalogVariantId);
};

/** One sellable variant as its product prices and stocks it, at the product's one rate ({@link productRateOf}). */
export const toVariantRecord = (
  product: Product,
  variant: ProductVariant & { readonly id: VariantRecord['id']; readonly priceMinor: number },
  stored: number,
  rate: number | undefined,
): VariantRecord => {
  const stockOnHand = normalizeQuantity(stored);
  const active = product.active && variant.active !== false;
  const grossPriceMinor = shownGrossOf(variant, variant.priceMinor, rate);
  // Staff edit the raw variants. Their ERP ownership flags are not fields of a derived variant record.
  const {
    catalogVariantId: _catalogVariant,
    sourceLength: _lengthOwnership,
    sourcePriceTiers: _tierOwnership,
    sourceUnitOwned: _unitOwnership,
    sourceWeight: _weightOwnership,
    ...fields
  } = variant;
  const record: VariantRecord = {
    ...fields,
    active: variant.active !== false,
    attributes: variant.attributes,
    availability: availabilityOf({
      active,
      // The variant's own minimum and package, exactly as checkout reads them (never the product's).
      firstOrderable: firstOrderableQuantity(variant),
      stock: stockOnHand,
      stockTracked: product.stockTracked !== false,
      threshold: product.lowStockThreshold,
    }),
    id: variant.id,
    name: variant.name,
    priceHistory: variant.priceHistory ?? [],
    priceMinor: variant.priceMinor,
    sku: variant.sku ?? `${product.sku}-${variant.id}`,
    stockOnHand,
    unit: variant.unit ?? variant.sourceUnit ?? product.unit,
  };
  return grossPriceMinor === undefined ? record : { ...record, grossPriceMinor };
};

/**
 * The one rate a product's prices use: its held rate while it has one (a reduced product migrated at 10 % keeps
 * selling at 10 % until Tax first prices its company), otherwise the rate its classification sells at. The displayed gross, the
 * label and an order line all take this rate.
 */
export const productRateOf = (
  product: Pick<Product, 'id' | 'taxClassificationCode'>,
  rates: SellableVatRates,
  held: HeldProductRates,
): number | undefined => heldRateOf(held, product) ?? rates[product.taxClassificationCode];

/**
 * Replenishment is a product-level policy: alert only below a positive product minimum.
 * Variant availability stays truthful even when the product is catalogue-only (minimum zero).
 * Products with real variants derive value, availability and the lowest active price from those variants.
 * A price stored without its gross gets one at the product's rate ({@link productRateOf}).
 * A variant that waits for its price is shown as an inactive one.
 */
export const toProductRecord = (
  { offSaleBy: _by, priceHold, symmyStock: _stock, ...product }: Product,
  stock: StockLevels,
  rates: SellableVatRates,
  held: HeldProductRates,
): ProductRecord => {
  const stockOnHand = normalizeQuantity(stock.total);
  const rate = productRateOf(product, rates, held);
  const variants = realVariantsOf(product).map((variant) =>
    toVariantRecord(
      product,
      { ...variant, active: isOfferedVariant(priceHold, variant) },
      stock.variants.get(variant.id) ?? 0,
      rate,
    ),
  );
  if (variants.length === 0) {
    const grossPriceMinor = shownGrossOf(product, product.currentPriceMinor, rate);
    const record: ProductRecord = {
      ...product,
      availability: availabilityOf({
        active: product.active,
        firstOrderable: firstOrderableQuantity(product),
        stock: stockOnHand,
        stockTracked: product.stockTracked !== false,
        threshold: product.lowStockThreshold,
      }),
      lowStock: product.lowStockThreshold > 0 && stockOnHand < product.lowStockThreshold,
      stockOnHand,
      stockValueMinor: Math.round(stockOnHand * product.currentPriceMinor),
    };
    return grossPriceMinor === undefined ? record : { ...record, grossPriceMinor };
  }
  const sellable = variants.filter((variant) => variant.active);
  let best: Availability = 'OUT_OF_STOCK';
  for (const variant of sellable) {
    if (availabilityRank[variant.availability] > availabilityRank[best]) {
      best = variant.availability;
    }
  }
  // Subtract the exact variant sum before converting; the intermediate sum is not a native balance.
  const variantStock = BigDecimal.sumAll(variants.map((variant) => BigDecimal.fromNumberUnsafe(variant.stockOnHand)));
  const unassignedStock = BigDecimal.fromNumberUnsafe(stockOnHand).pipe(
    BigDecimal.subtract(variantStock),
    BigDecimal.toNumberUnsafe,
  );
  const grossPrices = (sellable.length > 0 ? sellable : variants).flatMap((variant) =>
    variant.grossPriceMinor === undefined ? [] : [variant.grossPriceMinor],
  );
  // A product with variants sells only at its variants' prices: its price including VAT is their lowest, or none when
  // no variant has one yet; never a gross stored on the product itself.
  const { grossPriceMinor: _own, ...unpriced } = product;
  const record: ProductRecord = {
    ...unpriced,
    availability: product.active ? best : 'OUT_OF_STOCK',
    lowStock: product.lowStockThreshold > 0 && stockOnHand < product.lowStockThreshold,
    stockOnHand,
    stockValueMinor: Math.round(
      sumOf(variants, (variant) => variant.stockOnHand * variant.priceMinor) +
        unassignedStock * product.currentPriceMinor,
    ),
    variantRecords: variants,
  };
  return grossPrices.length === 0 ? record : { ...record, grossPriceMinor: Math.min(...grossPrices) };
};

/** All product records of one state; movements are partitioned once so large catalogs stay linear. */
export const computeProductRecords = (
  state: MerchandiseState,
  rates: SellableVatRates,
  held: HeldProductRates,
): readonly ProductRecord[] => {
  const byProduct = new Map<string, StockMovement[]>();
  for (const movement of state.movements) {
    const bucket = byProduct.get(movement.productId) ?? [];
    bucket.push(movement);
    byProduct.set(movement.productId, bucket);
  }
  return state.products.map((product) =>
    toProductRecord(product, stockLevelsOf(byProduct.get(product.id) ?? [], product.id), rates, held),
  );
};
