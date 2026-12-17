"use client";
import { useState } from "react";
import { Button } from "@techsio/ui-kit/atoms/button";
import { NumericInput } from "@techsio/ui-kit/atoms/numeric-input";
import { StatusText } from "@techsio/ui-kit/atoms/status-text";
import { useToast } from "@techsio/ui-kit/molecules/toast";
import type { Dictionary } from "@/i18n";
import type { ProductDetailModel } from "@/ontos/catalog-model";
import type { selectProductDetail } from "./product-selection";
import { useCart } from "./cart-provider";
import {
  cartLineKey,
  cartQuantityMaximum,
  cartQuantityMinimum,
  cartQuantityStep,
  validCartQuantity,
} from "./cart-state";

const purchaseGuidance = (d: Dictionary, purchasable: boolean, soldOut: boolean) =>
  purchasable || soldOut ? null : d.commerceUnavailable;

const canPurchaseSelection = (
  { current, selectionRequired }: ReturnType<typeof selectProductDetail>,
  cart: ReturnType<typeof useCart>,
) =>
  !selectionRequired &&
  current.priceMinor !== null &&
  (current.stock === "available" || current.stock === "limited") &&
  cart?.scope?.currency === current.currency &&
  cart.loaded &&
  !cart.error;

export const ProductPurchase = ({
  dictionary: d,
  locale,
  product,
  selection,
}: {
  dictionary: Dictionary;
  locale: string;
  product: ProductDetailModel;
  selection: ReturnType<typeof selectProductDetail>;
}) => {
  const { current, images, selectionRequired, variant } = selection;
  const cart = useCart();
  const toaster = useToast();
  const selectionKey = JSON.stringify([product.id, variant?.id ?? null]);
  // The owner sells whole packages: the first orderable quantity is the minimum rounded up to a package.
  const firstQuantity = cartQuantityMinimum(current.minimumQuantity, current.packageQuantity);
  const [draft, setDraft] = useState({ key: selectionKey, value: String(firstQuantity) });
  const quantity = draft.key === selectionKey ? draft.value : String(firstQuantity);
  const parsedQuantity = Number(quantity);
  const existingQuantity =
    cart?.entries.find((entry) => cartLineKey(entry) === selectionKey)?.quantity ?? 0;
  const maximum = cartQuantityMaximum(
    current.stockQuantity === null ? null : Math.max(0, current.stockQuantity - existingQuantity),
    current.packageQuantity,
  );
  const exhausted = maximum < firstQuantity;
  const invalidQuantity = !validCartQuantity(
    parsedQuantity,
    current.minimumQuantity,
    current.packageQuantity,
    maximum,
  );
  const purchasable = canPurchaseSelection(selection, cart);
  const showQuantityError = purchasable && !exhausted && invalidQuantity;
  const purchaseDisabled = !purchasable || invalidQuantity;
  const purchaseDecision = cart?.loaded === true ? purchaseDisabled : "pending";
  const guidance = purchaseGuidance(d, purchasable, current.stock === "unavailable");
  const guidanceId = guidance === null ? undefined : "purchase-unavailable";
  const addToCart = () => {
    // The owner checks the net unit price (net first); the gross one is shown for information.
    if (purchaseDisabled || current.priceExcludingVatMinor === null || cart === null) {
      return;
    }
    const entry = {
      expectedUnitPriceMinor: current.priceExcludingVatMinor,
      image: images[0] ?? null,
      minimumQuantity: current.minimumQuantity,
      name: product.name,
      packageQuantity: current.packageQuantity ?? null,
      productId: product.id,
      quantity: parsedQuantity,
      sku: current.sku,
      slug: product.slug,
      stockQuantity: current.stockQuantity,
      unit: current.unit,
      variantName: variant?.name ?? "",
    };
    const added =
      variant === undefined ? cart.add(entry) : cart.add({ ...entry, variantId: variant.id });
    if (added) {
      setDraft({ key: selectionKey, value: String(firstQuantity) });
    }
    toaster.create({
      description: added ? `${parsedQuantity} × ${product.name}` : undefined,
      duration: 10_000,
      title: added ? d.shopping.added : d.shopping.addFailed,
      type: added ? "success" : "error",
    });
  };
  if (selectionRequired) {
    return (
      <Button
        appearance="solid"
        data-purchase-disabled={purchaseDecision}
        density="compact"
        disabled
        severity="secondary"
        size="md"
      >
        {d.selectVariantAction}
      </Button>
    );
  }
  return (
    <div>
      <div className="n1-product-quantity-desktop flex flex-wrap items-center gap-2">
        <div className="w-26 shrink-0 pointer-coarse:w-40">
          <NumericInput
            allowOverflow={false}
            clampValueOnBlur
            density="compact"
            disabled={!purchasable || exhausted}
            formatOptions={{ maximumFractionDigits: 20, useGrouping: false }}
            invalid={showQuantityError}
            locale={locale}
            max={Math.max(firstQuantity, maximum)}
            min={firstQuantity}
            onValueChange={({ value }) => setDraft({ key: selectionKey, value })}
            // The kit clamps a quantity outside the range on blur; one between packages snaps to the nearest package.
            onValueCommit={({ valueAsNumber }) => {
              const pack = current.packageQuantity ?? 0;
              if (exhausted || pack <= 0 || Number.isNaN(pack) || !Number.isFinite(valueAsNumber)) {
                return;
              }
              const snapped = Number((Math.round(valueAsNumber / pack) * pack).toFixed(12));
              setDraft({
                key: selectionKey,
                value: String(Math.min(Math.max(snapped, firstQuantity), maximum)),
              });
            }}
            size="md"
            step={cartQuantityStep(current.packageQuantity)}
            value={quantity}
          >
            <NumericInput.Control>
              <NumericInput.DecrementTrigger
                aria-label={d.shopping.decreaseQuantity}
                icon="token-icon-minus"
                iconSize="sm"
              />
              <NumericInput.Input
                aria-describedby={
                  guidanceId === undefined
                    ? "purchase-quantity-error"
                    : `${guidanceId} purchase-quantity-error`
                }
                aria-label={`${d.quantity} (${current.unit})`}
              />
              <NumericInput.IncrementTrigger
                aria-label={d.shopping.increaseQuantity}
                icon="token-icon-plus"
                iconSize="sm"
              />
            </NumericInput.Control>
          </NumericInput>
        </div>
        <Button
          appearance="solid"
          aria-describedby={guidanceId}
          data-purchase-disabled={purchaseDecision}
          density="compact"
          disabled={purchaseDisabled}
          onClick={addToCart}
          severity="secondary"
          size="md"
        >
          {current.stock === "unavailable" ? d.stock.unavailable : d.addToCartDetail}
        </Button>
      </div>
      <div id="purchase-quantity-error">
        {showQuantityError && <StatusText status="error">{d.shopping.invalidQuantity}</StatusText>}
      </div>
      {guidance !== null && (
        <p className="mt-2 text-sm text-fg-secondary" id="purchase-unavailable">
          {guidance}
        </p>
      )}
    </div>
  );
};
