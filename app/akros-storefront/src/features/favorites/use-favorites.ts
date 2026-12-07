"use client";

import {
  replaceStoredProductReferences,
  useVariantReferences,
} from "@/features/products/use-variant-references";
import { favoritesStorageKey } from "./favorite-references";
import type { FavoriteReference } from "./favorite-references";

export const saveProductFavorites = (productId: string, selected: FavoriteReference[]) => {
  replaceStoredProductReferences(favoritesStorageKey, productId, selected);
};
export const useFavorites = () => {
  const { references, ...state } = useVariantReferences(favoritesStorageKey);
  return { favorites: references, ...state };
};
