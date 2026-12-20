import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it } from "@rstest/core";
import { saveProductFavorites, useFavorites } from "@/features/favorites/use-favorites";
import { favoritesStorageKey } from "@/features/favorites/favorite-references";
import {
  replaceStoredProductReferences,
  useVariantReferences,
} from "@/features/products/use-variant-references";
import { productWatchStorageKey } from "@/features/products/product-watch";

const useWatch = () => useVariantReferences(productWatchStorageKey);
afterEach(() => {
  cleanup();
  localStorage.clear();
});
describe("favorites browser store", () => {
  it("keeps watch and favorite subscriptions and records independent", () => {
    const watch = renderHook(useWatch);
    const favorites = renderHook(useFavorites);
    act(() =>
      replaceStoredProductReferences(productWatchStorageKey, "p", [
        { productId: "p", productSlug: "product", variantId: "v" },
      ]),
    );
    expect(watch.result.current.references).toEqual([
      { productId: "p", productSlug: "product", variantId: "v" },
    ]);
    expect(favorites.result.current.favorites).toEqual([]);
    expect(localStorage.getItem(favoritesStorageKey)).toBeNull();
    act(() => saveProductFavorites("p", []));
    expect(watch.result.current.references).toEqual([
      { productId: "p", productSlug: "product", variantId: "v" },
    ]);
    expect(favorites.result.current.favorites).toEqual([]);
    const storedWatch = localStorage.getItem(productWatchStorageKey);
    if (storedWatch === null) {
      throw new Error("Expected persisted product watch references");
    }
    expect(JSON.parse(storedWatch)).toHaveLength(1);
  });
  it("updates all subscribers and reloads persisted state without losing other products", () => {
    const other = { productId: "q", productSlug: "other", variantId: null };
    localStorage.setItem(favoritesStorageKey, JSON.stringify([other]));
    const added = { productId: "p", productSlug: "product", variantId: "v" };
    const subscribers = [renderHook(useFavorites), renderHook(useFavorites)];
    for (const { result } of subscribers) {
      expect(result.current.favorites).toEqual([other]);
    }
    act(() => saveProductFavorites("p", [added]));
    for (const { result } of subscribers) {
      expect(result.current.favorites).toEqual([other, added]);
    }
    cleanup();
    expect(renderHook(useFavorites).result.current.favorites).toEqual([other, added]);
  });
  it("does not announce a successful change when browser storage rejects the write", () => {
    localStorage.setItem(favoritesStorageKey, "[]");
    const fillerKey = "quota-filler";
    // Fill jsdom's real 5,000,000-code-unit storage quota without replacing Storage.
    localStorage.setItem(
      fillerKey,
      "x".repeat(5_000_000 - fillerKey.length - favoritesStorageKey.length - 2),
    );
    const { result } = renderHook(useFavorites);
    expect(() =>
      saveProductFavorites("p", [{ productId: "p", productSlug: "product", variantId: "v" }]),
    ).toThrow(DOMException);
    expect(result.current.favorites).toEqual([]);
    expect(JSON.parse(localStorage.getItem(favoritesStorageKey) ?? "null")).toEqual([]);
  });
  it("responds to storage clear from another tab", () => {
    localStorage.setItem(
      favoritesStorageKey,
      JSON.stringify([{ productId: "p", productSlug: "product", variantId: "v" }]),
    );
    const { result } = renderHook(useFavorites);
    expect(result.current.favorites).toHaveLength(1);
    act(() => {
      localStorage.clear();
      window.dispatchEvent(new StorageEvent("storage", { key: null }));
    });
    expect(result.current.favorites).toEqual([]);
  });
});
