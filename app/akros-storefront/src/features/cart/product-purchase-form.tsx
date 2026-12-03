"use client";

import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { Schema } from "effect";
import {
  AKROS_CUT_PILOT,
  MAX_CUT_PIECES,
  OrderCutSnapshotSchema,
} from "@app/merchandise/domain/merchandise-model";
import { Badge } from "@techsio/ui-kit/atoms/badge";
import { Link } from "@techsio/ui-kit/atoms/link";
import { useOptionalBrand } from "@/brand/brand-context";
import { Button } from "@techsio/ui-kit/atoms/button";
import { NumericInput } from "@techsio/ui-kit/atoms/numeric-input";
import { StatusText } from "@techsio/ui-kit/atoms/status-text";
import { Dialog } from "@techsio/ui-kit/molecules/dialog";
import { FormNumericInput } from "@techsio/ui-kit/molecules/form-numeric-input";
import { Slider } from "@techsio/ui-kit/molecules/slider";
import { Table } from "@techsio/ui-kit/organisms/table";
import { ProductVariantLink } from "@/components/product-variant-link";
import StoreLink from "@/components/store-link";
import { useProductVariants } from "@/features/cart/product-variants-context";

import { useCart } from "@/features/cart/cart-provider";
import { useDictionary, useFormatPrice, useMoney } from "@/ontos/market-context";
import type { CartQuote } from "@/ontos/quote";
import { marketRequestHeaders } from "@/ontos/market-locale";
import type { Dictionary } from "@/i18n";
import { priceUnavailableText } from "@/lib/format";
import { getProductStockStatus, stockStatusLabel } from "@/lib/product-stock";
import { getVariantRangeFilters, type NumericRange } from "@/lib/product-variant-filters";
import { VariantRangeFilter } from "./variant-range-filter";
import {
  matchesProductVariantSearch,
  normalizeCatalogSearchTerm,
} from "@/lib/product-variant-search";
import {
  getMaximumOrderQuantity,
  getLineTotal,
  getPackageQuantityConstraints,
  getPackagePurchaseQuantity,
  normalizeOrderQuantity,
} from "@/features/cart/cart-state";
import type { CartLine } from "@/features/cart/cart-state";
import type { CatalogPurchaseProduct, CatalogPurchaseVariant } from "@/ontos/catalog-types";
import {
  compareVariants,
  formatVariantLabel,
  VARIANT_PAGE_SIZE,
  type VariantTablePage,
} from "@/lib/product-variant-table";

interface CuttingSettings {
  productionLengthMm: number;
  minimumLengthMm: number;
  stepMm: number;
  maximumPieces?: number;
  cuttingNetMinorPerCut?: number;
}

const configuredCutting = (variant: CatalogPurchaseVariant | undefined, enabled: boolean) =>
  enabled && variant?.unit === "m" && variant.cutting?.enabled
    ? { ...variant.cutting, maximumPieces: MAX_CUT_PIECES }
    : undefined;

interface ProductPurchaseFormProps {
  product: CatalogPurchaseProduct;
  variant?: CatalogPurchaseVariant;
  /** Settings for the selected metre-based variant, supplied only when it is offered for cutting. */
  cuttingSettings?: CuttingSettings;
  allowConfiguredCutting?: boolean;
  /** Every variant of the table, or only its first page when `variantPage` is set. */
  variants?: CatalogPurchaseVariant[];
  /** A long table: the server sent its first page; filters, pages and search read every variant on demand. */
  variantPage?: VariantTablePage;
  initialVariantSearch?: string;
}

const noVariants: CatalogPurchaseVariant[] = [];
const isCutQuote = Schema.is(OrderCutSnapshotSchema);

const variantAvailabilityLabel = (cs: Dictionary, variant: CatalogPurchaseVariant): string =>
  stockStatusLabel(cs, getProductStockStatus(variant), variant.belowPackage, variant.unit);

const getVariantCartItem = (product: CatalogPurchaseProduct, variant: CatalogPurchaseVariant) => ({
  vatRate: product.vatRate,
  productId: product.id,
  variantId: variant.id,
  slug: product.slug,
  name: product.name,
  sku: variant.sku,
  imageSrc: variant.imageSrc ?? product.imageSrc,
  imageAlt: product.imageAlt,
  unit: variant.unit,
  minimumQuantity: variant.minimumQuantity,
  quantityStep: variant.quantityStep,
  stockCount: variant.stockCount,
  priceMinor: variant.priceMinor,
  priceExcludingVatMinor: variant.priceTiers.find((tier) => tier.priceMinor === variant.priceMinor)
    ?.priceExcludingVatMinor,
  ...(variant.customerPrice ? { yourPrice: true as const } : {}),
  variantLabel: formatVariantLabel(variant),
  // kg per sales unit from the source feed index; the server quote refreshes it from OntOS projection.
  ...(variant.sourceNetWeight ? { unitWeightKg: variant.sourceNetWeight } : {}),
});

function orderQuantityError(
  quantity: number,
  minimum: number,
  maximum: number,
  step: number,
  unit: string,
  cs: Dictionary,
  locale: string,
) {
  const format = (value: number) =>
    new Intl.NumberFormat(locale, { maximumFractionDigits: 6 }).format(value);
  if (!Number.isFinite(quantity)) return cs.product.quantityRequired;
  if (quantity < minimum) return cs.product.quantityMinimum(format(minimum), unit);
  if (quantity > maximum) return cs.product.quantityMaximum(format(maximum), unit);
  const lower = Number((Math.floor(quantity / step) * step).toFixed(6));
  const upper = Number((Math.ceil(quantity / step) * step).toFixed(6));
  return cs.product.quantityMultiple(format(step), unit, format(lower), format(upper));
}

interface VariantOrderControlProps {
  mode: "minimum" | "package";
  onAdd: (variant: CatalogPurchaseVariant, quantity: number) => void;
  product: CatalogPurchaseProduct;
  variant: CatalogPurchaseVariant;
}

/** A variant's quantity editor and purchase action, composed from UI-kit controls. */
function VariantOrderControl({ mode, onAdd, product, variant }: VariantOrderControlProps) {
  const cs = useDictionary();
  const money = useMoney();
  const inputId = useId();
  const isPackage = mode === "package";
  const sourcePackageQuantity = variant.packageQuantity ?? variant.minimumQuantity;
  const packageQuantity = getPackagePurchaseQuantity(
    getVariantCartItem(product, variant),
    sourcePackageQuantity,
  );
  const isAdjustedPackage = isPackage && packageQuantity !== sourcePackageQuantity;
  const countsPackages = isPackage && !isAdjustedPackage;
  const maximumOrderQuantity = getMaximumOrderQuantity(getVariantCartItem(product, variant));
  const packageConstraints = getPackageQuantityConstraints(
    getVariantCartItem(product, variant),
    packageQuantity,
  );
  const maximum = isAdjustedPackage
    ? Math.round(packageConstraints.max * packageQuantity * 1_000_000) / 1_000_000
    : isPackage
      ? packageConstraints.max
      : maximumOrderQuantity;
  const minimum = isAdjustedPackage
    ? Math.round(packageConstraints.min * packageQuantity * 1_000_000) / 1_000_000
    : isPackage
      ? packageConstraints.min
      : variant.minimumQuantity;
  const step = isPackage
    ? packageConstraints.step * (isAdjustedPackage ? packageQuantity : 1)
    : (variant.quantityStep ?? variant.minimumQuantity);
  const [selectedQuantity, setSelectedQuantity] = useState(minimum);
  const [showError, setShowError] = useState(false);
  const quantityToAdd = countsPackages
    ? Math.round(Math.max(selectedQuantity, 1) * packageQuantity * 1_000_000) / 1_000_000
    : selectedQuantity;
  const label = formatVariantLabel(variant);
  const validQuantity =
    Number.isFinite(selectedQuantity) &&
    selectedQuantity >= minimum &&
    selectedQuantity <= maximum &&
    (!countsPackages || Number.isInteger(selectedQuantity)) &&
    normalizeOrderQuantity(getVariantCartItem(product, variant), quantityToAdd) === quantityToAdd;
  const disabled =
    maximum <= 0 ||
    !validQuantity ||
    variant.priceMinor <= 0 ||
    !!variant.priceUnavailableReason ||
    !!variant.availabilityUnknown;
  const error =
    showError && !validQuantity
      ? countsPackages
        ? cs.product.packageQuantityInvalid
        : orderQuantityError(
            selectedQuantity,
            minimum,
            maximum,
            step,
            variant.unit,
            cs,
            money.locale,
          )
      : undefined;

  return (
    <NumericInput
      className={`sf-variant-table__order sf-variant-table__order--${mode} items-start! @max-sf-variant-table/sf-variants:grid-cols-[var(--sf-variant-table-compact-quantity-width)_minmax(0,1fr)]! @max-sf-variant-table/sf-variants:gap-(--dimension-8)! @max-sf-variant-table/sf-variants:border-0! @max-sf-variant-table/sf-variants:px-(--dimension-0)!`}
      id={inputId}
      locale={money.locale}
      disabled={maximum <= 0}
      max={maximum}
      min={minimum}
      onChange={(quantity) => {
        setSelectedQuantity(quantity);
        setShowError(false);
      }}
      onValueCommit={() => setShowError(true)}
      clampValueOnBlur
      invalid={!!error}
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
          aria-label={countsPackages ? cs.product.packagesOf(label) : cs.product.quantityOf(label)}
          aria-describedby={
            error ? `${inputId}-error` : !isPackage && step !== 1 ? `${inputId}-hint` : undefined
          }
          aria-errormessage={error ? `${inputId}-error` : undefined}
          onKeyDown={(event) => {
            if (event.key === "Enter") setShowError(true);
          }}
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
            ? "sf-variant-table__buy-button sf-variant-table__buy-button--package w-(--sf-variant-table-package-button-width) max-w-full justify-self-end"
            : "sf-variant-table__buy-button @max-sf-variant-table/sf-variants:min-h-(--dimension-44) @max-sf-variant-table/sf-variants:whitespace-normal! @max-sf-variant-table/sf-variants:[&>span]:flex-col! @max-sf-variant-table/sf-variants:[&>span]:items-center! @max-sf-variant-table/sf-variants:[&>span]:leading-(--sf-variant-table-compact-button-line-height)! @max-sf-variant-table/sf-variants:[&_small]:text-xs!"
        }
        disabled={disabled}
        onClick={() => onAdd(variant, quantityToAdd)}
        size="sm"
        uppercase
        severity={isPackage ? "secondary" : "primary"}
      >
        {isAdjustedPackage ? (
          <span>
            {cs.product.buy}
            <br />
            <small>
              {quantityToAdd.toLocaleString(money.locale)} {variant.unit}
            </small>
          </span>
        ) : isPackage ? (
          <span>
            {cs.variants.buyWhole}
            <br />
            {cs.variants.wholePackage}{" "}
            <small>
              ({packageQuantity.toLocaleString(money.locale)} {variant.unit})
            </small>
          </span>
        ) : (
          <span>
            {cs.product.buy} <small>({variant.unit})</small>
          </span>
        )}
      </Button>
      {!isPackage && step !== 1 && (
        <NumericInput.StatusText
          id={`${inputId}-hint`}
          className="col-start-1 justify-center text-center"
          size="sm"
          align="center"
        >
          {cs.product.orderIncrement(step.toLocaleString(money.locale), variant.unit)}
        </NumericInput.StatusText>
      )}
      {error && (
        <NumericInput.StatusText
          id={`${inputId}-error`}
          className="col-span-full text-start"
          size="sm"
          status="error"
        >
          {error}
        </NumericInput.StatusText>
      )}
    </NumericInput>
  );
}

/** First, last and the pages around the current one; a gap stands for the pages between. */
const pagerItems = (page: number, pageCount: number): (number | "gap")[] => {
  const pages = [...new Set([1, page - 1, page, page + 1, pageCount])]
    .filter((item) => item >= 1 && item <= pageCount)
    .sort((left, right) => left - right);
  return pages.flatMap((item, index) =>
    index > 0 && item - pages[index - 1] > 1 ? (["gap", item] as const) : [item],
  );
};

/** The variant table's pages: native buttons with the kit's pagination look applied once in globals.css. */
function VariantPager({
  page,
  pageCount,
  onPage,
}: {
  page: number;
  pageCount: number;
  onPage: (page: number) => void;
}) {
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
}

function ProductCutting({
  product,
  variant,
  cutting,
  inVariantRow = false,
}: {
  product: CatalogPurchaseProduct;
  variant: CatalogPurchaseVariant;
  cutting: CuttingSettings;
  inVariantRow?: boolean;
}) {
  const { addItem, adding, purchaseError } = useCart();
  const cs = useDictionary();
  const money = useMoney();
  const formatPrice = useFormatPrice();
  const contact = useOptionalBrand()?.contact;
  const cuttingId = useId();
  const cuttingTrigger = useRef<HTMLButtonElement>(null);
  const [cuttingOpen, setCuttingOpen] = useState(false);
  const [cutLength, setCutLength] = useState(0);
  const [lastValidCutLength, setLastValidCutLength] = useState(0);
  const [cutPieces, setCutPieces] = useState(1);
  const [cutOffer, setCutOffer] = useState<{
    key: string;
    line?: CartLine;
    netMinor?: number;
    message?: string;
    retryable?: boolean;
  }>();
  const [cutAttempt, setCutAttempt] = useState(0);
  const validCutPieces =
    Number.isSafeInteger(cutPieces) &&
    cutPieces > 0 &&
    cutPieces <= (cutting.maximumPieces ?? Infinity);
  const maxCutLength =
    cutting.minimumLengthMm +
    Math.floor((cutting.productionLengthMm - cutting.minimumLengthMm) / cutting.stepMm) *
      cutting.stepMm;
  const validCutLength = cutLength > 0 && cutLength === lastValidCutLength;
  const cutKey = `${product.id}:${variant?.id}:${cutLength}:${cutPieces}:${cutAttempt}`;
  const hasCheckout = cutting.maximumPieces !== undefined;
  const canQuoteCut = hasCheckout && cuttingOpen && validCutLength && validCutPieces;
  const currentCutOffer = canQuoteCut && cutOffer?.key === cutKey ? cutOffer : undefined;
  const quotedCut = currentCutOffer?.line?.cutQuote;
  const billableCutCount = quotedCut?.billableCutCount;
  const cuttingNetMinor = quotedCut && quotedCut.cuttingGrossMinor - quotedCut.cuttingVatMinor;
  useEffect(() => {
    if (!canQuoteCut) return;
    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      const quantity = (cutLength * cutPieces) / 1000;
      const price =
        variant.priceTiers.reduce(
          (best, tier) =>
            tier.minimumQuantity <= quantity &&
            (!best || tier.minimumQuantity > best.minimumQuantity)
              ? tier
              : best,
          undefined as CatalogPurchaseVariant["priceTiers"][number] | undefined,
        )?.priceMinor ?? variant.priceMinor;
      const line = {
        ...getVariantCartItem(product, variant),
        priceMinor: price,
        quantity,
        cut: { cutLengthMm: cutLength, pieceCount: cutPieces },
      };
      try {
        const response = await fetch("/api/ontos/cart", {
          method: "POST",
          headers: { "content-type": "application/json", ...marketRequestHeaders() },
          body: JSON.stringify({ cart: { version: 3, lines: [line] } }),
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8_000)]),
          cache: "no-store",
        });
        const body: Partial<CartQuote> = await response.json();
        const confirmed = body.cart?.lines?.[0]?.cutQuote;
        if (controller.signal.aborted) return;
        if (
          response.ok &&
          body.canCheckout === true &&
          isCutQuote(confirmed) &&
          confirmed.cutLengthMm === cutLength &&
          confirmed.pieceCount === cutPieces
        ) {
          const netMinor = body.totals?.netMinor;
          setCutOffer({
            key: cutKey,
            line: { ...line, cutQuote: confirmed },
            netMinor:
              typeof netMinor === "number" && Number.isSafeInteger(netMinor) ? netMinor : undefined,
          });
        } else {
          const issue = body.lineIssues?.[0]?.code;
          const stockIssue = issue === "INSUFFICIENT_STOCK" || issue === "OUT_OF_STOCK";
          setCutOffer({
            key: cutKey,
            message: stockIssue
              ? cs.product.cutting.insufficientBars
              : typeof body.issues?.[0] === "string"
                ? body.issues[0]
                : cs.product.cutting.offerUnavailable,
            retryable: response.status >= 500 || !issue || issue === "AVAILABILITY_UNKNOWN",
          });
        }
      } catch {
        if (!controller.signal.aborted)
          setCutOffer({
            key: cutKey,
            message: cs.product.cutting.offerUnavailable,
            retryable: true,
          });
      }
    }, 180);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [
    canQuoteCut,
    cs.product.cutting.insufficientBars,
    cs.product.cutting.offerUnavailable,
    cutKey,
    cutLength,
    cutPieces,
    product,
    variant,
  ]);
  return (
    <div
      className={
        inVariantRow
          ? "min-w-0 @max-sf-variant-table/sf-variants:w-full"
          : "col-span-full justify-self-end"
      }
    >
      <Button
        ref={cuttingTrigger}
        size="sm"
        type="button"
        appearance="outline"
        severity="secondary"
        className={
          inVariantRow
            ? "h-form-control-sm w-(--height-form-control-sm) shrink-0 px-(--dimension-0) @max-sf-variant-table/sf-variants:w-full"
            : undefined
        }
        icon="icon-[mdi--ruler]"
        aria-haspopup="dialog"
        aria-label={cs.product.cutting.title}
        title={inVariantRow ? cs.product.cutting.title : undefined}
        onClick={() => {
          setCutOffer(undefined);
          setCutLength(cutting.minimumLengthMm);
          setLastValidCutLength(cutting.minimumLengthMm);
          setCutPieces(1);
          setCuttingOpen(true);
        }}
      >
        <span
          className={inVariantRow ? "hidden @max-sf-variant-table/sf-variants:inline" : undefined}
        >
          {cs.product.cutting.title}
        </span>
      </Button>
      <Dialog
        customTrigger
        open={cuttingOpen}
        onOpenChange={({ open }) => setCuttingOpen(open)}
        finalFocusEl={() => cuttingTrigger.current}
        size="full"
        className="max-w-6xl! [--color-dialog-content-bg:var(--color-base)] [--height-dialog-center-h-max:calc(100dvh_-_var(--dimension-32))] max-lg:[--padding-dialog-content:var(--dimension-16)] max-lg:[--spacing-dialog-content:var(--dimension-8)]"
        closeLabel={cs.variants.close}
        title={
          <span className="flex flex-wrap items-center justify-between gap-(--dimension-16)">
            <span className="text-xl font-bold md:text-2xl">{cs.product.cutting.title}</span>
            {variant.sku === AKROS_CUT_PILOT.sku && (
              <Badge severity="primary" size="lg">
                {cs.product.cutting.pilot}
              </Badge>
            )}
          </span>
        }
        description={
          <>
            <span className="block font-medium">{formatVariantLabel(variant)}</span>
            <span className="mt-(--dimension-4) block text-xs">
              {cs.product.cutting.variantCode(variant.sku)}
            </span>
          </>
        }
      >
        <div className="grid min-w-0 gap-(--dimension-12) lg:gap-(--dimension-16)">
          <section
            className="min-w-0 rounded-sm border-(length:--border-sm) border-border-primary bg-fill-surface p-(--dimension-16)"
            aria-label={cs.product.cutting.requestedPieces}
          >
            <div className="px-(--dimension-24)">
              {maxCutLength > cutting.minimumLengthMm &&
                (["sm", "lg"] as const).map((size) => (
                  <Slider
                    key={size}
                    id={`${cuttingId}-${size}-ruler`}
                    className={size === "sm" ? "md:hidden" : "hidden md:flex"}
                    aria-label={[cs.product.length]}
                    min={cutting.minimumLengthMm}
                    max={maxCutLength}
                    step={cutting.stepMm}
                    size={size}
                    showMarkers
                    markerCount={size === "sm" ? 2 : 6}
                    formatValue={(value) => `${value.toLocaleString(money.locale)} mm`}
                    value={[lastValidCutLength]}
                    onChange={([value]) => {
                      if (value === undefined) return;
                      setCutLength(value);
                      setLastValidCutLength(value);
                    }}
                  />
                ))}
            </div>
            <div className="mt-(--dimension-12) grid min-w-0 gap-(--dimension-16) md:grid-cols-2 lg:mt-(--dimension-24) lg:gap-(--dimension-24)">
              <FormNumericInput
                id={`${cuttingId}-length`}
                label={cs.product.length}
                locale={money.locale}
                min={cutting.minimumLengthMm}
                max={maxCutLength}
                step={cutting.stepMm}
                value={cutLength}
                allowOverflow
                clampValueOnBlur={false}
                validateStatus={validCutLength ? "default" : "error"}
                helpText={validCutLength ? undefined : cs.product.cutting.invalidLength}
                onChange={(value) => {
                  setCutLength(value);
                  if (
                    Number.isSafeInteger(value) &&
                    value >= cutting.minimumLengthMm &&
                    value <= maxCutLength &&
                    (value - cutting.minimumLengthMm) % cutting.stepMm === 0
                  ) {
                    setLastValidCutLength(value);
                  }
                }}
              >
                <NumericInput.Control>
                  <NumericInput.Input />
                  <NumericInput.TriggerContainer>
                    <NumericInput.IncrementTrigger aria-label={cs.product.incrementQuantity} />
                    <NumericInput.DecrementTrigger aria-label={cs.product.decrementQuantity} />
                  </NumericInput.TriggerContainer>
                </NumericInput.Control>
              </FormNumericInput>
              <FormNumericInput
                id={`${cuttingId}-pieces`}
                label={cs.product.cutting.pieceCount}
                locale={money.locale}
                min={1}
                max={cutting.maximumPieces}
                step={1}
                value={cutPieces}
                allowOverflow
                clampValueOnBlur={false}
                validateStatus={validCutPieces ? "default" : "error"}
                helpText={validCutPieces ? undefined : cs.product.cutting.invalidPieceCount}
                onChange={setCutPieces}
              >
                <NumericInput.Control>
                  <NumericInput.Input />
                  <NumericInput.TriggerContainer>
                    <NumericInput.IncrementTrigger aria-label={cs.product.incrementQuantity} />
                    <NumericInput.DecrementTrigger aria-label={cs.product.decrementQuantity} />
                  </NumericInput.TriggerContainer>
                </NumericInput.Control>
              </FormNumericInput>
            </div>
          </section>
          <dl className="m-0 grid gap-(--dimension-12) rounded-sm border-(length:--border-sm) border-border-primary bg-fill-surface p-(--dimension-16) md:grid-cols-3">
            <div className="flex flex-wrap items-baseline gap-(--dimension-8) text-sm">
              <dt className="font-semibold">{cs.product.cutting.productionLength}</dt>
              <dd className="m-0">{cutting.productionLengthMm.toLocaleString(money.locale)} mm</dd>
            </div>
            <div className="flex flex-wrap items-baseline gap-(--dimension-8) text-sm md:justify-center">
              <dt className="font-semibold">{cs.product.cutting.increment}</dt>
              <dd className="m-0">{cutting.stepMm.toLocaleString(money.locale)} mm</dd>
            </div>
            {cutting.cuttingNetMinorPerCut !== undefined && (
              <div className="flex flex-wrap items-baseline gap-(--dimension-8) text-sm md:justify-end">
                <dt className="font-semibold">{cs.product.cutting.rate}</dt>
                <dd className="m-0">
                  {cs.product.cutting.excludingVat(formatPrice(cutting.cuttingNetMinorPerCut))}
                </dd>
              </div>
            )}
          </dl>
          <div className="grid min-w-0 gap-(--dimension-24) md:grid-cols-2 md:items-end">
            <aside
              className="grid min-w-0 gap-(--dimension-8) md:order-last"
              aria-label={cs.product.cutting.summary}
              aria-live="polite"
              aria-busy={canQuoteCut && !currentCutOffer}
            >
              {currentCutOffer?.netMinor !== undefined && cuttingNetMinor !== undefined && (
                <dl className="m-0 grid gap-(--dimension-8) text-sm">
                  <div className="flex flex-wrap items-baseline justify-between gap-(--dimension-12) bg-fill-surface p-(--dimension-8) lg:p-(--dimension-12)">
                    <dt>{cs.product.cutting.excludingVat(cs.product.cutting.material)}</dt>
                    <dd className="m-0 font-semibold tabular-nums">
                      {formatPrice(currentCutOffer.netMinor - cuttingNetMinor)}
                    </dd>
                  </div>
                  <div className="flex flex-wrap items-baseline justify-between gap-(--dimension-12) bg-fill-surface p-(--dimension-8) lg:p-(--dimension-12)">
                    <dt>
                      {billableCutCount === undefined
                        ? cs.product.cutting.cuts(quotedCut?.cutCount ?? 0)
                        : cs.product.cutting.billableCuts(billableCutCount)}
                    </dt>
                    <dd className="m-0 font-semibold tabular-nums">
                      {cs.product.cutting.excludingVat(formatPrice(cuttingNetMinor))}
                    </dd>
                  </div>
                </dl>
              )}
              <div className="grid min-w-0 gap-(--dimension-8) rounded-sm bg-primary-light p-(--dimension-12) lg:gap-(--dimension-12) lg:p-(--dimension-16)">
                {currentCutOffer?.line ? (
                  <>
                    {currentCutOffer.netMinor !== undefined && (
                      <div className="flex flex-wrap items-baseline justify-between gap-(--dimension-12)">
                        <span className="font-semibold">
                          {cs.product.cutting.totalExcludingVat}
                        </span>
                        <strong className="text-2xl tabular-nums">
                          {formatPrice(currentCutOffer.netMinor)}
                        </strong>
                      </div>
                    )}
                    <p className="m-0 text-right font-semibold tabular-nums">
                      {cs.product.cutting.includingVat(
                        formatPrice(getLineTotal(currentCutOffer.line)),
                      )}
                    </p>
                  </>
                ) : !hasCheckout || currentCutOffer?.message ? (
                  <StatusText status="warning" size="sm">
                    {currentCutOffer?.message ?? cs.product.cutting.offerUnavailable}
                  </StatusText>
                ) : canQuoteCut ? (
                  <StatusText size="sm">{cs.cart.quote.checking}</StatusText>
                ) : null}
                {currentCutOffer?.retryable && (
                  <div>
                    <Button
                      appearance="outline"
                      severity="secondary"
                      size="sm"
                      onClick={() => setCutAttempt((attempt) => attempt + 1)}
                    >
                      {cs.cart.quote.retry}
                    </Button>
                  </div>
                )}
                {hasCheckout && purchaseError && (
                  <StatusText status="error" role="alert">
                    {purchaseError}
                  </StatusText>
                )}
                <Button
                  className="w-full"
                  size="lg"
                  disabled={!currentCutOffer?.line || adding}
                  severity="primary"
                  onClick={async () => {
                    const line = currentCutOffer?.line;
                    if (line && (await addItem(line, line.quantity, variant.priceTiers)))
                      setCuttingOpen(false);
                  }}
                >
                  {cs.product.cutting.add}
                </Button>
              </div>
            </aside>
            <section className="grid min-w-0 justify-items-start gap-(--dimension-12) md:order-first">
              <h3 className="m-0 text-xl font-semibold">{cs.product.cutting.help}</h3>
              {contact?.phone && (
                <Link href={contact.phone.href} size="lg">
                  {contact.phone.display}
                </Link>
              )}
              {contact?.email ? (
                <Link href={`mailto:${contact.email}`} size="lg" className="break-all">
                  {contact.email}
                </Link>
              ) : (
                <StoreLink href="/kontakty">{cs.header.contacts}</StoreLink>
              )}
            </section>
          </div>
        </div>
      </Dialog>
    </div>
  );
}

export function ProductPurchaseForm({
  product,
  variant,
  cuttingSettings,
  variants,
  variantPage,
  allowConfiguredCutting = false,
  initialVariantSearch,
}: ProductPurchaseFormProps) {
  const { addItem, adding } = useCart();
  const cs = useDictionary();
  const money = useMoney();
  const formatPrice = useFormatPrice();
  const { list, load } = useProductVariants();
  // A long table holds every variant only once the shopper filtered or paged (one read for the product page).
  const allVariants = variantPage
    ? list.status === "ready"
      ? list.variants
      : undefined
    : (variants ?? noVariants);
  // Only dimensions read reliably from the source labels/parameters become filters; they apply live.
  const filters = useMemo(
    () =>
      allVariants
        ? getVariantRangeFilters(product, allVariants)
        : (variantPage?.filters ?? []).map(({ stops, ...filter }) => ({
            ...filter,
            values: new Map(stops.map((stop, index) => [String(index), stop] as const)),
          })),
    [product, allVariants, variantPage],
  );
  const [ranges, setRanges] = useState<Record<string, NumericRange>>({});
  const [filterRevision, setFilterRevision] = useState(0);
  const [page, setPage] = useState(1);
  const [quantity, setQuantity] = useState(variant?.minimumQuantity ?? product.minimumQuantity);
  const [showQuantityError, setShowQuantityError] = useState(false);
  const normalizedSearchTerm = normalizeCatalogSearchTerm(initialVariantSearch ?? "");
  const visibleVariants = useMemo(
    () =>
      allVariants
        ?.filter(
          (item) =>
            (!normalizedSearchTerm || matchesProductVariantSearch(item, normalizedSearchTerm)) &&
            filters.every((filter) => {
              const range = ranges[filter.id];
              const value = filter.values.get(item.id);
              return !range || (value !== undefined && value >= range[0] && value <= range[1]);
            }),
        )
        .sort(compareVariants),
    [allVariants, normalizedSearchTerm, filters, ranges],
  );
  const addVariant = useCallback(
    (variant: CatalogPurchaseVariant, selectedQuantity: number) => {
      void addItem(getVariantCartItem(product, variant), selectedQuantity, variant.priceTiers);
    },
    [addItem, product],
  );
  const visibleCount = visibleVariants?.length ?? variantPage?.matching ?? 0;
  const totalCount = allVariants?.length ?? variantPage?.total ?? 0;
  const pageCount = Math.max(1, Math.ceil(visibleCount / VARIANT_PAGE_SIZE));
  const currentPage = Math.min(page, pageCount);
  const pageOffset = (currentPage - 1) * VARIANT_PAGE_SIZE;
  // Until every variant is here the table keeps the server's first page (already searched and sorted).
  const shownVariants = visibleVariants
    ? visibleVariants.slice(pageOffset, pageOffset + VARIANT_PAGE_SIZE)
    : (variants ?? noVariants);
  const hasCuttingActions = shownVariants.some(
    (item) => configuredCutting(item, allowConfiguredCutting) !== undefined,
  );
  const waitingForAll =
    variantPage !== undefined &&
    allVariants === undefined &&
    (Object.keys(ranges).length > 0 || page > 1);
  useEffect(() => {
    // A failed read is offered again by its retry button, never in a loop.
    if (waitingForAll && list.status === "idle") load();
  }, [waitingForAll, list.status, load]);

  if (!variants?.length) {
    const purchaseItem = variant ?? product;
    const cutting = cuttingSettings ?? configuredCutting(variant, allowConfiguredCutting);
    const cutOnly = variant?.sku === AKROS_CUT_PILOT.sku && cuttingSettings !== undefined;
    // kg per sales unit (source feed index); absent stays unknown.
    const unitWeightKg = variant ? variant.sourceNetWeight : product.netWeight;
    const productCartItem = {
      vatRate: product.vatRate,
      productId: product.id,
      variantId: variant?.id,
      slug: product.slug,
      name: product.name,
      sku: purchaseItem.sku,
      imageSrc: variant?.imageSrc ?? product.imageSrc,
      imageAlt: product.imageAlt,
      unit: purchaseItem.unit,
      minimumQuantity: purchaseItem.minimumQuantity,
      quantityStep: purchaseItem.quantityStep,
      stockCount: purchaseItem.stockCount,
      priceMinor: purchaseItem.priceMinor,
      priceExcludingVatMinor: (variant?.priceTiers ?? product.detail.priceTiers).find(
        (tier) => tier.priceMinor === purchaseItem.priceMinor,
      )?.priceExcludingVatMinor,
      ...(purchaseItem.customerPrice ? { yourPrice: true as const } : {}),
      variantLabel: variant ? formatVariantLabel(variant) : undefined,
      ...(unitWeightKg ? { unitWeightKg } : {}),
    };
    const maximumQuantity = getMaximumOrderQuantity(productCartItem);
    const validQuantity =
      Number.isFinite(quantity) && normalizeOrderQuantity(productCartItem, quantity) === quantity;
    const step = purchaseItem.quantityStep ?? purchaseItem.minimumQuantity;
    const error =
      showQuantityError && !validQuantity
        ? orderQuantityError(
            quantity,
            purchaseItem.minimumQuantity,
            maximumQuantity,
            step,
            purchaseItem.unit,
            cs,
            money.locale,
          )
        : undefined;

    return (
      <div className="sf-purchase-form">
        {!cutOnly && (
          <NumericInput
            className="col-span-full grid! grid-cols-subgrid gap-(--dimension-8)!"
            id={`quantity-${product.id}`}
            locale={money.locale}
            // Nothing to buy (stock below one first order): the quantity cannot be edited either.
            disabled={maximumQuantity <= 0}
            min={purchaseItem.minimumQuantity}
            max={Math.max(maximumQuantity, purchaseItem.minimumQuantity)}
            step={step}
            onChange={(value) => {
              setQuantity(value);
              setShowQuantityError(false);
            }}
            // A typed quantity out of range is clamped on blur; an off-step one is flagged then.
            onValueCommit={() => setShowQuantityError(true)}
            invalid={!!error}
            size="lg"
            value={quantity}
          >
            <NumericInput.Control className="sf-purchase-form__quantity-control">
              <NumericInput.DecrementTrigger
                aria-label={cs.product.decrementQuantity}
                className="sf-purchase-form__quantity-trigger h-full"
                icon="token-icon-minus"
              />
              <NumericInput.Input aria-label={cs.cart.quantity} />
              <NumericInput.IncrementTrigger
                aria-label={cs.product.incrementQuantity}
                className="sf-purchase-form__quantity-trigger h-full"
                icon="token-icon-plus"
              />
            </NumericInput.Control>
            <Button
              block
              className="max-lg:order-last"
              disabled={
                adding ||
                maximumQuantity <= 0 ||
                !validQuantity ||
                purchaseItem.priceMinor <= 0 ||
                !!purchaseItem.priceUnavailableReason ||
                !!purchaseItem.availabilityUnknown
              }
              title={
                purchaseItem.priceUnavailableReason
                  ? cs.product.priceUnavailableTitle(
                      priceUnavailableText(purchaseItem.priceUnavailableReason, cs, money),
                    )
                  : purchaseItem.availabilityUnknown
                    ? stockStatusLabel(cs, "unknown")
                    : undefined
              }
              icon="token-icon-cart"
              onClick={() => {
                void addItem(
                  productCartItem,
                  quantity,
                  variant?.priceTiers ?? product.detail.priceTiers,
                );
              }}
              size="md"
              uppercase
              severity="primary"
            >
              {cs.product.buy}
            </Button>
            {step !== 1 && (
              <NumericInput.StatusText
                className="col-start-1 justify-center text-center"
                size="sm"
                align="center"
              >
                {cs.product.orderIncrement(step.toLocaleString(money.locale), purchaseItem.unit)}
              </NumericInput.StatusText>
            )}
            {error && (
              <NumericInput.StatusText
                className="col-span-full text-start"
                size="sm"
                status="error"
              >
                {error}
              </NumericInput.StatusText>
            )}
          </NumericInput>
        )}
        {cutting && variant?.unit === "m" && (
          <ProductCutting product={product} variant={variant} cutting={cutting} />
        )}
      </div>
    );
  }

  return (
    <div className="sf-variant-purchase @container/sf-variants">
      {filters.length > 0 && (
        <section className="w-full max-w-full rounded-sm border-(length:--border-sm) border-base-dark bg-base p-(--sf-variant-filter-padding) md:w-fit md:@max-sf-variant-table/sf-variants:w-full">
          <form
            aria-label={cs.product.variantFilters}
            className="sf-variant-purchase__filter-bar flex flex-col gap-y-(--dimension-12) md:flex-row md:flex-wrap md:items-baseline-last"
            onSubmit={(event) => event.preventDefault()}
          >
            {filters.map((filter) => (
              <VariantRangeFilter
                key={filter.id + filterRevision}
                filter={filter}
                value={ranges[filter.id] ?? filter.bounds}
                onChange={(value) => {
                  const previous = ranges[filter.id] ?? filter.bounds;
                  if (previous[0] === value[0] && previous[1] === value[1]) return;
                  setRanges((current) => ({ ...current, [filter.id]: value }));
                  setPage(1);
                }}
              />
            ))}
            <Button
              type="button"
              size="sm"
              appearance="outline"
              severity="secondary"
              onClick={() => {
                setRanges({});
                setPage(1);
                setFilterRevision((revision) => revision + 1);
              }}
            >
              {cs.variants.resetFilters}
            </Button>
          </form>
        </section>
      )}
      <output className="block m-0 text-sm text-fg-secondary">
        {cs.variants.shown(visibleCount, totalCount)}
      </output>
      {waitingForAll && list.status === "failed" ? (
        <p className="sf-variant-purchase__status" role="alert">
          {cs.variants.loadFailed}{" "}
          <Button type="button" size="sm" appearance="outline" severity="secondary" onClick={load}>
            {cs.variants.retry}
          </Button>
        </p>
      ) : (
        waitingForAll && (
          <output className="sf-variant-purchase__status">{cs.variants.loading}</output>
        )
      )}

      <>
        <div
          aria-busy={waitingForAll || undefined}
          className="sf-variant-data-table flex w-full flex-col overflow-hidden rounded-data-table border-(length:--border-width-data-table) border-data-table-border"
        >
          <div className="relative w-full overflow-auto">
            <Table
              aria-label={cs.product.variantsTitle}
              aria-rowcount={visibleCount + 1}
              className="sf-variant-data-table__table @max-sf-variant-table/sf-variants:block @max-sf-variant-table/sf-variants:[&_thead]:sr-only @max-sf-variant-table/sf-variants:[&_tbody]:grid @max-sf-variant-table/sf-variants:[&_tbody]:min-w-0 @max-sf-variant-table/sf-variants:[&_tbody]:gap-(--dimension-12)"
              showColumnBorder
              size="sm"
              style={{ tableLayout: "fixed" }}
              appearance="line"
            >
              <Table.Header>
                <Table.Row>
                  <Table.ColumnHeader
                    className="group/header relative"
                    style={{
                      width: "auto",
                      backgroundColor: "var(--color-data-table-bg)",
                      backgroundImage:
                        "linear-gradient(var(--color-data-table-header-bg), var(--color-data-table-header-bg))",
                    }}
                  >
                    <div className="inline-flex items-center gap-100 whitespace-nowrap">
                      {cs.product.table.name}
                    </div>
                  </Table.ColumnHeader>
                  <Table.ColumnHeader
                    className="group/header relative"
                    style={{
                      width: "16%",
                      backgroundColor: "var(--color-data-table-bg)",
                      backgroundImage:
                        "linear-gradient(var(--color-data-table-header-bg), var(--color-data-table-header-bg))",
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
                      width: "4%",
                      backgroundColor: "var(--color-data-table-bg)",
                      backgroundImage:
                        "linear-gradient(var(--color-data-table-header-bg), var(--color-data-table-header-bg))",
                    }}
                  >
                    <div className="inline-flex items-center gap-100 whitespace-nowrap">
                      {cs.product.table.unit}
                    </div>
                  </Table.ColumnHeader>
                  <Table.ColumnHeader
                    className="group/header relative"
                    style={{
                      width: "8%",
                      backgroundColor: "var(--color-data-table-bg)",
                      backgroundImage:
                        "linear-gradient(var(--color-data-table-header-bg), var(--color-data-table-header-bg))",
                    }}
                  >
                    <div className="inline-flex items-center gap-100 whitespace-nowrap">
                      {cs.product.table.availability}
                    </div>
                  </Table.ColumnHeader>
                  <Table.ColumnHeader
                    className="group/header relative"
                    style={{
                      width: "11%",
                      backgroundColor: "var(--color-data-table-bg)",
                      backgroundImage:
                        "linear-gradient(var(--color-data-table-header-bg), var(--color-data-table-header-bg))",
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
                      width: hasCuttingActions
                        ? "calc(var(--sf-variant-table-purchase-column-width) + var(--dimension-48))"
                        : "var(--sf-variant-table-purchase-column-width)",
                      backgroundColor: "var(--color-data-table-bg)",
                      backgroundImage:
                        "linear-gradient(var(--color-data-table-header-bg), var(--color-data-table-header-bg))",
                    }}
                  >
                    <div className="inline-flex items-center gap-100 whitespace-nowrap">
                      {cs.product.table.quantity}
                    </div>
                  </Table.ColumnHeader>
                </Table.Row>
              </Table.Header>
              <Table.Body>
                {shownVariants.map((item, index) => {
                  const rowCutting = configuredCutting(item, allowConfiguredCutting);
                  const label = formatVariantLabel(item);
                  const isAvailable = getProductStockStatus(item) === "in-stock";
                  const basePriceTier = item.priceTiers[0];
                  // A package of several units is bought only whole, so it gets the one control.
                  const sellsInPackages =
                    item.orderQuantityMode !== "MINIMUM_MULTIPLE" &&
                    item.packageQuantity !== undefined &&
                    item.packageQuantity > 1;
                  const hasSeparatePackage =
                    item.orderQuantityMode === "MINIMUM_MULTIPLE" &&
                    item.packageQuantity !== undefined &&
                    item.packageQuantity > 0;
                  // Native cells styled once in globals.css: these rows are rendered on the server.
                  return (
                    <tr
                      key={item.id}
                      aria-rowindex={pageOffset + index + 2}
                      className="sf-variant-data-table__row"
                    >
                      <td>
                        <div className="sf-variant-table__name">
                          <strong className="sf-variant-table__label">
                            <ProductVariantLink
                              slug={product.slug}
                              imageSrc={product.imageSrc}
                              variant={item}
                              label={label}
                            />
                          </strong>
                          <p className="sf-variant-table__list-only sf-variant-table__list-sku">
                            {cs.product.code}: {item.sku}
                          </p>
                        </div>
                      </td>
                      <td>
                        <span className="sf-variant-table__sku">
                          <span className="sf-variant-table__mobile-label">
                            {cs.product.code}:{" "}
                          </span>
                          <span>{item.sku}</span>
                        </span>
                      </td>
                      <td data-align="center">{item.unit}</td>
                      <td>
                        <strong
                          className="sf-variant-table__availability sf-variant-table__stock"
                          data-available={isAvailable}
                          title={
                            item.availabilityUnknown
                              ? cs.product.variantAvailabilityUnknown
                              : undefined
                          }
                        >
                          {variantAvailabilityLabel(cs, item)}
                        </strong>
                      </td>
                      <td>
                        <div className="sf-variant-table__price">
                          <div className="sf-variant-table__list-only sf-variant-table__list-stock">
                            <span
                              className="sf-variant-table__availability"
                              data-available={isAvailable}
                            >
                              {variantAvailabilityLabel(cs, item)}
                            </span>
                          </div>
                          {item.priceUnavailableReason ? (
                            <span className="grid gap-1">
                              <strong className="whitespace-normal!">
                                {cs.product.priceUnavailable}
                              </strong>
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
                              {basePriceTier && (
                                <small className="sf-variant-table__net">
                                  {formatPrice(basePriceTier.priceExcludingVatMinor)}{" "}
                                  {cs.product.excludingVat}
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
                            rowCutting === undefined
                              ? undefined
                              : "flex items-center justify-end gap-(--dimension-8) @max-sf-variant-table/sf-variants:grid @max-sf-variant-table/sf-variants:items-start @max-sf-variant-table/sf-variants:justify-stretch"
                          }
                        >
                          <div className="sf-variant-table__purchase-cell sf-variant-table__purchase-cell--row">
                            {sellsInPackages ? (
                              <>
                                <span aria-hidden="true" className="sf-variant-table__no-package">
                                  —
                                </span>
                                <VariantOrderControl
                                  mode="package"
                                  onAdd={addVariant}
                                  product={product}
                                  variant={item}
                                />
                              </>
                            ) : (
                              <>
                                <VariantOrderControl
                                  mode="minimum"
                                  onAdd={addVariant}
                                  product={product}
                                  variant={item}
                                />
                                {hasSeparatePackage ? (
                                  <VariantOrderControl
                                    mode="package"
                                    onAdd={addVariant}
                                    product={product}
                                    variant={item}
                                  />
                                ) : (
                                  <span aria-hidden="true" className="sf-variant-table__no-package">
                                    —
                                  </span>
                                )}
                              </>
                            )}
                          </div>
                          {rowCutting !== undefined && (
                            <ProductCutting
                              product={product}
                              variant={item}
                              cutting={rowCutting}
                              inVariantRow
                            />
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
                {visibleCount === 0 && (
                  <Table.Row>
                    <Table.Cell colSpan={6}>
                      <p className="sf-variant-purchase__empty">
                        {cs.product.noVariantsForFilters}
                      </p>
                    </Table.Cell>
                  </Table.Row>
                )}
              </Table.Body>
            </Table>
          </div>
        </div>
        {pageCount > 1 && (
          <VariantPager
            page={currentPage}
            pageCount={pageCount}
            onPage={(next) => {
              setPage(next);
              const section = document.getElementById("product-variants");
              if (section && section.getBoundingClientRect().top < 0)
                section.scrollIntoView({ block: "start" });
            }}
          />
        )}
      </>
    </div>
  );
}
