"use client";

import { ProductGrid } from "@/components/product-grid";
import type { CatalogProductCard } from "@/ontos/catalog-types";

export const FeaturedProductGrid = ({ products }: { products: CatalogProductCard[] }) => (
  <ProductGrid action="detail" columns="featured" products={products} />
);
