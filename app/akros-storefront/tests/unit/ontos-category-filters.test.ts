import { describe, expect, it } from "vitest";
import { parseCategoryFilters, categoryFilterParams } from "@/ontos/category-filters";

describe("category query", () => {
  it("parses comma-decimal prices to minor units for the OntOS read", () =>
    expect(parseCategoryFilters({ max: "12", min: "0,50", sort: "price-desc" })).toMatchObject({
      maxMinor: 1200,
      minMinor: 50,
      sort: "price-desc",
    }));
  it("does not accept arbitrary permission-like or malformed query values", () => {
    const filters = parseCategoryFilters({
      availability: "all-staff",
      max: "-1",
      min: "Infinity",
      sort: "admin",
    });
    expect(filters.availability).toBe("");
    expect(filters.minMinor).toBeUndefined();
    expect(filters.maxMinor).toBeUndefined();
    expect(categoryFilterParams(filters)).toEqual({});
  });
  it("retains filter URL values without page state", () =>
    expect(
      categoryFilterParams(
        parseCategoryFilters({
          availability: "in-stock",
          min: "0,50",
          page: "5",
          q: "DIN",
          sort: "price-asc",
        }),
      ),
    ).toEqual({ availability: "in-stock", min: "0,50", q: "DIN", sort: "price-asc" }));
});
