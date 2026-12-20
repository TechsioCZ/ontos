import { describe, expect, it } from "@rstest/core";
import { parseCategoryFilters, categoryFilterParams } from "@/ontos/category-filters";

describe("category query", () => {
  it("ignores removed price, availability and sorting filters from old URLs", () => {
    const filters = parseCategoryFilters({
      availability: "in-stock",
      max: "12",
      min: "0,50",
      page: "5",
      q: "DIN",
      sort: "price-desc",
    });
    expect(filters).toEqual({ q: "DIN" });
    expect(categoryFilterParams(filters)).toEqual({ q: "DIN" });
  });
  it("trims the query and keeps no other URL params", () => {
    const filters = parseCategoryFilters({ q: "  DIN  ", sort: "admin" });
    expect(filters).toEqual({ q: "DIN" });
    expect(categoryFilterParams(filters)).toEqual({ q: "DIN" });
  });
});
