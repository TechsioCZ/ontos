"use client";

import { createContext, useContext, useEffect, useState } from "react";
import type { ReactNode } from "react";
import { useOfferGeneration, useRefusedRead } from "@/components/product-offers";
import { loadFavoriteProduct } from "@/features/favorites/catalog";
import type { CatalogPurchaseVariant } from "@/ontos/catalog-types";

/** Every variant of a long table, fetched once on the shopper's first filter, page or detail action. */
export type ProductVariantList =
  | { status: "idle" | "loading" | "failed" }
  | { status: "ready"; variants: CatalogPurchaseVariant[] };

interface ProductVariantsValue {
  list: ProductVariantList;
  /** Starts the one read (again after a failure); a loading or loaded list is kept. */
  load: () => void;
}

const idle: ProductVariantsValue = {
  list: { status: "idle" },
  load: () => {
    // Without a provider, the caller keeps its already supplied variants.
  },
};
const ProductVariantsContext = createContext<ProductVariantsValue>(idle);

/** One product page's variant list, shared by the variant table and the variant detail dialog. */
export const ProductVariantsProvider = ({
  children,
  slug,
}: {
  children: ReactNode;
  slug: string;
}) => {
  const [value, setValue] = useState(idle);
  // Rows read for another session are dropped, also those still on the way.
  const generation = useOfferGeneration();
  const refuseRead = useRefusedRead();
  const [readFor, setReadFor] = useState(generation);
  if (readFor.id !== generation.id) {
    setReadFor(generation);
    setValue((current) => ({ ...current, list: { status: "idle" } }));
  }
  // Install the action after its setter exists; the snapshot and action then share this mount.
  if (value === idle) {
    setValue({
      list: { status: "idle" },
      load: () =>
        setValue((current) =>
          current.list.status === "loading" || current.list.status === "ready"
            ? current
            : { ...current, list: { status: "loading" } },
        ),
    });
  }
  const { list } = value;
  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    // A sign-out replaces the list before this effect is cleaned up: an answer then finds another list than it was for.
    const settle = (settled: ProductVariantList) =>
      setValue((current) => (current.list === list ? { ...current, list: settled } : current));
    const read = async () => {
      try {
        // The same public product read as favorites: the request market's current variants.
        const { sessionRefused, variants } = await loadFavoriteProduct(
          slug,
          controller.signal,
          generation.asGuest,
        );
        if (active) {
          if (sessionRefused === true) {
            refuseRead?.(generation.id);
          }
          settle({ status: "ready", variants });
        }
      } catch {
        if (active) {
          settle({ status: "failed" });
        }
      }
    };
    if (list.status === "loading") {
      void read();
    }
    return () => {
      active = false;
      controller.abort();
    };
  }, [generation, list, refuseRead, slug]);
  return <ProductVariantsContext value={value}>{children}</ProductVariantsContext>;
};

export const useProductVariants = () => useContext(ProductVariantsContext);
