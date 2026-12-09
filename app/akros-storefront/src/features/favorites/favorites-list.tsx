"use client";

import { useEffect, useState } from "react";
import { Result, Schema } from "effect";
import { Button } from "@techsio/ui-kit/atoms/button";
import { LinkButton } from "@techsio/ui-kit/atoms/link-button";
import StoreLink from "@/components/store-link";
import { ProductGrid } from "@/components/product-grid";
import type { ProductGridItem } from "@/components/product-grid";
import { getProductStockStatus } from "@/lib/product-stock";
import { buildVariantSelectionHref } from "@/lib/product-variant-links";
import { useDictionary } from "@/ontos/market-context";
import { loadFavoriteProduct } from "./catalog";
import type { FavoriteCatalogProduct } from "./catalog";
import { saveProductFavorites, useFavorites } from "./use-favorites";

const decodeRequestKey = Schema.decodeUnknownResult(
  Schema.fromJsonString(Schema.Tuple([Schema.Number, Schema.Array(Schema.String)])),
);

const lookupCatalog = (catalog: FavoriteCatalogProduct[]) => {
  const entries = new Map<string, FavoriteCatalogProduct>();
  const remaining = catalog.values();
  return (productId: string): FavoriteCatalogProduct | undefined => {
    const cached = entries.get(productId);
    if (cached !== undefined) {
      return cached;
    }
    for (const entry of remaining) {
      const { id } = entry.product;
      if (!entries.has(id)) {
        entries.set(id, entry);
      }
      if (id === productId) {
        return entry;
      }
    }
    return undefined;
  };
};

/** Browser-saved favorite references resolved against the live OntOS catalogue of the current market. */
export const FavoritesList = () => {
  const cs = useDictionary();
  const { available, favorites, ready } = useFavorites();
  const [catalog, setCatalog] = useState<FavoriteCatalogProduct[]>([]);
  const [loadedKey, setLoadedKey] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [message, setMessage] = useState("");
  const slugs = [...new Set(favorites.map((item) => item.productSlug))];
  const slugsKey = JSON.stringify(slugs);
  const requestKey = JSON.stringify([attempt, slugs]);
  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    const loadCatalog = async () => {
      const request = decodeRequestKey(requestKey);
      if (Result.isFailure(request)) {
        return;
      }
      const [, requestSlugs] = request.success;
      const results = await Promise.allSettled(
        requestSlugs.map(async (slug) => await loadFavoriteProduct(slug, controller.signal)),
      );
      if (!active) {
        return;
      }
      setCatalog(
        results.flatMap((result) => (result.status === "fulfilled" ? [result.value] : [])),
      );
      setLoadedKey(JSON.stringify(requestSlugs));
    };
    void loadCatalog();
    return () => {
      active = false;
      controller.abort();
    };
  }, [requestKey]);
  const findCatalogEntry = lookupCatalog(catalog);
  const products: ProductGridItem[] = [];
  const missing = [];
  for (const reference of favorites) {
    const entry = findCatalogEntry(reference.productId);
    const variant = entry?.variants.find(
      (item) => item.id === (reference.variantId ?? reference.productId),
    );
    if (!entry || !variant) {
      missing.push(reference);
      continue;
    }
    const stock: ProductGridItem["stock"] = {
      kind: "quantity",
      minimumQuantity: variant.minimumQuantity,
      packageQuantity: variant.packageQuantity,
      quantityStep: variant.quantityStep,
      status: getProductStockStatus(variant),
      stockCount: variant.stockCount,
      unit: variant.unit,
    };
    if (variant.belowPackage) {
      stock.belowPackage = variant.belowPackage;
    }
    products.push({
      ...entry.product,
      availabilityUnknown: variant.availabilityUnknown,
      description: cs.favorites.variantSku(variant.sku),
      detailHref: buildVariantSelectionHref(
        entry.product.slug,
        reference.variantId !== null && reference.variantId !== "" ? [reference.variantId] : [],
      ),
      favoriteVariantId: reference.variantId,
      hasVariants: false,
      imageSrc: variant.imageSrc ?? entry.product.imageSrc,
      isAction: variant.isAction,
      isNew: variant.isNew,
      isRecommended: variant.isRecommended,
      isSale: variant.isSale,
      name: entry.product.hasVariants ? variant.label : entry.product.name,
      originalPriceMinor: variant.originalPriceMinor,
      priceExcludingVatMinor: variant.priceTiers.find(
        (tier) => tier.priceMinor === variant.priceMinor,
      )?.priceExcludingVatMinor,
      priceIsFrom: false,
      priceMinor: variant.priceMinor,
      priceUnavailableReason: variant.priceUnavailableReason,
      productName: entry.product.name,
      sku: variant.sku,
      stock,
      variantId: reference.variantId ?? undefined,
      variantLabel: variant.label,
    });
  }
  if (!ready || (favorites.length > 0 && loadedKey !== slugsKey)) {
    return <output>{cs.favorites.loading}</output>;
  }
  if (!available) {
    return <p role="alert">{cs.favorites.unavailable}</p>;
  }
  if (!favorites.length) {
    return (
      <div data-favorites-empty>
        <p>{cs.favorites.empty}</p>
        <LinkButton as={StoreLink} href="/" severity="primary" size="md">
          {cs.favorites.browse}
        </LinkButton>
      </div>
    );
  }
  return (
    <div data-account-products>
      <output>{cs.favorites.savedCount(favorites.length)}</output>
      {message && <p role="alert">{message}</p>}
      {products.length > 0 && <ProductGrid columns="checkout" products={products} />}
      {missing.length > 0 && (
        <section aria-label={cs.favorites.missing}>
          <p>{cs.favorites.missingText}</p>
          <Button
            appearance="outline"
            onClick={() => setAttempt((value) => value + 1)}
            severity="secondary"
            size="md"
          >
            {cs.favorites.retry}
          </Button>
          {missing.map((item) => (
            <div className="sf-favorites-missing" key={`${item.productId}:${item.variantId}`}>
              <span>
                {cs.favorites.missingItem(
                  item.productId,
                  item.variantId ?? cs.favorites.standaloneItem,
                )}
              </span>
              <Button
                appearance="outline"
                onClick={() => {
                  try {
                    saveProductFavorites(
                      item.productId,
                      favorites.filter(
                        (saved) =>
                          saved.productId === item.productId && saved.variantId !== item.variantId,
                      ),
                    );
                    setMessage("");
                  } catch {
                    setMessage(cs.favorites.removeFailed);
                  }
                }}
                severity="secondary"
                size="sm"
              >
                {cs.favorites.removeAction}
              </Button>
            </div>
          ))}
        </section>
      )}
    </div>
  );
};
