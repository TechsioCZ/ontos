import { afterEach, describe, expect, it } from "@rstest/core";
import { inCatalogTurn, searchMemoryFilled, START_LIMIT_MS } from "@/ontos/catalog-turn";

afterEach(() => {
  Reflect.deleteProperty(globalThis, "ontosLandingAnswered");
});

describe("catalogue walks of one process", () => {
  it("run one after another, also behind one that failed", async () => {
    let running = 0;
    let most = 0;
    const walk = async (fails: boolean) => {
      running += 1;
      most = Math.max(most, running);
      await Promise.resolve();
      running -= 1;
      if (fails) {
        throw new Error("walk failed");
      }
      return "done";
    };
    const results = await Promise.allSettled(
      [false, true, false].map(async (fails) => await inCatalogTurn(async () => await walk(fails))),
    );
    expect(results.map(({ status }) => status)).toEqual(["fulfilled", "rejected", "fulfilled"]);
    expect(most).toBe(1);
  });

  it("wait for the search memory only up to the start limit", async () => {
    let looks = 0;
    await searchMemoryFilled(() => {
      looks += 1;
      return looks < 3 ? START_LIMIT_MS - 1 : START_LIMIT_MS;
    });
    expect(looks).toBe(3);
  });
});
