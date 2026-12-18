"use client";

import { useEffect, useState } from "react";
import { Button } from "@techsio/ui-kit/atoms/button";
import { Table } from "@techsio/ui-kit/organisms/table";
import { ProductVariantLink } from "@/components/product-variant-link";
import type { ProductVariantList } from "@/features/cart/product-variants-context";
import { useProductVariants } from "@/features/cart/product-variants-context";

import { useCart } from "@/features/cart/cart-provider";
import { useDictionary, useFormatPrice, useMoney } from "@/ontos/market-context";
import type { Dictionary } from "@/i18n";
import { priceUnavailableText } from "@/lib/format";
import { getProductStockStatus, stockStatusLabel } from "@/lib/product-stock";
import { getVariantRangeFilters } from "@/lib/product-variant-filters";
import type { NumericRange } from "@/lib/product-variant-filters";
import { OrderQuantityField, usePurchaseTotal } from "./order-quantity-field";
import { formatOrderQuantity, quantityRule } from "./order-quantity";
import { VariantRangeFilter } from "./variant-range-filter";
import {
  matchesProductVariantSearch,
  normalizeCatalogSearchTerm,
} from "@/lib/product-variant-search";
import type { CartItemSnapshot } from "@/features/cart/cart-state";
import type { CatalogPurchaseProduct, CatalogPurchaseVariant } from "@/ontos/catalog-types";
import {
  compareVariants,
  formatVariantLabel,
  VARIANT_PAGE_SIZE,
} from "@/lib/product-variant-table";
import type { VariantTablePage } from "@/lib/product-variant-table";

import {
  AKROS_CUT_PILOT,
  MAX_CUT_PIECES,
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

const variantAvailabilityLabel = (cs: Dictionary, variant: CatalogPurchaseVariant): string =>
  stockStatusLabel(cs, getProductStockStatus(variant), variant.belowPackage, variant.unit);

const getProductCartItem = (
  product: CatalogPurchaseProduct,
  variant?: CatalogPurchaseVariant,
): CartItemSnapshot => {
  const purchaseItem = variant ?? product;
  const unitWeightKg = variant ? variant.sourceNetWeight : product.netWeight;
  const item: CartItemSnapshot = {
    imageAlt: product.imageAlt,
    imageSrc: variant?.imageSrc ?? product.imageSrc,
    minimumQuantity: purchaseItem.minimumQuantity,
    name: product.name,
    packageQuantity: purchaseItem.packageQuantity,
    priceExcludingVatMinor: (variant?.priceTiers ?? product.detail.priceTiers).find(
      (tier) => tier.priceMinor === purchaseItem.priceMinor,
    )?.priceExcludingVatMinor,
    priceMinor: purchaseItem.priceMinor,
    productId: product.id,
    quantityStep: purchaseItem.quantityStep,
    sku: purchaseItem.sku,
    slug: product.slug,
    stockCount: purchaseItem.stockCount,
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

/** A buy button waits for the restored cart: until then the server-rendered button has no click handler. */
const isBuyDisabled = ({
  adding,
  item,
  maximum,
  ready,
}: {
  adding: boolean;
  item: CatalogPurchaseProduct | CatalogPurchaseVariant;
  maximum: number;
  ready: boolean;
}) => !ready || adding || maximum <= 0 || isPurchaseUnavailable(item);

interface VariantOrderControlProps {
  onAdd: (variant: CatalogPurchaseVariant, quantity: number) => void;
  product: CatalogPurchaseProduct;
  variant: CatalogPurchaseVariant;
}

/** A variant's quantity and its buy button: the shared quantity control, one per row. */
const VariantOrderControl = ({ onAdd, product, variant }: VariantOrderControlProps) => {
  const { adding, ready } = useCart();
  const cs = useDictionary();
  const money = useMoney();
  const item = getProductCartItem(product, variant);
  const rule = quantityRule(item);
  const [quantity, setQuantity] = useState(rule.minimum);
  const totalFor = usePurchaseTotal(item, variant.priceTiers);
  const label = formatVariantLabel(variant);
  const amount = formatOrderQuantity(quantity, money.locale, rule);
  return (
    <OrderQuantityField
      action={
        <Button
          aria-label={cs.quantity.buyLabel(amount, variant.unit, label)}
          block
          className="sf-quantity__buy"
          disabled={isBuyDisabled({ adding, item: variant, maximum: rule.maximum, ready })}
          onClick={() => onAdd(variant, quantity)}
          severity="primary"
          size="sm"
          title={purchaseUnavailableTitle(variant, cs, money)}
          type="button"
          uppercase
        >
          {cs.quantity.buy(amount, variant.unit)}
        </Button>
      }
      className="sf-variant-table__order"
      label={label}
      onValueChange={setQuantity}
      rule={rule}
      startsAtMinimum
      totalFor={totalFor}
      value={quantity}
    />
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

const filterVariants = (
  allVariants: CatalogPurchaseVariant[] | undefined,
  filters: ReturnType<typeof getRangeFilters>,
  ranges: Record<string, NumericRange>,
  normalizedSearchTerm: string,
) =>
  allVariants
    ?.filter(
      (item) =>
        (normalizedSearchTerm === "" || matchesProductVariantSearch(item, normalizedSearchTerm)) &&
        filters.every((filter) => {
          const range = ranges[filter.id];
          const value = filter.values.get(item.id);
          return (
            range === undefined || (value !== undefined && value >= range[0] && value <= range[1])
          );
        }),
    )
    .toSorted(compareVariants);

const useVariantTable = ({
  initialVariantSearch,
  product,
  variantPage,
  variants,
}: ProductPurchaseFormProps) => {
  const { list, load } = useProductVariants();
  // A long table holds every variant only after the shopper filters or pages.
  const allVariants = getAllVariants(list, variantPage, variants);
  const filters = getRangeFilters(product, allVariants, variantPage);
  const [ranges, setRanges] = useState<Record<string, NumericRange>>({});
  const [filterRevision, setFilterRevision] = useState(0);
  const [page, setPage] = useState(1);
  const normalizedSearchTerm = normalizeCatalogSearchTerm(initialVariantSearch ?? "");
  const visibleVariants = filterVariants(allVariants, filters, ranges, normalizedSearchTerm);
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
  return {
    currentPage,
    filterRevision,
    filters,
    list,
    load,
    pageCount,
    pageOffset,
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

const VariantRow = ({
  allowConfiguredCutting,
  index,
  item,
  onAdd,
  pageOffset,
  product,
}: {
  allowConfiguredCutting: boolean;
  index: number;
  item: CatalogPurchaseVariant;
  onAdd: VariantOrderControlProps["onAdd"];
  pageOffset: number;
  product: CatalogPurchaseProduct;
}) => {
  const cs = useDictionary();
  const money = useMoney();
  const formatPrice = useFormatPrice();
  const label = formatVariantLabel(item);
  const isAvailable = getProductStockStatus(item) === "in-stock";
  const [basePriceTier] = item.priceTiers;
  const cutting = configuredCutting(item, allowConfiguredCutting);
  // Native cells styled once in globals.css: these rows are rendered on the server.
  return (
    <tr aria-rowindex={pageOffset + index + 2} className="sf-variant-data-table__row" key={item.id}>
      <td aria-label={label}>
        <div className="sf-variant-table__name">
          <strong className="sf-variant-table__label">
            <ProductVariantLink
              imageSrc={product.imageSrc}
              label={label}
              slug={product.slug}
              variant={item}
            />
          </strong>
          <p className="sf-variant-table__list-only sf-variant-table__list-sku">
            {cs.product.code}: {item.sku}
          </p>
        </div>
      </td>
      <td aria-label={item.sku}>
        <span className="sf-variant-table__sku">
          <span className="sf-variant-table__mobile-label">{cs.product.code}: </span>
          <span>{item.sku}</span>
        </span>
      </td>
      <td data-align="center">{item.unit}</td>
      <td>
        <strong
          className="sf-variant-table__availability sf-variant-table__stock"
          data-available={isAvailable}
          title={
            item.availabilityUnknown === true ? cs.product.variantAvailabilityUnknown : undefined
          }
        >
          {variantAvailabilityLabel(cs, item)}
        </strong>
      </td>
      <td>
        <div className="sf-variant-table__price">
          <div className="sf-variant-table__list-only sf-variant-table__list-stock">
            <span className="sf-variant-table__availability" data-available={isAvailable}>
              {variantAvailabilityLabel(cs, item)}
            </span>
          </div>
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
                item.originalPriceMinor > item.priceMinor && (
                  <s className="text-xs text-fg-secondary">
                    {formatPrice(item.originalPriceMinor)}
                  </s>
                )}
              <strong className="sf-variant-table__amount">
                {formatPrice(item.priceMinor).replace(/\s(?=\S+$)/u, " ")}
                <span className="sf-variant-table__mobile-label sf-variant-table__unit">
                  {" "}
                  / {item.unit}
                </span>
              </strong>
              {basePriceTier !== undefined && (
                <small className="sf-variant-table__net">
                  {formatPrice(basePriceTier.priceExcludingVatMinor)} {cs.product.excludingVat}
                </small>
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
      <td data-align="center">
        <div
          className={
            cutting === undefined
              ? undefined
              : "flex items-center justify-end gap-(--dimension-8) @max-sf-variant-table/sf-variants:grid @max-sf-variant-table/sf-variants:items-start @max-sf-variant-table/sf-variants:justify-stretch"
          }
        >
          <div className="sf-variant-table__purchase-cell">
            <VariantOrderControl onAdd={onAdd} product={product} variant={item} />
          </div>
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
    </tr>
  );
};

const VariantPurchaseTable = ({
  allowConfiguredCutting,
  onAdd,
  product,
  table,
}: {
  allowConfiguredCutting: boolean;
  onAdd: VariantOrderControlProps["onAdd"];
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
    ranges,
    setFilterRevision,
    setPage,
    setRanges,
    shownVariants,
    totalCount,
    visibleCount,
    waitingForAll,
  } = table;
  const hasCutting = shownVariants.some(
    (item) => configuredCutting(item, allowConfiguredCutting) !== undefined,
  );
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
                  setRanges((current) => ({ ...current, [filter.id]: value }));
                  setPage(1);
                }}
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
        {cs.variants.shown(visibleCount, totalCount)}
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
            className="sf-variant-data-table__table @max-sf-variant-table/sf-variants:block @max-sf-variant-table/sf-variants:[&_thead]:sr-only @max-sf-variant-table/sf-variants:[&_tbody]:grid @max-sf-variant-table/sf-variants:[&_tbody]:min-w-0 @max-sf-variant-table/sf-variants:[&_tbody]:gap-(--dimension-12)"
            showColumnBorder
            size="sm"
            style={{ tableLayout: "fixed" }}
          >
            <Table.Header>
              <Table.Row>
                <Table.ColumnHeader
                  className="group/header relative"
                  style={{
                    ...tableHeaderStyle,
                    width: "auto",
                  }}
                >
                  <div className="inline-flex items-center gap-100 whitespace-nowrap">
                    {cs.product.table.name}
                  </div>
                </Table.ColumnHeader>
                <Table.ColumnHeader
                  className="group/header relative"
                  style={{
                    ...tableHeaderStyle,
                    width: "16%",
                  }}
                >
                  <div className="inline-flex items-center gap-100 whitespace-nowrap">
                    {cs.product.table.code}
                  </div>
                </Table.ColumnHeader>
                <Table.ColumnHeader
                  align="center"
                  className="group/header relative"
                  style={{
                    ...tableHeaderStyle,
                    width: "4%",
                  }}
                >
                  <div className="inline-flex items-center gap-100 whitespace-nowrap">
                    {cs.product.table.unit}
                  </div>
                </Table.ColumnHeader>
                <Table.ColumnHeader
                  className="group/header relative"
                  style={{
                    ...tableHeaderStyle,
                    width: "8%",
                  }}
                >
                  <div className="inline-flex items-center gap-100 whitespace-nowrap">
                    {cs.product.table.availability}
                  </div>
                </Table.ColumnHeader>
                <Table.ColumnHeader
                  className="group/header relative"
                  style={{
                    ...tableHeaderStyle,
                    width: "11%",
                  }}
                >
                  <div className="inline-flex items-center gap-100 whitespace-nowrap">
                    {cs.product.table.price}
                  </div>
                </Table.ColumnHeader>
                <Table.ColumnHeader
                  align="center"
                  className="group/header relative"
                  style={{
                    ...tableHeaderStyle,
                    width: hasCutting
                      ? "var(--sf-variant-table-purchase-column-with-cutting-width)"
                      : "var(--sf-variant-table-purchase-column-width)",
                  }}
                >
                  <div className="inline-flex items-center gap-100 whitespace-nowrap">
                    {cs.product.table.quantity}
                  </div>
                </Table.ColumnHeader>
              </Table.Row>
            </Table.Header>
            <Table.Body>
              {shownVariants.map((item, index) => (
                <VariantRow
                  allowConfiguredCutting={allowConfiguredCutting}
                  index={index}
                  item={item}
                  key={item.id}
                  onAdd={onAdd}
                  pageOffset={pageOffset}
                  product={product}
                />
              ))}
              {visibleCount === 0 && (
                <Table.Row>
                  <Table.Cell colSpan={6}>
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
  const item = getProductCartItem(product, variant);
  const purchaseItem = variant ?? product;
  const priceTiers = variant?.priceTiers ?? product.detail.priceTiers;
  const rule = quantityRule(item);
  const [quantity, setQuantity] = useState(rule.minimum);
  const totalFor = usePurchaseTotal(item, priceTiers);
  const amount = formatOrderQuantity(quantity, money.locale, rule);
  return (
    <OrderQuantityField
      action={
        <Button
          aria-label={cs.quantity.buyLabel(amount, purchaseItem.unit, item.variantLabel ?? item.name)}
          block
          className="sf-quantity__buy max-lg:order-last"
          disabled={isBuyDisabled({ adding, item: purchaseItem, maximum: rule.maximum, ready })}
          icon="token-icon-cart"
          onClick={() => {
            void addItem(item, quantity, priceTiers);
          }}
          severity="primary"
          size="md"
          title={purchaseUnavailableTitle(purchaseItem, cs, money)}
          type="button"
          uppercase
        >
          {cs.quantity.buy(amount, purchaseItem.unit)}
        </Button>
      }
      className="sf-purchase-form"
      label={item.variantLabel ?? item.name}
      onValueChange={setQuantity}
      rule={rule}
      size="lg"
      startsAtMinimum
      totalFor={totalFor}
      value={quantity}
    />
  );
};

export const ProductPurchaseForm = (props: ProductPurchaseFormProps) => {
  const { allowConfiguredCutting = false, cuttingSettings, product, variant, variants } = props;
  const { addItem } = useCart();
  const table = useVariantTable(props);
  const addVariant: VariantOrderControlProps["onAdd"] = (selectedVariant, selectedQuantity) => {
    void addItem(
      getProductCartItem(product, selectedVariant),
      selectedQuantity,
      selectedVariant.priceTiers,
    );
  };
  if (variants === undefined || variants.length === 0) {
    const cutting =
      variant?.unit === "m"
        ? (cuttingSettings ?? configuredCutting(variant, allowConfiguredCutting))
        : undefined;
    const cutOnly = variant?.sku === AKROS_CUT_PILOT.sku && cuttingSettings !== undefined;
    return (
      <>
        {!cutOnly && (
          <SingleProductPurchase product={product} variant={variant} />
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
      onAdd={addVariant}
      product={product}
      table={table}
    />
  );
};
