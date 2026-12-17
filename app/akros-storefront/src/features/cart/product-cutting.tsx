"use client";

import { useSearchParams } from "next/navigation";
import { useEffect, useId, useReducer, useRef, useState } from "react";
import { AKROS_CUT_PILOT } from "@app/merchandise-storefront-contracts/merchandise-model";
import { Badge } from "@techsio/ui-kit/atoms/badge";
import { NumericInput } from "@techsio/ui-kit/atoms/numeric-input";
import { formatVariantLabel } from "@/lib/product-variant-table";
import { readCutPreset } from "@/lib/product-variant-links";
import { Button } from "@techsio/ui-kit/atoms/button";
import { Link } from "@techsio/ui-kit/atoms/link";
import { StatusText } from "@techsio/ui-kit/atoms/status-text";
import { Tooltip } from "@techsio/ui-kit/atoms/tooltip";
import { Dialog } from "@techsio/ui-kit/molecules/dialog";
import { FormNumericInput } from "@techsio/ui-kit/molecules/form-numeric-input";
import { Slider } from "@techsio/ui-kit/molecules/slider";
import { useOptionalBrand } from "@/brand/brand-context";
import StoreLink from "@/components/store-link";
import { useCart } from "@/features/cart/cart-provider";
import { getLineTotal } from "@/features/cart/cart-state";
import type { CartItemSnapshot, CartLine } from "@/features/cart/cart-state";
import type { CatalogPurchaseVariant } from "@/ontos/catalog-types";
import { useDictionary, useFormatPrice, useMoney } from "@/ontos/market-context";
import { subscribeCutOffer } from "./cut-offer";
import type { CutOffer } from "./cut-offer";
import type { CuttingSettings } from "./product-purchase-form";

interface CutForm {
  attempt: number;
  lastValidCutLength: number;
  length: number;
  open: boolean;
  pieces: number;
}

type CutFormAction =
  | { length: number; type: "open" }
  | { length: number; type: "length"; valid: boolean }
  | { pieces: number; type: "pieces" }
  | { type: "close" | "retry" };

const initialForm: CutForm = {
  attempt: 0,
  lastValidCutLength: 0,
  length: 0,
  open: false,
  pieces: 1,
};
const cutFormReducer = (state: CutForm, action: CutFormAction): CutForm => {
  switch (action.type) {
    case "open": {
      return {
        ...initialForm,
        lastValidCutLength: action.length,
        length: action.length,
        open: true,
      };
    }
    case "close": {
      return { ...state, open: false };
    }
    case "length": {
      return {
        ...state,
        lastValidCutLength: action.valid ? action.length : state.lastValidCutLength,
        length: action.length,
      };
    }
    case "pieces": {
      return { ...state, pieces: action.pieces };
    }
    case "retry": {
      return { ...state, attempt: state.attempt + 1 };
    }
    default: {
      return state;
    }
  }
};

interface CutControlsProps {
  changeLength: (length: number) => void;
  changePieces: (pieces: number) => void;
  cutLength: number;
  cutPieces: number;
  cutting: CuttingSettings;
  lastValidCutLength: number;
  maxCutLength: number;
  validCutLength: boolean;
  validCutPieces: boolean;
}

const CutControls = ({
  changeLength,
  changePieces,
  cutLength,
  cutPieces,
  cutting,
  lastValidCutLength,
  maxCutLength,
  validCutLength,
  validCutPieces,
}: CutControlsProps) => {
  const cs = useDictionary();
  const money = useMoney();
  const cuttingId = useId();
  return (
    <section
      aria-label={cs.product.cutting.requestedPieces}
      className="min-w-0 rounded-sm border-(length:--border-sm) border-border-primary bg-fill-surface p-(--dimension-16)"
    >
      <div className="px-(--dimension-24)">
        {maxCutLength > cutting.minimumLengthMm &&
          (["sm", "lg"] as const).map((size) => (
            <Slider
              aria-label={[cs.product.length]}
              className={size === "sm" ? "md:hidden" : "hidden md:flex"}
              formatValue={(value) => `${value.toLocaleString(money.locale)} mm`}
              id={`${cuttingId}-${size}-ruler`}
              key={size}
              markerCount={size === "sm" ? 2 : 6}
              max={maxCutLength}
              min={cutting.minimumLengthMm}
              onChange={([value]) => {
                if (value !== undefined) {
                  changeLength(value);
                }
              }}
              showMarkers
              size={size}
              step={cutting.stepMm}
              value={[lastValidCutLength]}
            />
          ))}
      </div>
      <div className="mt-(--dimension-12) grid min-w-0 gap-(--dimension-16) md:grid-cols-2 lg:mt-(--dimension-24) lg:gap-(--dimension-24)">
        <FormNumericInput
          allowOverflow
          clampValueOnBlur={false}
          helpText={validCutLength ? undefined : cs.product.cutting.invalidLength}
          id={`${cuttingId}-length`}
          label={cs.product.length}
          locale={money.locale}
          max={maxCutLength}
          min={cutting.minimumLengthMm}
          onChange={changeLength}
          step={cutting.stepMm}
          validateStatus={validCutLength ? "default" : "error"}
          value={cutLength}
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
          allowOverflow
          clampValueOnBlur={false}
          helpText={validCutPieces ? undefined : cs.product.cutting.invalidPieceCount}
          id={`${cuttingId}-pieces`}
          label={cs.product.cutting.pieceCount}
          locale={money.locale}
          max={cutting.maximumPieces}
          min={1}
          onChange={changePieces}
          step={1}
          validateStatus={validCutPieces ? "default" : "error"}
          value={cutPieces}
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
  );
};

const CutRates = ({ cutting }: { cutting: CuttingSettings }) => {
  const cs = useDictionary();
  const money = useMoney();
  const formatPrice = useFormatPrice();
  return (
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
  );
};

const CutHelp = () => {
  const cs = useDictionary();
  const contact = useOptionalBrand()?.contact;
  return (
    <section className="grid min-w-0 justify-items-start gap-(--dimension-12) md:order-first">
      <h3 className="m-0 text-xl font-semibold">{cs.product.cutting.help}</h3>
      {contact?.phone !== undefined && (
        <Link href={contact.phone.href} size="lg">
          {contact.phone.display}
        </Link>
      )}
      {contact?.email !== undefined && contact.email !== "" ? (
        <Link className="break-all" href={`mailto:${contact.email}`} size="lg">
          {contact.email}
        </Link>
      ) : (
        <StoreLink href="/kontakty">{cs.header.contacts}</StoreLink>
      )}
    </section>
  );
};

const CutBreakdown = ({ line, netMinor }: { line: CartLine; netMinor: number }) => {
  const cs = useDictionary();
  const formatPrice = useFormatPrice();
  const quotedCut = line.cutQuote;
  if (quotedCut === undefined) {
    return null;
  }
  const { billableCutCount, cuttingGrossMinor, cuttingVatMinor } = quotedCut;
  const cuttingNetMinor = cuttingGrossMinor - cuttingVatMinor;
  return (
    <dl className="m-0 grid gap-(--dimension-8) text-sm">
      <div className="flex flex-wrap items-baseline justify-between gap-(--dimension-12) bg-fill-surface p-(--dimension-8) lg:p-(--dimension-12)">
        <dt>{cs.product.cutting.excludingVat(cs.product.cutting.material)}</dt>
        <dd className="m-0 font-semibold tabular-nums">
          {formatPrice(netMinor - cuttingNetMinor)}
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
  );
};

const CutPrice = ({ line, netMinor }: { line: CartLine; netMinor?: number }) => {
  const cs = useDictionary();
  const formatPrice = useFormatPrice();
  const formatTotal = (minor: number | null) => (minor === null ? "—" : formatPrice(minor));
  return (
    <>
      {netMinor !== undefined && (
        <div className="flex flex-wrap items-baseline justify-between gap-(--dimension-12)">
          <span className="font-semibold">{cs.product.cutting.totalExcludingVat}</span>
          <strong className="text-2xl tabular-nums">{formatPrice(netMinor)}</strong>
        </div>
      )}
      <p className="m-0 text-right font-semibold tabular-nums">
        {cs.product.cutting.includingVat(formatTotal(getLineTotal(line)))}
      </p>
    </>
  );
};

const CutQuoteContent = ({
  canQuote,
  hasCheckout,
  offer,
}: {
  canQuote: boolean;
  hasCheckout: boolean;
  offer?: CutOffer;
}) => {
  const cs = useDictionary();
  if (offer?.line !== undefined) {
    return <CutPrice line={offer.line} netMinor={offer.netMinor} />;
  }
  if (!hasCheckout || offer?.message !== undefined) {
    return (
      <StatusText size="sm" status="warning">
        {offer?.message ?? cs.product.cutting.offerUnavailable}
      </StatusText>
    );
  }
  return canQuote ? <StatusText size="sm">{cs.cart.quote.checking}</StatusText> : null;
};

interface CutSummaryProps {
  adding: boolean;
  canQuote: boolean;
  hasCheckout: boolean;
  offer?: CutOffer;
  onAdd: () => void;
  onRetry: () => void;
  purchaseError: string;
}

const CutSummary = ({
  adding,
  canQuote,
  hasCheckout,
  offer,
  onAdd,
  onRetry,
  purchaseError,
}: CutSummaryProps) => {
  const cs = useDictionary();
  return (
    <aside
      aria-busy={canQuote && offer === undefined}
      aria-label={cs.product.cutting.summary}
      aria-live="polite"
      className="grid min-w-0 gap-(--dimension-8) md:order-last"
    >
      {offer?.line !== undefined && offer.netMinor !== undefined && (
        <CutBreakdown line={offer.line} netMinor={offer.netMinor} />
      )}
      <div className="grid min-w-0 gap-(--dimension-8) rounded-sm bg-primary-light p-(--dimension-12) lg:gap-(--dimension-12) lg:p-(--dimension-16)">
        <CutQuoteContent canQuote={canQuote} hasCheckout={hasCheckout} offer={offer} />
        {offer?.retryable === true && (
          <div>
            <Button appearance="outline" onClick={onRetry} severity="secondary" size="sm">
              {cs.cart.quote.retry}
            </Button>
          </div>
        )}
        {hasCheckout && purchaseError !== "" && (
          <StatusText role="alert" status="error">
            {purchaseError}
          </StatusText>
        )}
        <Button
          className="w-full"
          disabled={offer?.line === undefined || adding}
          onClick={onAdd}
          severity="primary"
          size="lg"
        >
          {cs.product.cutting.add}
        </Button>
      </div>
    </aside>
  );
};

export const ProductCutting = ({
  cartItem,
  cutting,
  inVariantRow = false,
  variant,
}: {
  cartItem: CartItemSnapshot;
  cutting: CuttingSettings;
  inVariantRow?: boolean;
  variant: CatalogPurchaseVariant;
}) => {
  const { adding, addItem, purchaseError } = useCart();
  const cs = useDictionary();
  const cuttingTrigger = useRef<HTMLButtonElement>(null);
  const cutPreset = readCutPreset(useSearchParams(), variant.id);
  const maxCutLength =
    cutting.minimumLengthMm +
    Math.floor((cutting.productionLengthMm - cutting.minimumLengthMm) / cutting.stepMm) *
      cutting.stepMm;
  const isValidLength = (length: number) =>
    Number.isSafeInteger(length) &&
    length >= cutting.minimumLengthMm &&
    length <= maxCutLength &&
    (length - cutting.minimumLengthMm) % cutting.stepMm === 0;
  const [form, dispatch] = useReducer(cutFormReducer, cutPreset, (preset) =>
    preset === undefined
      ? initialForm
      : {
          ...initialForm,
          lastValidCutLength: isValidLength(preset.length)
            ? preset.length
            : cutting.minimumLengthMm,
          length: preset.length,
          open: true,
          pieces: preset.pieces,
        },
  );
  const [cutOffer, setCutOffer] = useState<CutOffer>();
  const {
    attempt,
    lastValidCutLength,
    length: cutLength,
    open: cuttingOpen,
    pieces: cutPieces,
  } = form;
  const validCutPieces =
    Number.isSafeInteger(cutPieces) &&
    cutPieces > 0 &&
    cutPieces <= (cutting.maximumPieces ?? Infinity);
  const validCutLength = cutLength > 0 && cutLength === lastValidCutLength;
  const cutKey = `${cartItem.productId}:${variant.id}:${cutLength}:${cutPieces}:${attempt}`;
  const hasCheckout = cutting.maximumPieces !== undefined;
  const canQuoteCut = hasCheckout && cuttingOpen && validCutLength && validCutPieces;
  const currentCutOffer = canQuoteCut && cutOffer?.key === cutKey ? cutOffer : undefined;
  const { insufficientBars, offerUnavailable, unverifiedBars } = cs.product.cutting;
  useEffect(
    () =>
      subscribeCutOffer(
        canQuoteCut,
        {
          cartItem,
          cutKey,
          cutLength,
          cutPieces,
          insufficientBars,
          unavailable: offerUnavailable,
          unverifiedBars,
          variant,
        },
        setCutOffer,
      ),
    [
      canQuoteCut,
      cartItem,
      cutKey,
      cutLength,
      cutPieces,
      insufficientBars,
      offerUnavailable,
      unverifiedBars,
      variant,
    ],
  );
  const changeLength = (length: number) =>
    dispatch({
      length,
      type: "length",
      valid: isValidLength(length),
    });
  const close = () => dispatch({ type: "close" });
  const addCut = async () => {
    const line = currentCutOffer?.line;
    if (line !== undefined && (await addItem(line, line.quantity, variant.priceTiers))) {
      close();
    }
  };
  return (
    <div
      className={
        inVariantRow
          ? "grid min-w-0 @max-sf-variant-table/sf-variants:w-full"
          : "col-span-full grid justify-self-end"
      }
    >
      <Tooltip closeOnClick content={cs.product.cutting.title} placement="bottom">
        <Button
          appearance="outline"
          aria-haspopup="dialog"
          aria-label={cs.product.cutting.title}
          className={
            inVariantRow
              ? "h-form-control-sm w-(--height-form-control-sm) shrink-0 px-(--dimension-0) [--color-button-border-secondary:var(--color-border-primary)] @max-sf-variant-table/sf-variants:w-full"
              : "[--color-button-border-secondary:var(--color-border-primary)]"
          }
          icon="icon-[mdi--ruler]"
          onClick={() => {
            setCutOffer(undefined);
            dispatch({ length: cutting.minimumLengthMm, type: "open" });
          }}
          ref={cuttingTrigger}
          severity="secondary"
          size="sm"
          type="button"
        >
          <span
            className={inVariantRow ? "hidden @max-sf-variant-table/sf-variants:inline" : undefined}
          >
            {cs.product.cutting.title}
          </span>
        </Button>
      </Tooltip>
      <Dialog
        className="max-w-6xl! [--color-dialog-content-bg:var(--color-base)] [--height-dialog-center-h-max:calc(100dvh_-_var(--dimension-32))] max-lg:[--padding-dialog-content:var(--dimension-16)] max-lg:[--spacing-dialog-content:var(--dimension-8)]"
        closeLabel={cs.variants.close}
        customTrigger
        description={
          <>
            <span className="block font-medium">{formatVariantLabel(variant)}</span>
            <span className="mt-(--dimension-4) block text-xs">
              {cs.product.cutting.variantCode(variant.sku)}
            </span>
          </>
        }
        finalFocusEl={() => cuttingTrigger.current}
        onOpenChange={({ open }) => {
          if (!open) {
            close();
          }
        }}
        open={cuttingOpen}
        size="full"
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
      >
        <div className="grid min-w-0 gap-(--dimension-12) lg:gap-(--dimension-16)">
          <CutControls
            changeLength={changeLength}
            changePieces={(pieces) => dispatch({ pieces, type: "pieces" })}
            cutLength={cutLength}
            cutPieces={cutPieces}
            cutting={cutting}
            lastValidCutLength={lastValidCutLength}
            maxCutLength={maxCutLength}
            validCutLength={validCutLength}
            validCutPieces={validCutPieces}
          />
          <CutRates cutting={cutting} />
          <div className="grid min-w-0 gap-(--dimension-24) md:grid-cols-2 md:items-end">
            <CutSummary
              adding={adding}
              canQuote={canQuoteCut}
              hasCheckout={hasCheckout}
              offer={currentCutOffer}
              onAdd={() => {
                void addCut();
              }}
              onRetry={() => dispatch({ type: "retry" })}
              purchaseError={purchaseError}
            />
            <CutHelp />
          </div>
        </div>
      </Dialog>
    </div>
  );
};
