"use client";

import { ProductGrid } from "@/components/product-grid";
import type { CatalogProductSummary } from "@/ontos/catalog-types";

export const FeaturedProductGrid = ({ products }: { products: CatalogProductSummary[] }) => (
  <ProductGrid action="detail" columns="featured" products={products} />
);
