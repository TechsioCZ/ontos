import { describe, expect, it } from "@rstest/core";
import { formatWeight } from "@/lib/format";

describe("formatWeight", () => {
  it.each([0.0034, 0.00691, 0.00003, 0.204, 1234.5])(
    "preserves %i kilograms across market locales",
    (weight) => {
      for (const locale of ["cs-CZ", "en-GB"]) {
        const reference = new Intl.NumberFormat(locale, {
          maximumFractionDigits: 6,
          style: "unit",
          unit: "kilogram",
        });
        const parts = reference.formatToParts(weight);
        const [amount, unit] = (formatWeight(weight, locale) ?? "").split(" ");
        expect(amount).toBe(
          parts
            .filter((part) => part.type !== "literal" && part.type !== "unit")
            .map((part) => part.value)
            .join(""),
        );
        expect(unit).toBe(parts.find((part) => part.type === "unit")?.value);
      }
    },
  );

  it("does not turn unknown or invalid weights into a zero weight", () => {
    for (const weight of [undefined, 0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(formatWeight(weight)).toBeNull();
    }
  });
});
