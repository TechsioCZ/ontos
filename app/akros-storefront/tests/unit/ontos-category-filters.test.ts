import { describe, expect, it } from "vitest";
import { parseCategoryFilters, categoryFilterParams } from "@/ontos/category-filters";

describe("category query", () => {
  it("ignores removed price and availability filters from old URLs", () => {
    const filters = parseCategoryFilters({
      availability: "in-stock",
      max: "12",
      min: "0,50",
      page: "5",
      q: "DIN",
      sort: "price-desc",
    });
    expect(filters).toEqual({ q: "DIN", sort: "price-desc" });
    expect(categoryFilterParams(filters)).toEqual({ q: "DIN", sort: "price-desc" });
  });
  it("falls back to name sorting for unknown values", () => {
    const filters = parseCategoryFilters({ q: "  DIN  ", sort: "admin" });
    expect(filters).toEqual({ q: "DIN", sort: "name" });
    expect(categoryFilterParams(filters)).toEqual({ q: "DIN" });
  });
});
