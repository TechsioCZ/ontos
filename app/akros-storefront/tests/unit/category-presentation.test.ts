import { describe, expect, it } from "@rstest/core";

import { categoryDescription, categoryImage } from "@/lib/category-presentation";
import type { CatalogCategory } from "@/ontos/catalog-types";

const category: CatalogCategory = {
  hasChildren: false,
  id: "washers-sale",
  imageAlt: "AKCE",
  imageSrc: "https://www.akros.cz/data/category/6622070c9b4c7.jpg",
  name: "AKCE",
  parentId: "washers",
  position: 1,
  slug: "akce",
};

describe("category presentation", () => {
  it.each([undefined, null, "", "  ", "NULL", " null ", "undefined"])(
    "omits missing descriptions (%s)",
    (description) => expect(categoryDescription(description)).toBeUndefined(),
  );

  it("preserves meaningful Czech descriptions", () => {
    expect(categoryDescription("  Nerezový spojovací materiál. ")).toBe(
      "Nerezový spojovací materiál.",
    );
    expect(categoryDescription("Hodnota NULL se nezobrazuje samostatně.")).toBe(
      "Hodnota NULL se nezobrazuje samostatně.",
    );
  });

  it("replaces the known missing AKCE image with an honest local fallback", () => {
    expect(categoryImage(category)).toMatchObject({
      src: "/storefront/products/image-unavailable.svg",
    });
  });

  it("preserves real category images and handles missing optional fields", () => {
    expect(
      categoryImage({ ...category, imageAlt: "fixture-alt", imageSrc: "/category.jpg" }),
    ).toEqual({
      alt: "fixture-alt",
      src: "/category.jpg",
    });
    const categoryWithoutAlt = { ...category, imageSrc: "/category.jpg" };
    delete categoryWithoutAlt.imageAlt;
    expect(categoryImage(categoryWithoutAlt)).toEqual({
      alt: category.name,
      src: "/category.jpg",
    });
    const categoryWithoutImage = { ...category };
    delete categoryWithoutImage.imageSrc;
    expect(categoryImage(categoryWithoutImage)).toBeUndefined();
  });
});
