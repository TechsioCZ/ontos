"use client";

import dynamic from "next/dynamic";
import { useRef, useState } from "react";
import { Button } from "@techsio/ui-kit/atoms/button";
import { toaster } from "@techsio/ui-kit/molecules/toast";
import { useDictionary } from "@/ontos/market-context";
import { saveProductFavorites, useFavorites } from "./use-favorites";

const FavoriteDialog = dynamic(async () => {
  const { FavoriteDialog: Dialog } = await import("./favorite-dialog");
  return Dialog;
});

const placementClasses = {
  action:
    "sf-product-detail__favorite sf-product-actions__favorite hover:underline focus-visible:underline",
  card: "sf-product-card__favorite absolute top-0 right-0 w-11",
  detail: "sf-product-detail__favorite",
};

/**
 * Favorite toggle of one concrete item (`variantId`: a variant id, or `null` for a product without variants),
 * or the variant chooser of a product with several variants (`variantId` omitted). Browser-local by design.
 */
export const FavoriteButton = ({
  placement = "detail",
  productId,
  productName,
  productSlug,
  variantId,
}: {
  placement?: "card" | "detail" | "action";
  productId: string;
  productName: string;
  productSlug: string;
  variantId?: string | null;
}) => {
  const cs = useDictionary();
  const { favorites, ready } = useFavorites();
  const saved = favorites.filter((item) => item.productId === productId);
  const concrete = variantId !== undefined;
  const selected = concrete ? saved.some((item) => item.variantId === variantId) : saved.length > 0;
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const handleClick = () => {
    if (!concrete) {
      setOpen(true);
      return;
    }
    try {
      saveProductFavorites(
        productId,
        selected
          ? saved.filter((item) => item.variantId !== variantId)
          : [...saved, { productId, productSlug, variantId }],
      );
      toaster.create({
        duration: 4000,
        id: `sf-favorite-${productId}`,
        title: selected ? cs.favorites.removed : cs.favorites.saved,
        type: "success",
      });
    } catch {
      toaster.create({
        duration: 6000,
        id: `sf-favorite-${productId}`,
        title: cs.favorites.saveFailed,
        type: "error",
      });
    }
  };
  const getLabel = () => {
    if (!concrete) {
      return cs.favorites.choose(productName, saved.length);
    }
    return selected ? cs.favorites.remove(productName) : cs.favorites.save(productName);
  };
  const getActionLabel = () => {
    if (!concrete) {
      return saved.length > 0
        ? cs.favorites.variantsActionCount(saved.length)
        : cs.favorites.variantsAction;
    }
    return selected ? cs.favorites.removeAction : cs.favorites.saveAction;
  };
  return (
    <>
      <Button
        appearance={placement === "detail" ? "outline" : "ghost"}
        aria-haspopup={concrete ? undefined : "dialog"}
        aria-label={getLabel()}
        aria-pressed={concrete ? selected : undefined}
        className={placementClasses[placement]}
        data-favorite-selected={selected || undefined}
        disabled={!ready}
        icon={selected ? "icon-[mdi--heart]" : "icon-[mdi--heart-outline]"}
        iconSize={placement === "action" ? "sm" : "lg"}
        onClick={handleClick}
        ref={trigger}
        severity="secondary"
        size={placement === "detail" ? "md" : "sm"}
      >
        {placement === "action" && getActionLabel()}
      </Button>
      {open && (
        <FavoriteDialog
          finalFocusEl={() => trigger.current}
          initialSelection={saved}
          onClose={() => setOpen(false)}
          onSaved={() => {
            toaster.create({
              duration: 4000,
              id: `sf-favorite-${productId}`,
              title: cs.favorites.selectionSaved,
              type: "success",
            });
          }}
          productId={productId}
          productName={productName}
          slug={productSlug}
        />
      )}
    </>
  );
};
