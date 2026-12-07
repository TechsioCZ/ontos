"use client";

import { useSearchParams } from "next/navigation";
import { useState } from "react";
import { Tooltip } from "@techsio/ui-kit/atoms/tooltip";
import StoreLink from "@/components/store-link";
import { buildVariantDetailHref } from "@/lib/product-variant-links";
import type { CatalogPurchaseVariant } from "@/ontos/catalog-types";
import { useDictionary } from "@/ontos/market-context";
import { ProductVariantImage } from "./product-variant-image";

export const ProductVariantLink = ({
  imageSrc,
  label,
  slug,
  variant,
}: {
  imageSrc: string;
  label: string;
  slug: string;
  variant: Pick<CatalogPurchaseVariant, "id" | "label" | "imageSrc">;
}) => {
  const cs = useDictionary();
  // Null outside the app router (isolated component tests).
  const search = useSearchParams();
  const [previewOpen, setPreviewOpen] = useState(false);
  // The kit's span trigger can receive hover-exit while its nested link keeps focus.
  const [focused, setFocused] = useState(false);
  return (
    <Tooltip
      appearance="outline"
      className="sf-variant-preview"
      closeOnClick
      closeOnScroll={false}
      content={
        <ProductVariantImage
          alt={cs.variants.preview(variant.label)}
          fallback={imageSrc}
          key={variant.id}
          preview
          src={variant.imageSrc}
        />
      }
      flip={["top", "right", "bottom"]}
      interactive={false}
      onOpenChange={({ open }) => setPreviewOpen(open)}
      open={previewOpen || focused}
      placement="left"
    >
      {/* A plain link with the kit's borderless button look applied once in globals.css: one per table row. */}
      <StoreLink
        aria-haspopup="dialog"
        className="sf-variant-detail-link"
        data-variant-detail-link={variant.id}
        href={buildVariantDetailHref(slug, variant.id, search?.toString() ?? "")}
        onBlur={() => setFocused(false)}
        onClick={() => {
          setFocused(false);
          setPreviewOpen(false);
        }}
        onFocus={() => setFocused(true)}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            setFocused(false);
            setPreviewOpen(false);
          }
        }}
        scroll={false}
      >
        {label}
      </StoreLink>
    </Tooltip>
  );
};
