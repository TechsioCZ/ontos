import { describe, expect, it } from "@rstest/core";
import { compareVariants, formatVariantLabel } from "@/lib/product-variant-table";

describe("formatVariantLabel", () => {
  it.each([
    "šroub M 2 x 5,(6hr.cz), DIN 933/A2",
    "šroub M 4 x 16,(6hr.cz), DIN 933/A2",
    "šroub s okem 4 x 10 AN 9078/A2",
    "šroub s okem 4 x 20 AN 9078/A2",
  ])("keeps the full catalogue variant name: %s", (label) => {
    expect(formatVariantLabel({ label })).toBe(label);
  });

  it("orders variant rows by their full catalogue names", () => {
    const short = { label: "šroub M 2 x 5,(6hr.cz), DIN 933/A2" };
    const long = { label: "šroub M 2 x 8,(6hr.cz), DIN 933/A2" };
    expect(compareVariants(short, long)).toBeLessThan(0);
    expect(compareVariants(long, short)).toBeGreaterThan(0);
  });
});
