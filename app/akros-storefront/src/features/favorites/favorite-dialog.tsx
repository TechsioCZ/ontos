"use client";

import { VariantSelectionDialog } from "@/components/variant-selection-dialog";
import { useDictionary } from "@/ontos/market-context";
import type { FavoriteReference } from "./favorite-references";
import { saveProductFavorites } from "./use-favorites";

export const FavoriteDialog = ({
  finalFocusEl,
  initialSelection,
  onClose,
  onSaved,
  productId,
  productName,
  slug,
}: {
  finalFocusEl: () => HTMLElement | null;
  initialSelection: FavoriteReference[];
  onClose: () => void;
  onSaved: () => void;
  productId: string;
  productName: string;
  slug: string;
}) => {
  const cs = useDictionary();
  return (
    <VariantSelectionDialog
      allowEmpty
      confirmLabel={cs.favorites.confirm}
      finalFocusEl={finalFocusEl}
      initialSelection={initialSelection.map((item) => item.variantId ?? productId)}
      onClose={onClose}
      onConfirm={(selected, catalog) => {
        const known = new Set(catalog.variants.map((item) => item.id));
        const missing = initialSelection.filter((item) => !known.has(item.variantId ?? productId));
        saveProductFavorites(productId, [
          ...missing,
          ...selected.map((item) => ({
            productId,
            productSlug: slug,
            variantId: catalog.product.hasVariants ? item.id : null,
          })),
        ]);
        onSaved();
      }}
      productId={productId}
      productName={productName}
      requireChange
      slug={slug}
      submitErrorMessage={cs.favorites.storageFailed}
      title={cs.favorites.dialogTitle}
    />
  );
};
