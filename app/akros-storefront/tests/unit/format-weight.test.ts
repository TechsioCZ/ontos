import { describe, expect, it } from "@rstest/core";
import { formatWeight } from "@/lib/format";

describe("formatWeight", () => {
  it.each([
    [0.0034, "0,0034 kg", "0.0034 kg"],
    [0.00691, "0,00691 kg", "0.00691 kg"],
    [0.00003, "0,00003 kg", "0.00003 kg"],
    [0.204, "0,204 kg", "0.204 kg"],
    [1234.5, "1\u00A0234,5 kg", "1,234.5 kg"],
    [0.1234567, "0,123457 kg", "0.123457 kg"],
  ] as const)("shows %s kg to at most six decimals", (weight, czech, english) => {
    expect(formatWeight(weight, "cs-CZ")).toBe(czech);
    expect(formatWeight(weight, "en-GB")).toBe(english);
  });

  it("does not turn unknown or invalid weights into a zero weight", () => {
    for (const weight of [undefined, 0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(formatWeight(weight)).toBeNull();
    }
  });
});
