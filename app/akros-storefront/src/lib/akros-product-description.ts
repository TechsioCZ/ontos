import {
  automaticProductSeo,
  describeAkrosProduct,
  effectiveSeo,
} from "@app/merchandise-storefront-contracts/storefront-seo";
import type { DescribedProduct } from "@app/merchandise-storefront-contracts/storefront-seo";
import { cache } from "react";
import type { CatalogProduct } from "@/ontos/catalog-types";

/** The whole Czech catalog entry, never just a filtered page of variants. */
const describedProduct = ({
  description,
  detail,
  name,
  sku,
}: CatalogProduct): DescribedProduct => ({
  name,
  paragraphs: detail.descriptionParagraphs,
  shortDescription: description,
  sku,
  variants: detail.variants,
});

export const akrosProductDescription = cache((product: CatalogProduct) =>
  describeAkrosProduct(describedProduct(product)),
);

/** The title and description the product's page publishes. */
export const productSeo = cache((product: CatalogProduct, akros: boolean) =>
  effectiveSeo(product, automaticProductSeo(describedProduct(product), akros)),
);
