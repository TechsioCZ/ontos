"use client";

import { useId, useState } from "react";
import type { KeyboardEvent, PointerEvent, ReactNode } from "react";
import { Button } from "@techsio/ui-kit/atoms/button";
import { NumericInput } from "@techsio/ui-kit/atoms/numeric-input";

import type { Dictionary } from "@/i18n";
import { useDictionary, useFormatPrice, useMoney } from "@/ontos/market-context";
import type { CatalogPriceTier } from "@/ontos/catalog-types";
import { getLineTotal } from "./cart-state";
import type { CartItemSnapshot } from "./cart-state";
import {
  addPack,
  correctQuantity,
  formatOrderQuantity,
  hasQuantityRule,
  isValidQuantity,
  packBreakdown,
  stepQuantity,
} from "./order-quantity";
import type { QuantityCorrection, QuantityRule } from "./order-quantity";

type Format = (quantity: number) => string;

/** The rule in a few words, shown before the shopper acts; nothing for an ordinary product. */
const ruleHint = (rule: QuantityRule, t: Dictionary["quantity"], format: Format) => {
  if (!hasQuantityRule(rule)) {
    return "";
  }
  if (rule.multiple === 1) {
    return t.hintMinimum(format(rule.minimum), rule.unit);
  }
  return rule.minimum > rule.multiple
    ? t.hintMinimumMultiple(format(rule.minimum), format(rule.multiple), rule.unit)
    : t.hintMultiple(format(rule.multiple), rule.unit);
};

/** Why a quantity is not orderable as it is, in the rule's words. */
const reasonText = (
  rule: QuantityRule,
  reason: NonNullable<QuantityCorrection["reason"]>,
  t: Dictionary["quantity"],
  format: Format,
) => {
  const multiple = t.reasonMultiple(format(rule.multiple), rule.unit);
  if (reason === "minimum") {
    return t.reasonMinimum(format(rule.minimum), rule.unit);
  }
  if (reason === "stock") {
    return rule.multiple === 1 ? t.reasonStock(format(rule.stock), rule.unit) : `${t.reasonStock(format(rule.stock), rule.unit)} ${multiple}`;
  }
  return multiple;
};

/** The gross price of a quantity at its price tier, as the cart will compute it (net first). */
export const usePurchaseTotal = (item: CartItemSnapshot, priceTiers: readonly CatalogPriceTier[] = []) => {
  const formatPrice = useFormatPrice();
  const cs = useDictionary();
  return (quantity: number) => {
    if (item.priceMinor <= 0) {
      return undefined;
    }
    const [tier] = priceTiers
      .filter((entry) => entry.minimumQuantity <= quantity)
      .toSorted((left, right) => right.minimumQuantity - left.minimumQuantity);
    const gross = getLineTotal({
      ...item,
      priceExcludingVatMinor: tier?.priceExcludingVatMinor ?? item.priceExcludingVatMinor,
      quantity,
    });
    const amount = gross ?? Math.round((tier?.priceMinor ?? item.priceMinor) * quantity);
    return cs.quantity.total(formatPrice(amount));
  };
};

const steppingKeys = new Set(["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End"]);

export interface OrderQuantityFieldProps {
  /** The purchase action beside the stepper (a buy button); the cart has none. */
  action?: ReactNode;
  className?: string;
  disabled?: boolean;
  /** What is being counted, for the accessible name ("Množství M 3 (ks)"). */
  label: string;
  /** `row`: stepper and action side by side; `stack`: action under the stepper; `cart`: compact, centred. */
  layout?: "row" | "stack" | "cart";
  onValueChange: (quantity: number) => void;
  rule: QuantityRule;
  size?: "sm" | "lg";
  /** The value is the untouched default (the minimum): the first whole pack replaces it rather than adds to it. */
  startsAtMinimum?: boolean;
  /** The price of a quantity, shown as the shopper changes it. */
  totalFor?: (quantity: number) => string | undefined;
  /** The quantity: always valid here, except a cart line stored before its rule changed. */
  value: number;
}

/**
 * The one quantity control of the shop. Plus and minus move by the order multiple and never leave the valid range;
 * a typed quantity is corrected upward to the nearest orderable one when the field is left or Enter is pressed,
 * with a note saying what changed and why; the rule is visible before the shopper acts; a pack size gets a one-tap
 * "+ 1 pack" and a live packs-plus-pieces breakdown. `onValueChange` only ever receives a valid quantity.
 */
export const OrderQuantityField = ({
  action,
  className = "",
  disabled = false,
  label,
  layout = "row",
  onValueChange,
  rule,
  size = "sm",
  startsAtMinimum = false,
  totalFor,
  value,
}: OrderQuantityFieldProps) => {
  const cs = useDictionary();
  const t = cs.quantity;
  const { locale } = useMoney();
  const id = useId();
  const [draft, setDraft] = useState<number | null>(null);
  const [note, setNote] = useState<QuantityCorrection | null>(null);
  const [pristine, setPristine] = useState(startsAtMinimum);
  const format: Format = (quantity) => formatOrderQuantity(quantity, locale, rule);
  const unavailable = disabled || rule.maximum <= 0;
  const shown = draft ?? value;
  const current = draft !== null && isValidQuantity(rule, draft) ? draft : value;

  const settle = (quantity: number, correction: QuantityCorrection | null) => {
    setDraft(null);
    setPristine(false);
    setNote(correction?.reason ? correction : null);
    if (quantity !== value) {
      onValueChange(quantity);
    }
  };
  const step = (direction: 1 | -1) => {
    if (!unavailable) {
      settle(stepQuantity(rule, shown, direction), null);
    }
  };
  const commit = (typed: number) => {
    if (!unavailable) {
      settle(correctQuantity(rule, typed).quantity, correctQuantity(rule, typed));
    }
  };
  const onSteppingKey = (event: KeyboardEvent) => {
    if (!steppingKeys.has(event.key) || event.altKey || event.ctrlKey || event.metaKey) {
      return;
    }
    // Ahead of the spinbutton's own handler, which would add the step to an off-multiple quantity.
    event.preventDefault();
    if (unavailable) {
      return;
    }
    if (event.key === "Home") {
      settle(rule.minimum, null);
    } else if (event.key === "End") {
      settle(rule.maximum, null);
    } else {
      step(event.key === "ArrowUp" || event.key === "PageUp" ? 1 : -1);
    }
  };
  // A mouse press keeps the focus (and a typed draft) in the field, as the kit's own trigger does.
  const keepFocus = (event: PointerEvent) => {
    if (event.pointerType === "mouse") {
      event.preventDefault();
    }
  };

  const hint = ruleHint(rule, t, format);
  const invalidValue = draft === null && !unavailable && !isValidQuantity(rule, value);
  const fix = invalidValue ? correctQuantity(rule, value) : undefined;
  let status = hint;
  if (note?.reason) {
    status = `${t.adjusted(format(note.quantity), rule.unit)} ${reasonText(rule, note.reason, t, format)}`;
  }
  const nextPack = unavailable ? undefined : addPack(rule, current, pristine && current === rule.minimum);
  const breakdown = packBreakdown(rule, current);
  const total = totalFor?.(current);
  const statusId = `${id}-status`;
  const packsId = `${id}-packs`;
  const fixId = `${id}-fix`;
  const describedBy = [
    statusId,
    breakdown === undefined ? "" : packsId,
    fix === undefined ? "" : fixId,
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <div className={`sf-quantity ${className}`} data-layout={layout} data-size={size}>
      <NumericInput
        allowMouseWheel={false}
        className="sf-quantity__field"
        clampValueOnBlur={false}
        disabled={unavailable}
        formatOptions={{ maximumFractionDigits: rule.fractionDigits }}
        id={`${id}-input`}
        inputMode={rule.fractionDigits > 0 ? "decimal" : "numeric"}
        locale={locale}
        max={Math.max(rule.maximum, rule.minimum)}
        min={rule.minimum}
        onChange={(typed) => {
          setDraft(typed);
          setNote(null);
        }}
        onValueCommit={({ valueAsNumber }) => commit(valueAsNumber)}
        size={size === "lg" ? "lg" : "sm"}
        step={rule.multiple}
        value={shown}
      >
        <NumericInput.Control className="sf-quantity__control" onKeyDownCapture={onSteppingKey}>
          <NumericInput.DecrementTrigger
            aria-label={t.decrement}
            className="sf-quantity__trigger"
            disabled={unavailable || shown <= rule.minimum}
            icon="token-icon-minus"
            onClick={() => step(-1)}
            onPointerDown={keepFocus}
          />
          <NumericInput.Input
            aria-describedby={describedBy}
            aria-label={t.label(label, rule.unit)}
            className="sf-quantity__input"
          />
          <NumericInput.IncrementTrigger
            aria-label={t.increment}
            className="sf-quantity__trigger"
            disabled={unavailable || shown >= rule.maximum}
            icon="token-icon-plus"
            onClick={() => step(1)}
            onPointerDown={keepFocus}
          />
        </NumericInput.Control>
      </NumericInput>
      {action}
      <div className="sf-quantity__meta">
        <p
          aria-live="polite"
          className="sf-quantity__status"
          data-note={note?.reason ? "" : undefined}
          id={statusId}
        >
          {status}
        </p>
        {total !== undefined && <p className="sf-quantity__total">{total}</p>}
      </div>
      {fix !== undefined && (
        <div className="sf-quantity__fix" id={fixId}>
          <p>
            {t.invalid(format(value), rule.unit)}{" "}
            {fix.reason === null ? "" : reasonText(rule, fix.reason, t, format)}
          </p>
          <Button
            onClick={() => settle(fix.quantity, null)}
            severity="primary"
            size="sm"
            type="button"
          >
            {t.fix(format(fix.quantity), rule.unit)}
          </Button>
        </div>
      )}
      {rule.pack !== undefined && !unavailable && (nextPack !== undefined || breakdown) && (
        <div className="sf-quantity__packs">
          {nextPack !== undefined && (
            <Button
              appearance="outline"
              aria-label={t.addPackLabel(format(rule.pack), rule.unit)}
              className="sf-quantity__pack"
              onClick={() => settle(nextPack, null)}
              severity="secondary"
              size="sm"
              type="button"
            >
              {t.addPack(format(rule.pack), rule.unit)}
            </Button>
          )}
          {breakdown !== undefined && (
            <p aria-live="polite" className="sf-quantity__breakdown" id={packsId}>
              {t.breakdown(
                breakdown.packs,
                breakdown.loose === 0 ? "" : format(breakdown.loose),
                format(current),
                rule.unit,
              )}
            </p>
          )}
        </div>
      )}
    </div>
  );
};
