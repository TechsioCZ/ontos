"use client";

import { readSearchQuery } from "@app/merchandise-storefront-contracts/search-text";
import { cartPurchaseTerms } from "@/ontos/purchase-constraints";

import { memo, useEffect, useId, useMemo, useState } from "react";
import { Button } from "@techsio/ui-kit/atoms/button";
import { NumericInput } from "@techsio/ui-kit/atoms/numeric-input";
import { Table } from "@techsio/ui-kit/organisms/table";
import { ProductVariantLink } from "@/components/product-variant-link";
import { StockLocations } from "@/components/stock-locations";
import type { ProductVariantList } from "@/features/cart/product-variants-context";
import { useProductVariants } from "@/features/cart/product-variants-context";

import { useCart } from "@/features/cart/cart-provider";
import {
  useBackorders,
  useDictionary,
  useFormatPrice,
  useMarket,
  useMoney,
} from "@/ontos/market-context";
import type { Dictionary } from "@/i18n";
import { priceUnavailableText } from "@/lib/format";
import { displayedAmounts } from "@/lib/product-price";
import {
  getProductStockStatus,
  itemStockLabel,
  showsWarehouseDetails,
  stockStatusLabel,
} from "@/lib/product-stock";
import { getVariantRangeFilters } from "@app/merchandise-storefront-contracts/variant-ranges";
import type { NumericRange } from "@app/merchandise-storefront-contracts/variant-ranges";
import { useStockLimit } from "./stock-limit";
import { VariantRangeFilter } from "./variant-range-filter";
import { matchesProductVariantSearch } from "@/lib/product-variant-search";
import {
  getLineTotal,
  getMaximumOrderQuantity,
  getPackageQuantityConstraints,
  getPackagePurchaseQuantity,
  normalizeOrderQuantity,
  typedOrderQuantity,
  salesUnitLabel,
} from "@/features/cart/cart-state";
import type { CartItemSnapshot } from "@/features/cart/cart-state";
import type {
  CatalogPriceTier,
  CatalogPurchaseProduct,
  CatalogPurchaseVariant,
} from "@/ontos/catalog-types";
import {
  compareVariants,
  formatVariantLabel,
  VARIANT_PAGE_SIZE,
} from "@/lib/product-variant-table";
import type { VariantTablePage } from "@/lib/product-variant-table";

import {
  AKROS_CUT_PILOT,
  MAX_CUT_PIECES,
  quantityTierForQuantity,
} from "@app/merchandise-storefront-contracts/merchandise-model";
import { ProductCutting } from "./product-cutting";

export interface CuttingSettings {
  cuttingNetMinorPerCut?: number;
  maximumPieces?: number;
  minimumLengthMm: number;
  productionLengthMm: number;
  stepMm: number;
}

const configuredCutting = (variant: CatalogPurchaseVariant | undefined, enabled: boolean) =>
  enabled && variant?.unit === "m" && variant.cutting?.enabled === true
    ? { ...variant.cutting, maximumPieces: MAX_CUT_PIECES }
    : undefined;

interface ProductPurchaseFormProps {
  allowConfiguredCutting?: boolean;
  cuttingSettings?: CuttingSettings;
  initialVariantSearch?: string;
  product: CatalogPurchaseProduct;
  variant?: CatalogPurchaseVariant;
  /** A long table: the server sent its first page; filters, pages and search read every variant on demand. */
  variantPage?: VariantTablePage;
  /** Every variant of the table, or only its first page when `variantPage` is set. */
  variants?: CatalogPurchaseVariant[];
}

const noVariants: CatalogPurchaseVariant[] = [];

const getProductCartItem = (
  product: CatalogPurchaseProduct,
  variant?: CatalogPurchaseVariant,
  backorders = false,
): CartItemSnapshot => {
  const purchaseItem = variant ?? product;
  const unitWeightKg = variant ? variant.sourceNetWeight : product.netWeight;
  const item: CartItemSnapshot = {
    imageAlt: product.imageAlt,
    imageSrc: variant?.imageSrc ?? product.imageSrc,
    ...cartPurchaseTerms(purchaseItem, backorders),
    name: product.name,
    priceExcludingVatMinor: (variant?.priceTiers ?? product.detail.priceTiers).find(
      (tier) => tier.priceMinor === purchaseItem.priceMinor,
    )?.priceExcludingVatMinor,
    priceMinor: purchaseItem.priceMinor,
    productId: product.id,
    sku: purchaseItem.sku,
    slug: product.slug,
    unit: purchaseItem.unit,
    variantId: variant?.id,
    variantLabel: variant ? formatVariantLabel(variant) : undefined,
    vatRate: product.vatRate,
  };
  if (purchaseItem.customerPrice !== undefined) {
    item.yourPrice = true;
  }
  // kg per sales unit from the source feed; an absent or zero weight remains unknown.
  if (unitWeightKg !== undefined && unitWeightKg !== 0 && !Number.isNaN(unitWeightKg)) {
    item.unitWeightKg = unitWeightKg;
  }
  return item;
};

const isPurchaseUnavailable = (item: CatalogPurchaseProduct | CatalogPurchaseVariant) =>
  item.priceMinor <= 0 ||
  (item.priceUnavailableReason !== undefined && item.priceUnavailableReason !== "") ||
  item.availabilityUnknown === true;

/** A buy button waits for the restored cart: until then the server-rendered button has no click handler. */
const isBuyDisabled = ({
  adding,
  item,
  maximum,
  ready,
  validQuantity,
}: {
  adding: boolean;
  item: CatalogPurchaseProduct | CatalogPurchaseVariant;
  maximum: number;
  ready: boolean;
  validQuantity: boolean;
}) => !ready || adding || maximum <= 0 || !validQuantity || isPurchaseUnavailable(item);

const purchaseAmount = (value: number, locale: string) =>
  value.toLocaleString(locale, { maximumFractionDigits: 6 });

const orderQuantityError = (
  quantity: number,
  minimum: number,
  step: number,
  unit: string,
  cs: Dictionary,
  locale: string,
) => {
  const format = (value: number) => purchaseAmount(value, locale);
  if (!Number.isFinite(quantity)) {
    return cs.product.quantityRequired;
  }
  if (quantity < minimum) {
    return cs.product.quantityMinimum(format(minimum), unit);
  }
  const lower = Number((Math.floor(quantity / step) * step).toFixed(6));
  const upper = Number((Math.ceil(quantity / step) * step).toFixed(6));
  return cs.product.quantityMultiple(format(step), unit, format(lower), format(upper));
};

interface VariantOrderControlProps {
  initialQuantity?: number;
  mode: "minimum" | "package";
  product: CatalogPurchaseProduct;
  variant?: CatalogPurchaseVariant;
}

const getVariantOrderConstraints = ({
  backorders,
  mode,
  product,
  variant,
}: VariantOrderControlProps & { backorders: boolean }) => {
  const item = getProductCartItem(product, variant, backorders);
  const isPackage = mode === "package";
  const offer = variant ?? product;
  const sourcePackageQuantity = offer.packageQuantity ?? offer.minimumQuantity;
  const packageQuantity = backorders
    ? sourcePackageQuantity
    : getPackagePurchaseQuantity(item, sourcePackageQuantity);
  const isAdjustedPackage = isPackage && packageQuantity !== sourcePackageQuantity;
  const countsPackages = isPackage && !isAdjustedPackage;
  const packageConstraints = getPackageQuantityConstraints(item, packageQuantity, backorders);
  let maximum = getMaximumOrderQuantity(item, backorders);
  let minimum = offer.minimumQuantity;
  let step = offer.quantityStep ?? offer.minimumQuantity;
  if (isAdjustedPackage) {
    maximum = Math.round(packageConstraints.max * packageQuantity * 1_000_000) / 1_000_000;
    minimum = Math.round(packageConstraints.min * packageQuantity * 1_000_000) / 1_000_000;
    step = packageConstraints.step * packageQuantity;
  } else if (isPackage) {
    ({ max: maximum, min: minimum, step } = packageConstraints);
  }
  return {
    backorders,
    countsPackages,
    isAdjustedPackage,
    isPackage,
    item,
    label: variant ? formatVariantLabel(variant) : product.name,
    maximum,
    minimum,
    mismatch: backorders && countsPackages && step > 1,
    offer,
    packageQuantity,
    priceTiers: variant?.priceTiers ?? product.detail.priceTiers,
    step,
  };
};

const validateVariantOrder = (
  constraints: ReturnType<typeof getVariantOrderConstraints>,
  selectedQuantity: number,
) => {
  const { countsPackages, item, maximum, minimum, packageQuantity } = constraints;
  const quantityToAdd = countsPackages
    ? Math.round(Math.max(selectedQuantity, 1) * packageQuantity * 1_000_000) / 1_000_000
    : selectedQuantity;
  const validQuantity =
    Number.isFinite(selectedQuantity) &&
    selectedQuantity >= minimum &&
    selectedQuantity <= maximum &&
    (!countsPackages || Number.isInteger(selectedQuantity)) &&
    normalizeOrderQuantity(item, quantityToAdd, constraints.backorders) === quantityToAdd;
  return { quantityToAdd, validQuantity };
};

/** Only locally fulfilled items use physical stock as the order limit. */
const StockLimitNotice = ({ item }: { item: CartItemSnapshot }) => {
  const cs = useDictionary();
  const money = useMoney();
  const backorders = useBackorders();
  const limit = backorders ? cs.cart.orderLimit : cs.cart.quantityStockLimit;
  return (
    <NumericInput.StatusText className="col-span-full text-start" size="sm" status="warning">
      {limit(
        getMaximumOrderQuantity(item, backorders).toLocaleString(money.locale, {
          maximumFractionDigits: 6,
        }),
        item.unit,
      )}
    </NumericInput.StatusText>
  );
};

const usePurchaseQuantity = (
  item: CartItemSnapshot,
  maximum: number,
  minimum: number,
  isPackage: boolean,
  initialQuantity?: number,
) => {
  const backorders = useBackorders();
  const first = isPackage ? minimum : (typedOrderQuantity(item, minimum, backorders) ?? minimum);
  const [quantity, setQuantity] = useState(initialQuantity ?? first);
  const [showError, setShowError] = useState(false);
  const [adjustedFrom, setAdjustedFrom] = useState<number>();
  const [stockLimited, trackStockLimit] = useStockLimit(maximum);
  const onChange = (value: number) => {
    setQuantity(value);
    setAdjustedFrom(undefined);
    setShowError(false);
    trackStockLimit(value);
  };
  const onValueCommit = ({ valueAsNumber }: { valueAsNumber: number }) => {
    setShowError(true);
    if (isPackage) {
      return;
    }
    const corrected = typedOrderQuantity(item, valueAsNumber, backorders);
    if (corrected !== undefined && corrected !== valueAsNumber) {
      setQuantity(corrected);
      setAdjustedFrom(valueAsNumber < corrected ? valueAsNumber : undefined);
    }
  };
  return { adjustedFrom, first, onChange, onValueCommit, quantity, showError, stockLimited };
};

const QuantityAdjustment = ({
  from,
  id,
  to,
  unit,
}: {
  from: number;
  id: string;
  to: number;
  unit: string;
}) => {
  const cs = useDictionary();
  const { locale } = useMoney();
  const format = (value: number) => purchaseAmount(value, locale);
  return (
    <NumericInput.StatusText
      className="col-span-full text-start"
      id={id}
      size="sm"
      status="warning"
    >
      {cs.cart.quantityAdjusted(format(from), format(to), unit)}
    </NumericInput.StatusText>
  );
};

const VariantBuyLabel = ({
  isAdjustedPackage,
  isPackage,
  packageQuantity,
  quantityToAdd,
  unit,
}: {
  isAdjustedPackage: boolean;
  isPackage: boolean;
  packageQuantity: number;
  quantityToAdd: number;
  unit: string;
}) => {
  const cs = useDictionary();
  const money = useMoney();
  if (isAdjustedPackage) {
    return (
      <span>
        {cs.product.buy}
        <br />
        <small>
          {purchaseAmount(quantityToAdd, money.locale)} {unit}
        </small>
      </span>
    );
  }
  if (isPackage) {
    return (
      <span>
        {cs.variants.buyWhole}
        <br />
        {cs.variants.wholePackage}{" "}
        <small>
          ({purchaseAmount(packageQuantity, money.locale)} {unit})
        </small>
      </span>
    );
  }
  return (
    <span>
      {cs.product.buy} <small>({unit})</small>
    </span>
  );
};

const quantityDescription = (
  inputId: string,
  error: boolean,
  hint: boolean,
  mismatch: boolean,
  adjusted: boolean,
) => {
  const ids = [];
  if (error) {
    ids.push(`${inputId}-error`);
  } else if (hint) {
    ids.push(`${inputId}-hint`);
  }
  if (mismatch) {
    ids.push(`${inputId}-pack`);
  }
  if (adjusted) {
    ids.push(`${inputId}-adjustment`);
  }
  return ids.length > 0 ? ids.join(" ") : undefined;
};

/** The table and standalone detail sell the same physical packs, with or without a variant id. */
const VariantOrderControl = ({ mode, product, variant }: VariantOrderControlProps) => {
  const { adding, addItem, ready } = useCart();
  const cs = useDictionary();
  const money = useMoney();
  const inputId = useId();
  const backorders = useBackorders();
  const constraints = getVariantOrderConstraints({ backorders, mode, product, variant });
  const {
    countsPackages,
    isAdjustedPackage,
    isPackage,
    item,
    maximum,
    minimum,
    packageQuantity,
    step,
  } = constraints;
  const {
    adjustedFrom,
    first,
    onChange,
    onValueCommit,
    quantity: selectedQuantity,
    showError,
    stockLimited,
  } = usePurchaseQuantity(item, maximum, minimum, isPackage);
  const { quantityToAdd, validQuantity } = validateVariantOrder(constraints, selectedQuantity);
  const { label, mismatch, offer, priceTiers } = constraints;
  const disabled = isBuyDisabled({ adding, item: offer, maximum, ready, validQuantity });
  let error: string | undefined;
  if (showError && !validQuantity && !stockLimited) {
    error = countsPackages
      ? cs.product.packageQuantityInvalid
      : orderQuantityError(selectedQuantity, minimum, step, item.unit, cs, money.locale);
  }
  const hasError = Boolean(error);
  const describedBy = quantityDescription(
    inputId,
    hasError,
    !isPackage && step !== 1,
    mismatch,
    adjustedFrom !== undefined,
  );
  return (
    <NumericInput
      clampValueOnBlur={isPackage}
      className={`sf-variant-table__order sf-variant-table__order--${mode} items-start! @max-sf-variant-table/sf-variants:grid-cols-2! @max-sf-variant-table/sf-variants:gap-(--dimension-8)! @max-sf-variant-table/sf-variants:border-0! @max-sf-variant-table/sf-variants:px-(--dimension-0)!`}
      disabled={maximum <= 0}
      id={inputId}
      invalid={hasError}
      locale={money.locale}
      max={maximum}
      min={first}
      onChange={onChange}
      onValueCommit={onValueCommit}
      size="sm"
      step={step}
      value={selectedQuantity}
    >
      <NumericInput.Control className="sf-variant-table__quantity-control @max-sf-variant-table/sf-variants:grid-cols-[var(--dimension-44)_minmax(0,1fr)_var(--dimension-44)]!">
        <NumericInput.DecrementTrigger
          aria-label={countsPackages ? cs.product.decrementPackages : cs.product.decrementQuantity}
          icon="token-icon-minus"
        />
        <NumericInput.Input
          aria-describedby={describedBy}
          aria-errormessage={hasError ? `${inputId}-error` : undefined}
          aria-label={countsPackages ? cs.product.packagesOf(label) : cs.product.quantityOf(label)}
        />
        <NumericInput.IncrementTrigger
          aria-label={countsPackages ? cs.product.incrementPackages : cs.product.incrementQuantity}
          icon="token-icon-plus"
        />
      </NumericInput.Control>
      <Button
        aria-label={countsPackages ? cs.product.buyPackageOf(label) : cs.product.buyItem(label)}
        block={!isPackage}
        className={
          isPackage
            ? "sf-variant-table__buy-button sf-variant-table__buy-button--package w-(--sf-variant-table-package-button-width) max-w-full justify-self-end @max-sf-variant-table/sf-variants:h-(--dimension-48)! @max-sf-variant-table/sf-variants:w-full!"
            : "sf-variant-table__buy-button @max-sf-variant-table/sf-variants:h-(--dimension-48)! @max-sf-variant-table/sf-variants:min-h-(--dimension-44) @max-sf-variant-table/sf-variants:whitespace-normal! @max-sf-variant-table/sf-variants:[&>span]:flex-col! @max-sf-variant-table/sf-variants:[&>span]:items-center! @max-sf-variant-table/sf-variants:[&>span]:leading-(--sf-variant-table-compact-button-line-height)! @max-sf-variant-table/sf-variants:[&_small]:text-xs!"
        }
        disabled={disabled}
        onClick={() => {
          void addItem(item, quantityToAdd, priceTiers);
        }}
        severity={isPackage ? "secondary" : "primary"}
        size="sm"
        uppercase
      >
        <VariantBuyLabel
          isAdjustedPackage={isAdjustedPackage}
          isPackage={isPackage}
          packageQuantity={packageQuantity}
          quantityToAdd={quantityToAdd}
          unit={item.unit}
        />
      </Button>
      {!isPackage && step !== 1 && (
        <NumericInput.StatusText
          align="center"
          className="col-start-1 justify-center text-center"
          id={`${inputId}-hint`}
          size="sm"
        >
          {cs.product.orderIncrement(purchaseAmount(step, money.locale), item.unit)}
        </NumericInput.StatusText>
      )}
      {hasError && (
        <NumericInput.StatusText
          className="col-span-full text-start"
          id={`${inputId}-error`}
          size="sm"
          status="error"
        >
          {error}
        </NumericInput.StatusText>
      )}
      {mismatch && (
        <NumericInput.StatusText
          className="col-span-full text-start"
          id={`${inputId}-pack`}
          size="sm"
          status="warning"
        >
          {cs.product.packageMismatch(
            purchaseAmount(packageQuantity, money.locale),
            purchaseAmount(item.quantityStep ?? item.minimumQuantity, money.locale),
            item.unit,
          )}
        </NumericInput.StatusText>
      )}
      {adjustedFrom !== undefined && (
        <QuantityAdjustment
          from={adjustedFrom}
          id={`${inputId}-adjustment`}
          to={selectedQuantity}
          unit={item.unit}
        />
      )}
      {stockLimited && <StockLimitNotice item={item} />}
    </NumericInput>
  );
};

/** First, last and the pages around the current one; a gap stands for the pages between. */
const pagerItems = (page: number, pageCount: number): (number | "gap")[] => {
  const pages = [...new Set([1, page - 1, page, page + 1, pageCount])]
    .filter((item) => item >= 1 && item <= pageCount)
    .toSorted((left, right) => left - right);
  return pages.flatMap((item, index) =>
    index > 0 && item - pages[index - 1] > 1 ? (["gap", item] as const) : [item],
  );
};

/** The variant table's pages: native buttons with the kit's pagination look applied once in globals.css. */
const VariantPager = ({
  onPage,
  page,
  pageCount,
}: {
  onPage: (page: number) => void;
  page: number;
  pageCount: number;
}) => {
  const cs = useDictionary();
  return (
    <nav aria-label={cs.variants.pagination} className="sf-pagination sf-variant-pager">
      <ul>
        <li>
          <button
            aria-label={cs.pagination.previous}
            disabled={page <= 1}
            onClick={() => onPage(page - 1)}
            type="button"
          >
            <span aria-hidden="true" className="token-icon-pagination-prev" />
          </button>
        </li>
        {pagerItems(page, pageCount).map((item, index) =>
          item === "gap" ? (
            <li data-gap="" key={`gap-${index}`}>
              <span aria-hidden="true">…</span>
            </li>
          ) : (
            <li key={item}>
              <button
                aria-current={item === page ? "page" : undefined}
                aria-label={cs.pagination.page(item, pageCount)}
                data-selected={item === page ? "" : undefined}
                onClick={() => onPage(item)}
                type="button"
              >
                {item}
              </button>
            </li>
          ),
        )}
        <li>
          <button
            aria-label={cs.pagination.next}
            disabled={page >= pageCount}
            onClick={() => onPage(page + 1)}
            type="button"
          >
            <span aria-hidden="true" className="token-icon-pagination-next" />
          </button>
        </li>
      </ul>
    </nav>
  );
};

const getAllVariants = (
  list: ProductVariantList,
  variantPage: VariantTablePage | undefined,
  variants: CatalogPurchaseVariant[] | undefined,
) => {
  if (variantPage === undefined) {
    return variants ?? noVariants;
  }
  return list.status === "ready" ? list.variants : undefined;
};

const getRangeFilters = (
  product: CatalogPurchaseProduct,
  allVariants: CatalogPurchaseVariant[] | undefined,
  variantPage: VariantTablePage | undefined,
) => {
  if (allVariants !== undefined) {
    return getVariantRangeFilters(product, allVariants);
  }
  return (variantPage?.filters ?? []).map(({ stops, ...filter }) => ({
    ...filter,
    values: new Map(stops.map((stop, index) => [String(index), stop] as const)),
  }));
};

/** The searched variants in table order; ranges and pages only narrow this list. */
const searchVariants = (
  allVariants: CatalogPurchaseVariant[] | undefined,
  variantSearch: string,
) => {
  const search = readSearchQuery(variantSearch);
  return allVariants
    ?.filter((item) => matchesProductVariantSearch(item, search))
    .toSorted(compareVariants);
};

const filterVariants = (
  searchedVariants: CatalogPurchaseVariant[] | undefined,
  filters: ReturnType<typeof getRangeFilters>,
  ranges: Record<string, NumericRange>,
) =>
  searchedVariants?.filter((item) =>
    filters.every((filter) => {
      const range = ranges[filter.id];
      const value = filter.values.get(item.id);
      return range === undefined || (value !== undefined && value >= range[0] && value <= range[1]);
    }),
  );

const useVariantTable = ({
  initialVariantSearch = "",
  product,
  variantPage,
  variants,
}: ProductPurchaseFormProps) => {
  const { list, load } = useProductVariants();
  // A long table reads every variant only on filter intent, paging or opening a detail.
  const allVariants = getAllVariants(list, variantPage, variants);
  const filters = useMemo(
    () => getRangeFilters(product, allVariants, variantPage),
    [product, allVariants, variantPage],
  );
  const [ranges, setRanges] = useState<Record<string, NumericRange>>({});
  const [filterRevision, setFilterRevision] = useState(0);
  const [page, setPage] = useState(1);
  const searchedVariants = useMemo(
    () => searchVariants(allVariants, initialVariantSearch),
    [allVariants, initialVariantSearch],
  );
  const visibleVariants = filterVariants(searchedVariants, filters, ranges);
  const visibleCount = visibleVariants?.length ?? variantPage?.matching ?? 0;
  const totalCount = allVariants?.length ?? variantPage?.total ?? 0;
  const pageCount = Math.max(1, Math.ceil(visibleCount / VARIANT_PAGE_SIZE));
  const currentPage = Math.min(page, pageCount);
  const pageOffset = (currentPage - 1) * VARIANT_PAGE_SIZE;
  // Keep the server's searched and sorted first page until every variant is here.
  const shownVariants = visibleVariants
    ? visibleVariants.slice(pageOffset, pageOffset + VARIANT_PAGE_SIZE)
    : (variants ?? noVariants);
  const waitingForAll =
    variantPage !== undefined &&
    allVariants === undefined &&
    (Object.keys(ranges).length > 0 || page > 1);
  useEffect(() => {
    // A failed read is offered again by its retry button, never in a loop.
    if (waitingForAll && list.status === "idle") {
      load();
    }
  }, [waitingForAll, list.status, load]);
  /** Reads every variant when the shopper reaches for the filters. Once they wait for it, a failure has its retry button. */
  const prepare = () => {
    if (variantPage !== undefined && !waitingForAll) {
      load();
    }
  };
  return {
    currentPage,
    filterRevision,
    filters,
    list,
    load,
    pageCount,
    pageOffset,
    prepare,
    ranges,
    setFilterRevision,
    setPage,
    setRanges,
    shownVariants,
    totalCount,
    visibleCount,
    waitingForAll,
  };
};

const tableHeaderStyle = {
  backgroundColor: "var(--color-data-table-bg)",
  backgroundImage:
    "linear-gradient(var(--color-data-table-header-bg), var(--color-data-table-header-bg))",
};
const columnHeaderStyle = (width: string) => ({ ...tableHeaderStyle, width });

const tableDefaultQuantity = (
  constraints: ReturnType<typeof getVariantOrderConstraints>,
): number | undefined => {
  const { backorders, isPackage, item, maximum, minimum } = constraints;
  if (isPackage || item.unit.trim().toLowerCase() !== "ks") {
    return undefined;
  }
  const preferred = 10;
  if (preferred < minimum || preferred > maximum) {
    return undefined;
  }
  return normalizeOrderQuantity(item, preferred, backorders) === preferred ? preferred : undefined;
};

/** The quantity of the first whole package a variant can sell, including any required rounding. */
const getWholePackageSelection = ({
  backorders,
  product,
  variant,
}: {
  backorders: boolean;
  product: CatalogPurchaseProduct;
  variant: CatalogPurchaseVariant;
}) => {
  const constraints = getVariantOrderConstraints({
    backorders,
    mode: "package",
    product,
    variant,
  });
  const selection = validateVariantOrder(constraints, constraints.minimum);
  return { constraints, ...selection };
};

const hasWholePackage = (item: CatalogPurchaseVariant) => {
  const quantity = item.packageQuantity;
  return quantity !== undefined && quantity > 0 && quantity !== 1;
};

const orderStepFor = (constraints: ReturnType<typeof getVariantOrderConstraints>) => {
  const { isAdjustedPackage, isPackage, packageQuantity, step } = constraints;
  if (!isPackage || isAdjustedPackage) {
    return step;
  }
  return Math.round(step * packageQuantity * 1_000_000) / 1_000_000;
};

const variantQuantityError = ({
  countsPackages,
  cs,
  locale,
  minimum,
  quantity,
  showError,
  step,
  stockLimited,
  unit,
  validQuantity,
}: {
  countsPackages: boolean;
  cs: Dictionary;
  locale: string;
  minimum: number;
  quantity: number;
  showError: boolean;
  step: number;
  stockLimited: boolean;
  unit: string;
  validQuantity: boolean;
}): string | undefined => {
  let error: string | undefined;
  if (showError && !validQuantity && !stockLimited) {
    error = countsPackages
      ? cs.product.packageQuantityInvalid
      : orderQuantityError(quantity, minimum, step, unit, cs, locale);
  }
  return error;
};

const VariantRowOrderField = ({
  cutting,
  disabled,
  inputId,
  item,
  onSelectPackage,
  orderStep,
  packageInputQuantity,
  product,
}: {
  cutting?: CuttingSettings;
  disabled: boolean;
  inputId: string;
  item: CatalogPurchaseVariant;
  onSelectPackage: (quantity: number) => void;
  orderStep: number;
  packageInputQuantity?: number;
  product: CatalogPurchaseProduct;
}) => {
  const cs = useDictionary();
  const money = useMoney();
  return (
    <td className="sf-variant-row__order">
      <div className="sf-variant-table__order-cell">
        <span className="sf-variant-table__order-hint" id={`${inputId}-hint`}>
          {cs.product.orderIncrement(purchaseAmount(orderStep, money.locale), item.unit)}
        </span>
        {packageInputQuantity === undefined ? (
          <span className="sf-variant-table__pieces-only">{cs.product.piecesOnly}</span>
        ) : (
          <Button
            appearance="solid"
            className="sf-variant-table__package-shortcut"
            disabled={disabled}
            icon="icon-[mdi--package-variant-closed]"
            iconSize="sm"
            onClick={() => onSelectPackage(packageInputQuantity)}
            severity="secondary"
            size="sm"
            type="button"
          >
            {cs.product.choosePackage(
              purchaseAmount(item.packageQuantity ?? 1, money.locale),
              item.unit,
            )}
          </Button>
        )}
        {cutting !== undefined && (
          <ProductCutting
            cartItem={getProductCartItem(product, item)}
            cutting={cutting}
            inVariantRow
            variant={item}
          />
        )}
      </div>
    </td>
  );
};

const VariantRowQuantityField = ({
  adjustedFrom,
  cartItem,
  countsPackages,
  describedBy,
  error,
  first,
  hasError,
  inputId,
  isPackage,
  item,
  label,
  maximum,
  onChange,
  onValueCommit,
  packageMismatchQuantity,
  quantity,
  showPackageMismatch,
  step,
  stockLimited,
}: {
  adjustedFrom?: number;
  cartItem: CartItemSnapshot;
  countsPackages: boolean;
  describedBy?: string;
  error?: string;
  first: number;
  hasError: boolean;
  inputId: string;
  isPackage: boolean;
  item: CatalogPurchaseVariant;
  label: string;
  maximum: number;
  onChange: (value: number) => void;
  onValueCommit: (value: { valueAsNumber: number }) => void;
  packageMismatchQuantity: number;
  quantity: number;
  showPackageMismatch: boolean;
  step: number;
  stockLimited: boolean;
}) => {
  const cs = useDictionary();
  const money = useMoney();
  return (
    <td className="sf-variant-row__quantity">
      <NumericInput
        clampValueOnBlur={isPackage}
        className="sf-variant-table__row-quantity"
        disabled={maximum <= 0}
        id={inputId}
        invalid={hasError}
        locale={money.locale}
        max={maximum}
        min={first}
        onChange={onChange}
        onValueCommit={onValueCommit}
        size="sm"
        step={step}
        value={quantity}
      >
        <NumericInput.Control className="sf-variant-table__quantity-control">
          <NumericInput.DecrementTrigger
            aria-label={
              countsPackages ? cs.product.decrementPackages : cs.product.decrementQuantity
            }
            icon="token-icon-minus"
          />
          <span className="sf-variant-table__quantity-input">
            <NumericInput.Input
              aria-describedby={describedBy}
              aria-errormessage={hasError ? `${inputId}-error` : undefined}
              aria-label={
                countsPackages ? cs.product.packagesOf(label) : cs.product.quantityOf(label)
              }
            />
            <span aria-hidden="true" className="sf-variant-table__quantity-unit">
              {countsPackages ? cs.variants.wholePackage : salesUnitLabel(item.unit)}
            </span>
          </span>
          <NumericInput.IncrementTrigger
            aria-label={
              countsPackages ? cs.product.incrementPackages : cs.product.incrementQuantity
            }
            icon="token-icon-plus"
          />
        </NumericInput.Control>
        {hasError && (
          <NumericInput.StatusText
            className="col-span-full text-start"
            id={`${inputId}-error`}
            size="sm"
            status="error"
          >
            {error}
          </NumericInput.StatusText>
        )}
        {showPackageMismatch && (
          <NumericInput.StatusText
            className="col-span-full text-start"
            id={`${inputId}-pack`}
            size="sm"
            status="warning"
          >
            {cs.product.packageMismatch(
              purchaseAmount(packageMismatchQuantity, money.locale),
              purchaseAmount(item.quantityStep ?? item.minimumQuantity, money.locale),
              item.unit,
            )}
          </NumericInput.StatusText>
        )}
        {adjustedFrom !== undefined && (
          <QuantityAdjustment
            from={adjustedFrom}
            id={`${inputId}-adjustment`}
            to={quantity}
            unit={item.unit}
          />
        )}
        {stockLimited && <StockLimitNotice item={cartItem} />}
      </NumericInput>
    </td>
  );
};

const VariantRowPrice = ({
  item,
  price,
}: {
  item: CatalogPurchaseVariant;
  price: Pick<CartItemSnapshot, "priceMinor" | "priceExcludingVatMinor">;
}) => {
  const cs = useDictionary();
  const money = useMoney();
  const formatPrice = useFormatPrice();
  const channel = useMarket();
  const amounts = displayedAmounts(
    price.priceMinor,
    price.priceExcludingVatMinor,
    channel,
    cs,
    money,
  );
  const primaryPrice =
    channel?.brand === "akros" && channel.business !== true
      ? formatPrice(price.priceMinor)
      : amounts.primary;
  return (
    <td className="sf-variant-row__price">
      <div className="sf-variant-table__price">
        {item.priceUnavailableReason !== undefined && item.priceUnavailableReason !== "" ? (
          <span className="grid gap-1">
            <strong className="whitespace-normal!">{cs.product.priceUnavailable}</strong>
            <small className="whitespace-normal! text-xs font-normal text-fg-secondary">
              {priceUnavailableText(item.priceUnavailableReason, cs, money)}
            </small>
          </span>
        ) : (
          <>
            {item.originalPriceMinor !== undefined &&
              item.originalPriceMinor > price.priceMinor && (
                <s className="text-xs text-fg-secondary">
                  {formatPrice(item.originalPriceMinor)}
                  {channel?.brand === "akros" && ` ${cs.product.includingVat}`}
                </s>
              )}
            <strong className="sf-variant-table__amount">
              {primaryPrice.replace(/\s(?=\S+$)/u, " ")}
              {channel?.brand === "akros" && channel.business !== true && (
                <span className="sf-variant-table__including-vat"> {cs.product.includingVat}</span>
              )}
              <span className="sf-variant-table__unit"> / {salesUnitLabel(item.unit)}</span>
            </strong>
            {amounts.secondary !== null && (
              <small className="sf-variant-table__net">{amounts.secondary}</small>
            )}
            {item.customerPrice && (
              <small className="sf-variant-table__net" data-sf-your-price="">
                {cs.product.yourPrice}
              </small>
            )}
          </>
        )}
      </div>
    </td>
  );
};

/** Preview the selected sales units only. The cart quotes the cumulative quantity on addition. */
const variantRowTotal = (
  item: CartItemSnapshot,
  tier: CatalogPriceTier | undefined,
  quantity: number,
  variant: CatalogPurchaseVariant,
) => {
  if (variant.priceMinor <= 0 || (variant.priceUnavailableReason ?? "") !== "") {
    return null;
  }
  if (tier === undefined || item.vatRate === undefined) {
    // Gross-only offers have no net line calculation.
    return Math.round((tier?.priceMinor ?? item.priceMinor) * quantity);
  }
  const bps = variant.customerPrice?.dealerDiscountBps;
  return getLineTotal({
    ...item,
    dealerDiscount:
      bps !== undefined && tier.beforeDiscountMinor !== undefined
        ? { baseNetMinor: tier.beforeDiscountMinor, bps }
        : undefined,
    priceExcludingVatMinor: tier.priceExcludingVatMinor,
    priceMinor: tier.priceMinor,
    quantity,
  });
};

const VariantRowPurchase = ({
  cutting,
  item,
  product,
  sellsInPackages,
}: {
  cutting?: CuttingSettings;
  item: CatalogPurchaseVariant;
  product: CatalogPurchaseProduct;
  sellsInPackages: boolean;
}) => {
  const cs = useDictionary();
  const money = useMoney();
  const formatPrice = useFormatPrice();
  const backorders = useBackorders();
  const { adding, addItem, ready } = useCart();
  const inputId = useId();
  const mode = sellsInPackages ? "package" : "minimum";
  const constraints = getVariantOrderConstraints({ backorders, mode, product, variant: item });
  const {
    countsPackages,
    isPackage,
    item: cartItem,
    maximum,
    minimum,
    mismatch,
    offer,
    packageQuantity,
    priceTiers,
    step,
  } = constraints;
  const initialQuantity = tableDefaultQuantity(constraints);
  const { adjustedFrom, first, onChange, onValueCommit, quantity, showError, stockLimited } =
    usePurchaseQuantity(cartItem, maximum, minimum, isPackage, initialQuantity);
  const packageSelection = hasWholePackage(item)
    ? getWholePackageSelection({ backorders, product, variant: item })
    : undefined;
  const { quantityToAdd, validQuantity } = validateVariantOrder(constraints, quantity);
  const tier = validQuantity ? quantityTierForQuantity(priceTiers, quantityToAdd) : undefined;
  const total = validQuantity ? variantRowTotal(cartItem, tier, quantityToAdd, item) : null;
  const disabled = isBuyDisabled({ adding, item: offer, maximum, ready, validQuantity });
  const label = formatVariantLabel(item);
  const error = variantQuantityError({
    countsPackages,
    cs,
    locale: money.locale,
    minimum,
    quantity,
    showError,
    step,
    stockLimited,
    unit: cartItem.unit,
    validQuantity,
  });
  const hasError = Boolean(error);
  const showPackageMismatch = mismatch || packageSelection?.constraints.mismatch === true;
  const describedBy = quantityDescription(
    inputId,
    hasError,
    !isPackage && step !== 1,
    showPackageMismatch,
    adjustedFrom !== undefined,
  );
  const orderStep = orderStepFor(constraints);
  const shortcutDisabled =
    packageSelection === undefined ||
    !packageSelection.validQuantity ||
    isPurchaseUnavailable(offer);
  return (
    <>
      <VariantRowPrice item={item} price={tier ?? cartItem} />
      <VariantRowOrderField
        cutting={cutting}
        disabled={shortcutDisabled}
        inputId={inputId}
        item={item}
        onSelectPackage={onChange}
        orderStep={orderStep}
        packageInputQuantity={countsPackages ? minimum : packageSelection?.quantityToAdd}
        product={product}
      />
      <VariantRowQuantityField
        adjustedFrom={adjustedFrom}
        cartItem={cartItem}
        countsPackages={countsPackages}
        describedBy={describedBy}
        error={error}
        first={first}
        hasError={hasError}
        inputId={inputId}
        isPackage={isPackage}
        item={item}
        label={label}
        maximum={maximum}
        onChange={onChange}
        onValueCommit={onValueCommit}
        packageMismatchQuantity={packageSelection?.constraints.packageQuantity ?? packageQuantity}
        quantity={quantity}
        showPackageMismatch={showPackageMismatch}
        step={step}
        stockLimited={stockLimited}
      />
      <td className="sf-variant-row__total">
        <div className="sf-variant-table__total">
          {total === null ? null : (
            <>
              <strong>{formatPrice(total)}</strong>
              <small>{cs.cart.totalWithVat}</small>
            </>
          )}
        </div>
      </td>
      <td className="sf-variant-row__buy">
        <Button
          aria-label={countsPackages ? cs.product.buyPackageOf(label) : cs.product.buyItem(label)}
          className="sf-variant-table__buy-button"
          disabled={disabled}
          icon="token-icon-cart-button"
          iconSize="md"
          onClick={() => {
            void addItem(cartItem, quantityToAdd, priceTiers);
          }}
          severity="primary"
          size="sm"
          uppercase
        >
          {cs.product.table.buy}
        </Button>
      </td>
    </>
  );
};
const VariantRow = ({
  allowConfiguredCutting,
  index,
  item,
  pageOffset,
  product,
}: {
  allowConfiguredCutting: boolean;
  index: number;
  item: CatalogPurchaseVariant;
  pageOffset: number;
  product: CatalogPurchaseProduct;
}) => {
  const cs = useDictionary();
  const money = useMoney();
  const label = formatVariantLabel(item);
  const isAvailable = getProductStockStatus(item) === "in-stock";
  const channel = useMarket();
  const stockLabel = itemStockLabel(cs, item, channel);
  const sellsInPackages =
    item.orderQuantityMode !== "MINIMUM_MULTIPLE" &&
    item.packageQuantity !== undefined &&
    item.packageQuantity > 1;
  const cutting = configuredCutting(item, allowConfiguredCutting);
  // Native cells styled once in globals.css: these rows are rendered on the server.
  return (
    <tr
      aria-rowindex={pageOffset + index + 2}
      className={`sf-variant-data-table__row sf-variant-table__order--${sellsInPackages ? "package" : "minimum"}`}
      key={item.id}
    >
      <td aria-label={item.sku} className="sf-variant-row__product">
        <div className="sf-variant-table__name">
          <strong className="sf-variant-table__label">
            <ProductVariantLink
              imageSrc={product.imageSrc}
              label={label}
              slug={product.slug}
              variant={item}
            />
          </strong>
          <span className="sf-variant-table__sku">
            <span className="sf-variant-table__code-label">{cs.product.code}: </span>
            <span>{item.sku}</span>
          </span>
        </div>
      </td>
      <td className="sf-variant-row__stock">
        <div className="sf-variant-table__stock-cell">
          <strong
            className="sf-variant-table__availability sf-variant-table__stock"
            data-available={isAvailable}
            title={
              item.availabilityUnknown === true ? cs.product.variantAvailabilityUnknown : undefined
            }
          >
            {stockLabel}
          </strong>
          <StockLocations
            dictionary={cs}
            locale={money.locale}
            locations={item.stockLocations}
            mode="row"
            pending={item.pendingStockLocations}
            unit={item.unit}
            visible={showsWarehouseDetails(channel)}
          />
        </div>
      </td>
      <VariantRowPurchase
        cutting={cutting}
        item={item}
        product={product}
        sellsInPackages={sellsInPackages}
      />
    </tr>
  );
};
/** A row that stays on the page is not rendered again when a filter moves. */
const StableVariantRow = memo(VariantRow);

const VariantPurchaseTable = ({
  allowConfiguredCutting,
  product,
  table,
}: {
  allowConfiguredCutting: boolean;
  product: CatalogPurchaseProduct;
  table: ReturnType<typeof useVariantTable>;
}) => {
  const cs = useDictionary();
  const {
    currentPage,
    filterRevision,
    filters,
    list,
    load,
    pageCount,
    pageOffset,
    prepare,
    ranges,
    setFilterRevision,
    setPage,
    setRanges,
    shownVariants,
    totalCount,
    visibleCount,
    waitingForAll,
  } = table;
  return (
    <div className="sf-variant-purchase @container/sf-variants max-sm:gap-(--dimension-12)!">
      {filters.length > 0 && (
        <section className="w-full max-w-full rounded-sm border-(length:--border-sm) border-base-dark bg-base p-(--sf-variant-filter-padding) md:w-fit md:@max-sf-variant-table/sf-variants:w-full">
          <form
            aria-label={cs.product.variantFilters}
            className="sf-variant-purchase__filter-bar flex flex-col gap-y-(--dimension-12) md:flex-row md:flex-wrap md:items-baseline-last"
            onSubmit={(event) => event.preventDefault()}
          >
            {filters.map((filter) => (
              <VariantRangeFilter
                filter={filter}
                key={filter.id + filterRevision}
                onChange={(value) => {
                  const previous = ranges[filter.id] ?? filter.bounds;
                  if (previous[0] === value[0] && previous[1] === value[1]) {
                    return;
                  }
                  prepare();
                  setRanges((current) => ({ ...current, [filter.id]: value }));
                  setPage(1);
                }}
                onReach={prepare}
                value={ranges[filter.id] ?? filter.bounds}
              />
            ))}
            <Button
              appearance="outline"
              onClick={() => {
                setRanges({});
                setPage(1);
                setFilterRevision((revision) => revision + 1);
              }}
              severity="secondary"
              size="sm"
              type="button"
            >
              {cs.variants.resetFilters}
            </Button>
          </form>
        </section>
      )}
      <output className="block m-0 text-sm text-fg-secondary group-focus-visible/variant-section:underline group-focus-visible/variant-section:underline-offset-4">
        {cs.variants.matchCount(visibleCount, totalCount)}
      </output>
      {waitingForAll && list.status === "failed" ? (
        <p className="sf-variant-purchase__status" role="alert">
          {cs.variants.loadFailed}{" "}
          <Button appearance="outline" onClick={load} severity="secondary" size="sm" type="button">
            {cs.variants.retry}
          </Button>
        </p>
      ) : (
        waitingForAll && (
          <output className="sf-variant-purchase__status">{cs.variants.loading}</output>
        )
      )}

      <div
        aria-busy={waitingForAll || undefined}
        className="sf-variant-data-table flex w-full flex-col overflow-hidden rounded-data-table border-(length:--border-width-data-table) border-data-table-border"
      >
        <div className="relative w-full overflow-auto">
          <Table
            appearance="line"
            aria-label={cs.product.variantsTitle}
            aria-rowcount={visibleCount + 1}
            className="sf-variant-data-table__table"
            showColumnBorder
            size="sm"
            style={{ tableLayout: "fixed" }}
          >
            <Table.Header>
              <Table.Row>
                <Table.ColumnHeader
                  className="group/header relative"
                  style={columnHeaderStyle("auto")}
                >
                  <div className="inline-flex items-center gap-100 whitespace-nowrap">
                    {cs.product.table.name}
                  </div>
                </Table.ColumnHeader>
                <Table.ColumnHeader
                  className="group/header relative"
                  style={columnHeaderStyle("10%")}
                >
                  <div className="inline-flex items-center gap-100 whitespace-nowrap">
                    {cs.product.table.availability}
                  </div>
                </Table.ColumnHeader>
                <Table.ColumnHeader
                  className="group/header relative"
                  style={columnHeaderStyle("13%")}
                >
                  <div className="inline-flex items-center gap-100 whitespace-nowrap">
                    {cs.product.table.price}
                  </div>
                </Table.ColumnHeader>
                <Table.ColumnHeader
                  className="group/header relative"
                  style={columnHeaderStyle("18%")}
                >
                  <div className="inline-flex items-center gap-100 whitespace-nowrap">
                    {cs.product.table.order}
                  </div>
                </Table.ColumnHeader>
                <Table.ColumnHeader
                  className="group/header relative"
                  style={columnHeaderStyle("12%")}
                >
                  <div className="inline-flex items-center gap-100 whitespace-nowrap">
                    {cs.product.table.quantity}
                  </div>
                </Table.ColumnHeader>
                <Table.ColumnHeader
                  className="group/header relative"
                  style={columnHeaderStyle("12%")}
                >
                  <div className="inline-flex items-center gap-100 whitespace-nowrap">
                    {cs.product.table.total}
                  </div>
                </Table.ColumnHeader>
                <Table.ColumnHeader
                  className="group/header relative"
                  style={columnHeaderStyle("13%")}
                >
                  <div className="inline-flex items-center gap-100 whitespace-nowrap" />
                </Table.ColumnHeader>
              </Table.Row>
            </Table.Header>
            <Table.Body>
              {shownVariants.map((item, index) => (
                <StableVariantRow
                  allowConfiguredCutting={allowConfiguredCutting}
                  index={index}
                  item={item}
                  key={item.id}
                  pageOffset={pageOffset}
                  product={product}
                />
              ))}
              {visibleCount === 0 && (
                <Table.Row>
                  <Table.Cell colSpan={7}>
                    <p className="sf-variant-purchase__empty">{cs.product.noVariantsForFilters}</p>
                  </Table.Cell>
                </Table.Row>
              )}
            </Table.Body>
          </Table>
        </div>
      </div>
      {pageCount > 1 && (
        <VariantPager
          onPage={(next) => {
            prepare();
            setPage(next);
            const section = document.querySelector("#product-variants");
            if (section && section.getBoundingClientRect().top < 0) {
              section.scrollIntoView({ block: "start" });
            }
          }}
          page={currentPage}
          pageCount={pageCount}
        />
      )}
    </div>
  );
};

const purchaseUnavailableTitle = (
  item: CatalogPurchaseProduct | CatalogPurchaseVariant,
  cs: Dictionary,
  money: ReturnType<typeof useMoney>,
) => {
  if (item.priceUnavailableReason !== undefined && item.priceUnavailableReason !== "") {
    return cs.product.priceUnavailableTitle(
      priceUnavailableText(item.priceUnavailableReason, cs, money),
    );
  }
  return item.availabilityUnknown === true ? stockStatusLabel(cs, "unknown") : undefined;
};

const SingleProductPurchase = ({
  product,
  variant,
}: {
  product: CatalogPurchaseProduct;
  variant?: CatalogPurchaseVariant;
}) => {
  const { adding, addItem, ready } = useCart();
  const cs = useDictionary();
  const money = useMoney();
  const backorders = useBackorders();
  const productCartItem = getProductCartItem(product, variant, backorders);
  const purchaseItem = variant ?? product;
  const inputId = useId();
  const maximumQuantity = getMaximumOrderQuantity(productCartItem, backorders);
  const { adjustedFrom, first, onChange, onValueCommit, quantity, showError, stockLimited } =
    usePurchaseQuantity(productCartItem, maximumQuantity, purchaseItem.minimumQuantity, false);
  const validQuantity =
    quantity > 0 && normalizeOrderQuantity(productCartItem, quantity, backorders) === quantity;
  const step = purchaseItem.quantityStep ?? purchaseItem.minimumQuantity;
  const error =
    showError && !validQuantity && !stockLimited
      ? orderQuantityError(
          quantity,
          purchaseItem.minimumQuantity,
          step,
          purchaseItem.unit,
          cs,
          money.locale,
        )
      : undefined;

  const hasError = error !== undefined && error !== "";
  return (
    <div className="sf-purchase-form">
      <NumericInput
        clampValueOnBlur={false}
        className="col-span-full grid! grid-cols-subgrid gap-(--dimension-8)!"
        disabled={maximumQuantity <= 0}
        id={`quantity-${product.id}`}
        invalid={hasError}
        locale={money.locale}
        max={Math.max(maximumQuantity, purchaseItem.minimumQuantity)}
        min={first}
        onChange={onChange}
        onValueCommit={onValueCommit}
        size="lg"
        step={step}
        value={quantity}
      >
        <NumericInput.Control className="sf-purchase-form__quantity-control">
          <NumericInput.DecrementTrigger
            aria-label={cs.product.decrementQuantity}
            className="sf-purchase-form__quantity-trigger h-full"
            icon="token-icon-minus"
          />
          <NumericInput.Input
            aria-describedby={quantityDescription(
              inputId,
              hasError,
              step !== 1,
              false,
              adjustedFrom !== undefined,
            )}
            aria-label={cs.cart.quantity}
          />
          <NumericInput.IncrementTrigger
            aria-label={cs.product.incrementQuantity}
            className="sf-purchase-form__quantity-trigger h-full"
            icon="token-icon-plus"
          />
        </NumericInput.Control>
        <Button
          block
          className="max-lg:order-last"
          disabled={isBuyDisabled({
            adding,
            item: purchaseItem,
            maximum: maximumQuantity,
            ready,
            validQuantity,
          })}
          icon="token-icon-cart"
          onClick={() => {
            void addItem(
              productCartItem,
              quantity,
              variant?.priceTiers ?? product.detail.priceTiers,
            );
          }}
          severity="primary"
          size="md"
          title={purchaseUnavailableTitle(purchaseItem, cs, money)}
          uppercase
        >
          {cs.product.buy}
        </Button>
        {step !== 1 && (
          <NumericInput.StatusText
            align="center"
            className="col-start-1 justify-center text-center"
            id={`${inputId}-hint`}
            size="sm"
          >
            {cs.product.orderIncrement(purchaseAmount(step, money.locale), purchaseItem.unit)}
          </NumericInput.StatusText>
        )}
        {hasError && (
          <NumericInput.StatusText
            className="col-span-full text-start"
            id={`${inputId}-error`}
            size="sm"
            status="error"
          >
            {error}
          </NumericInput.StatusText>
        )}
        {adjustedFrom !== undefined && (
          <QuantityAdjustment
            from={adjustedFrom}
            id={`${inputId}-adjustment`}
            to={quantity}
            unit={productCartItem.unit}
          />
        )}
        {stockLimited && <StockLimitNotice item={productCartItem} />}
      </NumericInput>
    </div>
  );
};

export const ProductPurchaseForm = (props: ProductPurchaseFormProps) => {
  const { allowConfiguredCutting = false, cuttingSettings, product, variant, variants } = props;
  const table = useVariantTable(props);
  const backorders = useBackorders();
  if (variants === undefined || variants.length === 0) {
    const cutting =
      variant?.unit === "m"
        ? (cuttingSettings ?? configuredCutting(variant, allowConfiguredCutting))
        : undefined;
    const cutOnly = variant?.sku === AKROS_CUT_PILOT.sku && cuttingSettings !== undefined;
    return (
      <>
        {!cutOnly && (
          <div
            className="@container/sf-variants grid min-w-0 gap-(--dimension-8)"
            key={variant?.id ?? product.id}
          >
            <SingleProductPurchase product={product} variant={variant} />
            {backorders && ((variant ?? product).packageQuantity ?? 0) > 0 && (
              <VariantOrderControl mode="package" product={product} variant={variant} />
            )}
          </div>
        )}
        {cutting !== undefined && variant !== undefined && (
          <ProductCutting
            cartItem={getProductCartItem(product, variant)}
            cutting={cutting}
            variant={variant}
          />
        )}
      </>
    );
  }
  return (
    <VariantPurchaseTable
      allowConfiguredCutting={allowConfiguredCutting}
      product={product}
      table={table}
    />
  );
};
