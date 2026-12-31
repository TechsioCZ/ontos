import { expect, it } from "@rstest/core";
import { nextRoundIn, WARM_EVERY_MS } from "@/ontos/warm-rounds";

const starts = (now: number, isAkros: boolean) => (now + nextRoundIn(now, isAkros)) % WARM_EVERY_MS;

it("starts the rounds of the two shops two minutes apart, whenever each of them was started", () => {
  for (const now of [0, 1, 119_999, 120_000, 239_999, 1_798_693_322_154]) {
    expect(starts(now, true)).toBe(0);
    expect(starts(now, false)).toBe(WARM_EVERY_MS / 2);
    expect(nextRoundIn(now, true)).toBeGreaterThan(0);
    expect(nextRoundIn(now, false)).toBeLessThanOrEqual(WARM_EVERY_MS);
  }
});
