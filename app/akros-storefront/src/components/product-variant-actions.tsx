"use client";

import dynamic from "next/dynamic";
import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@techsio/ui-kit/atoms/button";
import { toaster } from "@techsio/ui-kit/molecules/toast";
import {
  replaceStoredProductReferences,
  useVariantReferences,
} from "@/features/products/use-variant-references";
import { productWatchStorageKey } from "@/features/products/product-watch";
import { useDictionary, useStoreHref } from "@/ontos/market-context";

/**
 * The contact page's OntOS product question (`productId`, as the inquiry carries it) with Kai's optional
 * variant selection (`variantIds`).
 */
const buildProductQuestionHref = (productId: string, variantIds: readonly string[]) => {
  const params = new URLSearchParams({ productId });
  if (variantIds.length) {
    params.set("variantIds", [...new Set(variantIds)].join(","));
  }
  return `/kontakty?${params}#primy-kontakt`;
};

const VariantSelectionDialog = dynamic(async () => {
  const dialogModule = await import("./variant-selection-dialog");
  return dialogModule.VariantSelectionDialog;
});

export const ProductVariantActions = ({
  productId,
  productName,
  productSlug,
  variantId,
}: {
  productId: string;
  productName: string;
  productSlug: string;
  variantId?: string;
}) => {
  const cs = useDictionary();
  const storeHref = useStoreHref();
  const router = useRouter();
  const { ready, references } = useVariantReferences(productWatchStorageKey);
  const watched = references.filter((item) => item.productId === productId);
  const variantWatched = watched.some((item) => item.variantId === variantId);
  const hasVariant = variantId !== undefined && variantId !== "";
  let watchLabel: string;
  if (hasVariant) {
    watchLabel = variantWatched ? cs.productActions.unwatchVariant : cs.productActions.watchVariant;
  } else {
    watchLabel = watched.length
      ? cs.productActions.editWatch(watched.length)
      : cs.productActions.watchProduct;
  }
  const [action, setAction] = useState<"watch" | "question" | null>(null);
  const watchTrigger = useRef<HTMLButtonElement>(null);
  const questionTrigger = useRef<HTMLButtonElement>(null);
  return (
    <>
      <Button
        appearance="ghost"
        aria-haspopup={hasVariant ? undefined : "dialog"}
        aria-pressed={hasVariant ? variantWatched : undefined}
        className="sf-product-actions__watch hover:underline focus-visible:underline"
        disabled={!ready}
        icon="token-icon-sf-product-watch"
        iconSize="sm"
        onClick={() => {
          if (!hasVariant) {
            setAction("watch");
            return;
          }
          try {
            replaceStoredProductReferences(
              productWatchStorageKey,
              productId,
              variantWatched
                ? watched.filter((item) => item.variantId !== variantId)
                : [...watched, { productId, productSlug, variantId }],
            );
            toaster.create({
              duration: 4000,
              title: variantWatched ? cs.productActions.watchRemoved : cs.productActions.watchSaved,
              type: "success",
            });
          } catch {
            toaster.create({
              duration: 6000,
              title: cs.productActions.watchFailed,
              type: "error",
            });
          }
        }}
        ref={watchTrigger}
        severity="secondary"
        size="sm"
      >
        {watchLabel}
      </Button>
      <Button
        appearance="ghost"
        aria-haspopup={hasVariant ? undefined : "dialog"}
        className="sf-product-actions__question hover:underline focus-visible:underline"
        icon="token-icon-sf-product-question"
        iconSize="sm"
        onClick={() =>
          hasVariant
            ? router.push(storeHref(buildProductQuestionHref(productId, [variantId])))
            : setAction("question")
        }
        ref={questionTrigger}
        severity="secondary"
        size="sm"
      >
        {hasVariant ? cs.productActions.askVariant : cs.product.askQuestion}
      </Button>
      {action !== null && (
        <VariantSelectionDialog
          allowEmpty={action === "watch"}
          confirmLabel={
            action === "watch" ? cs.productActions.saveWatch : cs.productActions.continueToQuestion
          }
          description={action === "watch" ? cs.productActions.watchDescription : undefined}
          finalFocusEl={() => (action === "watch" ? watchTrigger.current : questionTrigger.current)}
          initialSelection={
            action === "watch" ? watched.map((item) => item.variantId ?? productId) : []
          }
          onClose={() => setAction(null)}
          onConfirm={(selected, catalog) => {
            if (action === "question") {
              router.push(
                storeHref(
                  buildProductQuestionHref(
                    productId,
                    catalog.product.hasVariants ? selected.map((item) => item.id) : [],
                  ),
                ),
              );
              return;
            }
            const known = new Set(catalog.variants.map((item) => item.id));
            replaceStoredProductReferences(productWatchStorageKey, productId, [
              ...watched.filter((item) => !known.has(item.variantId ?? productId)),
              ...selected.map((item) => ({
                productId,
                productSlug,
                variantId: catalog.product.hasVariants ? item.id : null,
              })),
            ]);
            toaster.create({
              duration: 4000,
              id: `sf-watch-${productId}`,
              title: cs.productActions.watchSelectionSaved,
              type: "success",
            });
          }}
          productId={productId}
          productName={productName}
          requireChange={action === "watch"}
          slug={productSlug}
          title={
            action === "watch" ? cs.productActions.watchTitle : cs.productActions.questionTitle
          }
        />
      )}
    </>
  );
};
