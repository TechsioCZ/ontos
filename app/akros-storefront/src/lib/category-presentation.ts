import type { Dictionary } from "@/i18n";
import { cs } from "@/i18n/cs";
import { imagePlaceholder } from "@/ontos/media-path";
import type { CatalogCategory } from "@/ontos/catalog-types";

export const categoryDescription = (value: string | null | undefined): string | undefined => {
  const description = value?.trim();
  if (
    description === undefined ||
    description === "" ||
    /^(?:null|undefined)$/iu.test(description)
  ) {
    return undefined;
  }
  return description;
};

export const categoryImage = (
  category: CatalogCategory,
  t: Dictionary = cs,
): { alt: string; src: string } | undefined => {
  if (category.imageSrc === undefined || category.imageSrc === "") {
    return undefined;
  }
  // This source image is a confirmed 404. Do not send customers to the broken optimizer URL.
  if (category.imageSrc === "https://www.akros.cz/data/category/6622070c9b4c7.jpg") {
    return {
      alt: t.catalog.categoryImageUnavailable(category.name),
      src: imagePlaceholder,
    };
  }
  return { alt: category.imageAlt ?? category.name, src: category.imageSrc };
};
